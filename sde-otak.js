// sde-otak.js — Sistem kunci online Save Data Editor (bagian Worker + panel CMS).
//
// Arsitektur (sesuai tugas Hozin 2026-12-04):
// - Di APK ada "berkas otak" terenkripsi (AES-256-GCM) berisi kunci+metode
//   editor. Kunci pembukanya (KUNCI OTAK) dipegang Worker sebagai Secret
//   `SDE_BRAIN_KEY` (base64). Selama pembangunan nilainya PENGGANTI —
//   nilai asli diberikan lewat jalur aman saat integrasi; slot konfigurasinya
//   adalah secret itu (bukan kode, bukan D1, bukan log).
// - Aplikasi mengirim {kunci_pribadi, id_perangkat} ke POST /sde-otak.
//   Bila kunci sah + belum kedaluwarsa/dicabut/di-ban + perangkat diizinkan,
//   Worker melepas KUNCI OTAK (200) + masa berlaku segel. Tanpa kunci sah,
//   aplikasi terkunci. Kode gagal yang bisa dibedakan aplikasi:
//   KEY_INVALID, KEY_EXPIRED, KEY_REVOKED, KEY_BANNED, DEVICE_BOUND_OTHER,
//   RATE_LIMITED. Selain itu generik saja (INVALID_REQUEST, SERVER_ERROR).
//
// Penyimpanan (dipilih D1 — yang paling sederhana di CMS ini):
// - Tabel `sde_keys` di D1 utama (env.DB; DDL di store.js ensureSchema +
//   schema.sql): id, key_hash (SHA-256 kunci pribadi — plaintext TIDAK
//   PERNAH disimpan), label, status active/revoked/banned, expires_at
//   (milidetik Unix, null = tidak pernah), mode device_bound/multi_device,
//   max_devices (null = tanpa batas), devices_json (daftar id perangkat
//   yang mengklaim), created_at, updated_at.
// - Tabel `sde_logs`: ts, key_id, hasil — HANYA metadata (waktu, hasil,
//   id kunci). Tidak pernah nilai kunci, token, atau IP.
// - Rate limit memakai tabel `cms_rate_limits` yang sudah ada (pola
//   security.js checkRateLimit): 30 percobaan/IP/15 mnt (semua percobaan)
//   + kunci sementara: 5 gagal (KEY_INVALID / DEVICE_BOUND_OTHER) per
//   kunci per 15 menit -> RATE_LIMITED.
// - Semua jawaban /sde-otak memakai `Cache-Control: no-store`.
//
// Admin (panel /kendali/sde-kunci, gabung ke admin yang sudah ada):
// - API /api/admin/sde-keys: buat (label + masa berlaku + mode ikatan),
//   daftar, perpanjang, cabut, ban, lepas ban. Guard sama seperti endpoint
//   admin Cerpen: sesi admin + header x-csrf + rate limit 60/10 mnt/IP.
// - Kunci pribadi dibuat server, ditampilkan SEKALI ke admin saat dibuat,
//   lalu hanya hash-nya yang disimpan.
// - STEP-UP (pengerasan 2026-12-04, audit F3): mutasi kunci (buat /
//   perpanjang / cabut / ban / lepas ban) WAJIB verifikasi ulang — sesi
//   login aktif saja TIDAK cukup. Admin memasukkan ulang ADMIN_TOKEN ke
//   POST /api/admin/step-up -> token HMAC berlaku 10 menit, dikirim sebagai
//   header x-step-up. Mekanisme ini diekspor (issueStepUpToken /
//   verifyStepUpToken / requireStepUp) supaya endpoint admin berat lain
//   bisa memakainya ulang (Fase 2 pengerasan).
// - Kunci ADMIN Kas berjalan luring (jalur terpisah di aplikasi) — TIDAK
//   dikelola Worker dan tidak diurus modul ini.
import { esc, hmacHex, sha256Hex, randomHex, safeEqualHex, clientIp, readCappedBody } from './util.js';
import { csrfToken, sessionSecret } from './auth.js';
import { checkRateLimit } from './security.js';

export const SDE_SEAL_TTL_SECONDS = 86400; // 24 jam — aplikasi wajib validasi ulang setelah segel kedaluwarsa.
const SDE_FAIL_LIMIT = 5; // gagal per kunci per 15 menit -> kunci sementara (RATE_LIMITED).
const SDE_FAIL_WINDOW_MS = 15 * 60 * 1000;
const SDE_IP_LIMIT = 30; // percobaan validasi per IP per 15 menit (semua percobaan).
const SDE_IP_WINDOW_MS = 15 * 60 * 1000;
const SDE_ADMIN_LIMIT = 60; // request admin per IP per 10 menit.
const SDE_ADMIN_WINDOW_MS = 10 * 60 * 1000;
const STEP_UP_TTL_MS = 10 * 60 * 1000; // verifikasi ulang berlaku 10 menit.
const STEP_UP_LIMIT = 5; // percobaan step-up per IP per 15 menit.
const STEP_UP_WINDOW_MS = 15 * 60 * 1000;
const KEY_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // tanpa 0/O/1/I/L.

function sdeJson(obj, status) {
  return new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
}

function failBucket(hash) {
  return 'sde-fail:' + hash + ':' + Math.floor(Date.now() / SDE_FAIL_WINDOW_MS);
}

async function sdeFailCount(env, hash) {
  const row = await env.DB.prepare(`SELECT count FROM cms_rate_limits WHERE key = ?`).bind(failBucket(hash)).first();
  return Number(row?.count) || 0;
}

async function sdeRecordFailure(env, hash) {
  // UPSERT atomik dengan pola yang sama seperti security.js checkRateLimit:
  // naik hanya bila masih di bawah batas (bind ke-3 = batas).
  await env.DB.prepare(
    `INSERT INTO cms_rate_limits (key, count, window_start) VALUES (?, 1, ?) ON CONFLICT(key) DO UPDATE SET count = count + 1 WHERE cms_rate_limits.count < ?`
  ).bind(failBucket(hash), new Date().toISOString(), SDE_FAIL_LIMIT).run();
}

async function sdeClearFailures(env, hash) {
  await env.DB.prepare(`DELETE FROM cms_rate_limits WHERE key = ?`).bind(failBucket(hash)).run();
}

async function sdeLog(env, keyId, hasil) {
  // Log HANYA metadata: waktu, id kunci, hasil. Tidak pernah nilai kunci,
  // token, atau IP. Kegagalan menulis log tidak boleh menggagalkan request.
  try {
    await env.DB.prepare(`INSERT INTO sde_logs (ts, key_id, hasil) VALUES (?, ?, ?)`).bind(Date.now(), keyId || '', hasil).run();
  } catch (e) { /* abaikan */ }
}

function generatePersonalKey() {
  // Rejection sampling: 256 bukan kelipatan panjang alfabet, jadi byte
  // di atas kelipatan terbesar dibuang agar tiap karakter equiprobable.
  const limit = Math.floor(256 / KEY_ALPHABET.length) * KEY_ALPHABET.length;
  const bytes = [];
  while (bytes.length < 16) {
    for (const b of crypto.getRandomValues(new Uint8Array(16))) {
      if (b < limit && bytes.length < 16) bytes.push(b);
    }
  }
  let out = 'SDE-';
  for (let g = 0; g < 4; g++) {
    if (g) out += '-';
    for (let i = 0; i < 4; i++) out += KEY_ALPHABET[bytes[g * 4 + i] % KEY_ALPHABET.length];
  }
  return out;
}

function parseDevices(row) {
  try {
    const a = JSON.parse((row && row.devices_json) || '[]');
    return Array.isArray(a) ? a.filter(x => typeof x === 'string') : [];
  } catch (e) { return []; }
}

// ---- Step-up (verifikasi ulang operasi sensitif) ----

export async function issueStepUpToken(env) {
  const exp = String(Date.now() + STEP_UP_TTL_MS);
  const sig = await hmacHex(sessionSecret(env), 'stepup:' + exp);
  return { token: exp + '.' + sig, expires_in: Math.floor(STEP_UP_TTL_MS / 1000) };
}

export async function verifyStepUpToken(request, env) {
  const tok = String(request.headers.get('x-step-up') || '');
  const [exp, sig] = tok.split('.');
  if (!exp || !sig || Number(exp) < Date.now()) return false;
  return safeEqualHex(sig, await hmacHex(sessionSecret(env), 'stepup:' + exp));
}

// Mengembalikan Response 403 bila step-up tidak valid, null bila valid.
// Dipakai handler admin SDE dan (Fase 2) endpoint admin berat lain.
export async function requireStepUp(request, env) {
  if (await verifyStepUpToken(request, env)) return null;
  return sdeJson({ ok: false, error: 'verifikasi ulang diperlukan', code: 'STEP_UP_REQUIRED' }, 403);
}

// POST /api/admin/step-up — tukar ADMIN_TOKEN (dimasukkan ulang) dengan
// token step-up 10 menit. Guard: sesi admin + x-csrf + rate limit.
// Pesan gagal generik ("verifikasi gagal") — tidak membedakan sebab.
export async function handleStepUp(request, env, url, admin) {
  if (url.pathname !== '/api/admin/step-up') return null;
  if (request.method !== 'POST') return sdeJson({ ok: false, error: 'method tidak diizinkan' }, 405);
  if (!admin) return sdeJson({ ok: false, error: 'not found' }, 404);
  if (!safeEqualHex(String(request.headers.get('x-csrf') || ''), await csrfToken(env))) return sdeJson({ ok: false, error: 'csrf tidak valid' }, 403);
  if (!(await checkRateLimit(env, 'stepup:' + clientIp(request), STEP_UP_LIMIT, STEP_UP_WINDOW_MS))) return sdeJson({ ok: false, error: 'terlalu banyak percobaan' }, 429);
  let body = {};
  try {
    const raw = await readCappedBody(request, 4096);
    if (raw === null) return sdeJson({ ok: false, error: 'body terlalu besar' }, 400);
    body = JSON.parse(new TextDecoder().decode(raw) || '{}');
  } catch (e) { return sdeJson({ ok: false, error: 'body JSON tidak valid' }, 400); }
  const password = String(body.password || '');
  if (!env.ADMIN_TOKEN || !password || !safeEqualHex(password, env.ADMIN_TOKEN)) {
    return sdeJson({ ok: false, error: 'verifikasi gagal' }, 403);
  }
  const issued = await issueStepUpToken(env);
  return sdeJson({ ok: true, step_up_token: issued.token, expires_in: issued.expires_in });
}

// ---- Endpoint validasi (dipakai aplikasi) ----
// POST /sde-otak — body {kunci_pribadi, id_perangkat}.
export async function handleSdeValidate(request, env, url) {
  if (url.pathname !== '/sde-otak') return null;
  if (request.method !== 'POST') return sdeJson({ ok: false, error: 'method tidak diizinkan', code: 'INVALID_REQUEST' }, 405);
  const raw = await readCappedBody(request, 4096);
  if (raw === null) return sdeJson({ ok: false, error: 'body terlalu besar', code: 'INVALID_REQUEST' }, 400);
  let body = {};
  try { body = JSON.parse(new TextDecoder().decode(raw) || '{}'); } catch (e) { return sdeJson({ ok: false, error: 'body JSON tidak valid', code: 'INVALID_REQUEST' }, 400); }
  const kunci = String(body.kunci_pribadi || '');
  const deviceId = String(body.id_perangkat || '');
  if (!kunci || kunci.length > 128 || !deviceId || deviceId.length > 128) {
    return sdeJson({ ok: false, error: 'permintaan tidak valid', code: 'INVALID_REQUEST' }, 400);
  }
  // Rate limit per IP (semua percobaan).
  if (!(await checkRateLimit(env, 'sde-ip:' + clientIp(request), SDE_IP_LIMIT, SDE_IP_WINDOW_MS))) {
    return sdeJson({ ok: false, error: 'terlalu banyak percobaan', code: 'RATE_LIMITED' }, 429);
  }
  const hash = await sha256Hex(kunci);
  // Kunci sementara: 5 gagal per kunci per 15 menit (dicek SEBELUM lookup,
  // supaya kunci yang terkunci tidak membocorkan apakah hash-nya terdaftar).
  if ((await sdeFailCount(env, hash)) >= SDE_FAIL_LIMIT) {
    return sdeJson({ ok: false, error: 'terlalu banyak percobaan', code: 'RATE_LIMITED' }, 429);
  }
  // Kegagalan yang dihitung menuju kunci sementara hanya KEY_INVALID dan
  // DEVICE_BOUND_OTHER (tebakan kunci / tebakan perangkat). Kunci yang
  // benar tapi kedaluwarsa/dicabut/di-ban tidak dihitung — kuncinya sudah
  // diketahui, tidak ada nilai tebakannya.
  const fail = async (code, keyId, countIt) => {
    if (countIt) await sdeRecordFailure(env, hash);
    await sdeLog(env, keyId, code);
    return sdeJson({ ok: false, error: code, code }, 403);
  };
  const row = await env.DB.prepare(`SELECT id, key_hash, label, status, mode, max_devices, devices_json, expires_at, created_at FROM sde_keys WHERE key_hash = ?`).bind(hash).first();
  if (!row) return fail('KEY_INVALID', null, true);
  const keyId = row.id;
  if (row.status === 'revoked') return fail('KEY_REVOKED', keyId, false);
  if (row.status === 'banned') return fail('KEY_BANNED', keyId, false);
  if (row.expires_at && Number(row.expires_at) <= Date.now()) return fail('KEY_EXPIRED', keyId, false);
  // Ikatan perangkat.
  const devices = parseDevices(row);
  if (!devices.includes(deviceId)) {
    const limit = row.mode === 'multi_device' ? (row.max_devices ? Number(row.max_devices) : Infinity) : 1;
    if (devices.length >= limit) return fail('DEVICE_BOUND_OTHER', keyId, true);
    // Klaim perangkat ini (compare-and-swap; ulangi bila balapan dengan
    // klaim lain — yang kalah re-read lalu kalah jumlah dan ditolak).
    let claimed = false;
    for (let attempt = 0; attempt < 3 && !claimed; attempt++) {
      const fresh = await env.DB.prepare(`SELECT devices_json FROM sde_keys WHERE id = ?`).bind(keyId).first();
      const cur = parseDevices(fresh || {});
      if (cur.includes(deviceId)) { claimed = true; break; }
      if (cur.length >= limit) return fail('DEVICE_BOUND_OTHER', keyId, true);
      const next = JSON.stringify([...cur, deviceId]);
      const res = await env.DB.prepare(`UPDATE sde_keys SET devices_json = ?, updated_at = ? WHERE id = ? AND devices_json = ?`).bind(next, Date.now(), keyId, (fresh && fresh.devices_json) || '[]').run();
      if (res && res.meta && Number(res.meta.changes) === 1) claimed = true;
    }
    if (!claimed) return fail('DEVICE_BOUND_OTHER', keyId, true);
  }
  // Sukses: bersihkan hitungan gagal kunci ini, lalu lepas KUNCI OTAK.
  await sdeClearFailures(env, hash);
  await sdeLog(env, keyId, 'ok');
  const brain = String(env.SDE_BRAIN_KEY || '');
  if (!brain) return sdeJson({ ok: false, error: 'layanan belum dikonfigurasi', code: 'SERVER_ERROR' }, 503);
  return sdeJson({ ok: true, kunci_otak: brain, segel_berlaku_detik: SDE_SEAL_TTL_SECONDS, kunci_id: keyId });
}

// ---- API admin ----

function publicKey(row) {
  const devices = parseDevices(row);
  return {
    id: row.id, label: row.label, status: row.status, mode: row.mode,
    max_devices: row.max_devices == null ? null : Number(row.max_devices),
    devices, devices_count: devices.length,
    expires_at: row.expires_at == null ? null : Number(row.expires_at),
    created_at: Number(row.created_at),
  };
}

export async function handleSdeAdmin(request, env, url, admin) {
  const path = url.pathname;
  if (!path.startsWith('/api/admin/sde-keys')) return null;
  if (!admin) return sdeJson({ ok: false, error: 'not found' }, 404);
  if (!safeEqualHex(String(request.headers.get('x-csrf') || ''), await csrfToken(env))) return sdeJson({ ok: false, error: 'csrf tidak valid' }, 403);
  if (!(await checkRateLimit(env, 'sde-admin:' + clientIp(request), SDE_ADMIN_LIMIT, SDE_ADMIN_WINDOW_MS))) return sdeJson({ ok: false, error: 'terlalu banyak permintaan' }, 429);
  const method = request.method;
  async function readJson() {
    const raw = await readCappedBody(request, 100 * 1024);
    if (raw === null) return { err: 'body terlalu besar (maks 100 KB)' };
    if (!raw || raw.length === 0) return { body: {} };
    try { return { body: JSON.parse(new TextDecoder().decode(raw)) }; } catch (e) { return { err: 'body JSON tidak valid' }; }
  }
  // GET /api/admin/sde-keys — daftar kunci (tanpa hash).
  if (path === '/api/admin/sde-keys' && method === 'GET') {
    const rows = await env.DB.prepare(`SELECT id, key_hash, label, status, mode, max_devices, devices_json, expires_at, created_at FROM sde_keys ORDER BY created_at DESC`).all();
    return sdeJson({ ok: true, keys: (rows.results || []).map(publicKey) });
  }
  // GET /api/admin/sde-keys/logs — log validasi (metadata saja).
  if (path === '/api/admin/sde-keys/logs' && method === 'GET') {
    const limit = Math.min(Math.max(parseInt(url.searchParams.get('limit') || '50', 10) || 50, 1), 200);
    const rows = await env.DB.prepare(`SELECT ts, key_id, hasil FROM sde_logs ORDER BY ts DESC LIMIT ?`).bind(limit).all();
    return sdeJson({ ok: true, logs: rows.results || [] });
  }
  // POST /api/admin/sde-keys — buat kunci baru (step-up wajib).
  if (path === '/api/admin/sde-keys' && method === 'POST') {
    const step = await requireStepUp(request, env);
    if (step) return step;
    const { body, err } = await readJson();
    if (err) return sdeJson({ ok: false, error: err }, 400);
    const label = String(body.label || '').trim();
    const mode = String(body.mode || 'device_bound');
    const expiresDays = (body.expires_days === undefined || body.expires_days === null || body.expires_days === '') ? null : Number(body.expires_days);
    const expiresAtRaw = (body.expires_at === undefined || body.expires_at === null || body.expires_at === '') ? null : Number(body.expires_at);
    let maxDevices = (body.max_devices === undefined || body.max_devices === null || body.max_devices === '') ? null : Number(body.max_devices);
    if (!label || label.length > 80) return sdeJson({ ok: false, error: 'label wajib 1–80 karakter' }, 400);
    if (mode !== 'device_bound' && mode !== 'multi_device') return sdeJson({ ok: false, error: 'mode harus device_bound atau multi_device' }, 400);
    if (mode === 'device_bound') maxDevices = null;
    else if (maxDevices !== null && (!Number.isInteger(maxDevices) || maxDevices < 1 || maxDevices > 100)) return sdeJson({ ok: false, error: 'max_devices harus 1–100 atau kosong (tanpa batas)' }, 400);
    let expiresAt = null;
    if (expiresDays !== null) {
      if (!Number.isInteger(expiresDays) || expiresDays < 1 || expiresDays > 3650) return sdeJson({ ok: false, error: 'expires_days harus 1–3650' }, 400);
      expiresAt = Date.now() + expiresDays * 86400000;
    } else if (expiresAtRaw !== null) {
      if (!Number.isFinite(expiresAtRaw) || expiresAtRaw <= Date.now()) return sdeJson({ ok: false, error: 'expires_at harus waktu di masa depan (milidetik Unix)' }, 400);
      expiresAt = expiresAtRaw;
    }
    // Kunci pribadi dibuat di server, ditampilkan SEKALI ke admin, lalu
    // hanya hash SHA-256-nya yang disimpan — plaintext tidak pernah
    // ditulis ke D1, log, atau respons lain.
    const personal = generatePersonalKey();
    const hash = await sha256Hex(personal);
    const id = 'sde-' + randomHex(4);
    const now = Date.now();
    await env.DB.prepare(`INSERT INTO sde_keys (id, key_hash, label, status, mode, max_devices, devices_json, expires_at, created_at, updated_at) VALUES (?, ?, ?, 'active', ?, ?, '[]', ?, ?, ?)`).bind(id, hash, label, mode, maxDevices, expiresAt, now, now).run();
    await sdeLog(env, id, 'admin_create');
    return sdeJson({ ok: true, key: { id, label, status: 'active', mode, max_devices: maxDevices, devices: [], devices_count: 0, expires_at: expiresAt, created_at: now }, kunci_pribadi: personal }, 201);
  }
  // POST /api/admin/sde-keys/:id/extend|revoke|ban|unban (step-up wajib).
  const m = path.match(/^\/api\/admin\/sde-keys\/([^/]+)\/(extend|revoke|ban|unban)$/);
  if (m && method === 'POST') {
    const keyId = m[1];
    const action = m[2];
    if (!/^sde-[0-9a-f]{8}$/.test(keyId)) return sdeJson({ ok: false, error: 'key_id tidak valid' }, 400);
    const step = await requireStepUp(request, env);
    if (step) return step;
    const row = await env.DB.prepare(`SELECT id FROM sde_keys WHERE id = ?`).bind(keyId).first();
    if (!row) return sdeJson({ ok: false, error: 'kunci tidak ditemukan' }, 404);
    const now = Date.now();
    if (action === 'extend') {
      const { body, err } = await readJson();
      if (err) return sdeJson({ ok: false, error: err }, 400);
      const days = (body.days === undefined || body.days === null || body.days === '') ? null : Number(body.days);
      const atRaw = (body.expires_at === undefined || body.expires_at === null || body.expires_at === '') ? null : Number(body.expires_at);
      let expiresAt = null;
      if (days !== null) {
        if (!Number.isInteger(days) || days < 1 || days > 3650) return sdeJson({ ok: false, error: 'days harus 1–3650' }, 400);
        const cur = await env.DB.prepare(`SELECT expires_at FROM sde_keys WHERE id = ?`).bind(keyId).first();
        const base = Math.max(now, Number(cur?.expires_at) || 0);
        expiresAt = base + days * 86400000;
      } else if (atRaw !== null) {
        if (!Number.isFinite(atRaw) || atRaw <= now) return sdeJson({ ok: false, error: 'expires_at harus waktu di masa depan (milidetik Unix)' }, 400);
        expiresAt = atRaw;
      } else {
        return sdeJson({ ok: false, error: 'isi days atau expires_at' }, 400);
      }
      await env.DB.prepare(`UPDATE sde_keys SET expires_at = ?, updated_at = ? WHERE id = ?`).bind(expiresAt, now, keyId).run();
      await sdeLog(env, keyId, 'admin_extend');
      return sdeJson({ ok: true, key_id: keyId, expires_at: expiresAt });
    }
    const status = action === 'revoke' ? 'revoked' : action === 'ban' ? 'banned' : 'active';
    await env.DB.prepare(`UPDATE sde_keys SET status = ?, updated_at = ? WHERE id = ?`).bind(status, now, keyId).run();
    await sdeLog(env, keyId, 'admin_' + action);
    return sdeJson({ ok: true, key_id: keyId, status });
  }
  return sdeJson({ ok: false, error: 'not found' }, 404);
}

// ---- Panel admin /kendali/sde-kunci ----

function wibShort(ms) {
  const n = Number(ms || 0);
  if (!n) return '—';
  return new Date(n + 7 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 16);
}

export async function renderSdePanel(env, csrf, nav, notice) {
  const rows = await env.DB.prepare(`SELECT id, key_hash, label, status, mode, max_devices, devices_json, expires_at, created_at FROM sde_keys ORDER BY created_at DESC`).all();
  const keys = (rows.results || []).map(publicKey);
  const now = Date.now();
  const total = keys.length;
  const active = keys.filter(k => k.status === 'active' && !(k.expires_at && k.expires_at <= now)).length;
  const expired = keys.filter(k => k.status === 'active' && k.expires_at && k.expires_at <= now).length;
  const revoked = keys.filter(k => k.status === 'revoked').length;
  const banned = keys.filter(k => k.status === 'banned').length;
  const statusBadge = k => {
    if (k.status === 'revoked') return '<b style="color:#dc2626">DICABUT</b>';
    if (k.status === 'banned') return '<b style="color:#dc2626">DI-BAN</b>';
    if (k.expires_at && k.expires_at <= now) return '<b style="color:#d97706">KEDALUWARSA</b>';
    return '<b style="color:#16a34a">AKTIF</b>';
  };
  const keyRows = keys.map(k => {
    const acts = [];
    acts.push('<button type="button" data-act="extend" data-id="' + esc(k.id) + '">Perpanjang</button>');
    if (k.status === 'active') {
      acts.push('<button type="button" data-act="revoke" data-id="' + esc(k.id) + '" style="background:#dc2626">Cabut</button>');
      acts.push('<button type="button" data-act="ban" data-id="' + esc(k.id) + '" style="background:#dc2626">Ban</button>');
    } else {
      acts.push('<button type="button" data-act="unban" data-id="' + esc(k.id) + '">Lepas ban/cabut</button>');
    }
    return '<tr><td data-label="Label">' + esc(k.label) + '<br><span style="opacity:.6">' + esc(k.id) + '</span></td><td data-label="Status">' + statusBadge(k) + '</td><td data-label="Mode">' + esc(k.mode) + (k.mode === 'multi_device' ? (k.max_devices ? ' (maks ' + k.max_devices + ')' : ' (tanpa batas)') : '') + '</td><td data-label="Perangkat">' + k.devices_count + (k.devices_count ? '<br><span style="opacity:.6">' + esc(k.devices.join(', ')) + '</span>' : '') + '</td><td data-label="Berakhir">' + (k.expires_at ? esc(wibShort(k.expires_at)) : 'tidak pernah') + '</td><td data-label="Dibuat">' + esc(wibShort(k.created_at)) + '</td><td data-label="Aksi">' + acts.join(' ') + '</td></tr>';
  }).join('') || '<tr><td colspan="7">Belum ada kunci. Buat kunci pertama di bawah.</td></tr>';
  return `<h2>Kunci SDE</h2>${nav}${notice}<div id="sde-msg"></div><div class="card"><h3>Statistik</h3><p>Total <b>${total}</b> · Aktif <b>${active}</b> · Kedaluwarsa <b>${expired}</b> · Dicabut <b>${revoked}</b> · Di-ban <b>${banned}</b></p><p style="font-size:13px;opacity:.7">Kunci pribadi dibuat server dan ditampilkan sekali saja saat dibuat — yang disimpan hanya hash SHA-256-nya. KUNCI OTAK disimpan sebagai Worker Secret <code>SDE_BRAIN_KEY</code>, tidak pernah tampil di panel ini. Mutasi kunci (buat/perpanjang/cabut/ban) meminta verifikasi ulang: masukkan lagi kata sandi admin/token induk; berlaku 10 menit.</p></div><div class="card" id="sde-newkey" hidden><h3>Kunci baru — simpan sekarang</h3><p style="font-size:13px;color:#dc2626;font-weight:700">Kunci pribadi ini HANYA tampil sekali. Salin dan berikan ke pemiliknya sekarang — setelah halaman dimuat ulang, kunci ini tidak bisa dilihat lagi.</p><p><code id="sde-newkey-val" style="font-size:18px;letter-spacing:1px"></code> <button type="button" id="sde-copy">Salin</button></p></div><div class="card"><h3>Buat kunci baru</h3><form id="sde-create-form"><label>Label<input name="label" required maxlength="80" placeholder="mis. Budi — POCO X6 Pro" autocomplete="off"></label><label>Mode ikatan<select name="mode" id="sde-mode"><option value="device_bound">device_bound — perangkat pertama mengklaim, perangkat lain ditolak</option><option value="multi_device">multi_device — bebas sampai batas perangkat</option></select></label><label id="sde-maxdev-wrap" hidden>Maks perangkat<input name="max_devices" type="number" min="1" max="100" placeholder="kosong = tanpa batas"></label><label>Masa berlaku (hari)<input name="expires_days" type="number" min="1" max="3650" placeholder="kosong = tidak pernah kedaluwarsa"></label><p><button type="submit">Buat kunci</button></p></form></div><div class="card"><h3>Daftar kunci</h3><table><thead><tr><th>Label</th><th>Status</th><th>Mode</th><th>Perangkat</th><th>Berakhir</th><th>Dibuat</th><th>Aksi</th></tr></thead><tbody id="sde-keys-body">${keyRows}</tbody></table></div><div class="card"><h3>Log validasi terakhir</h3><p style="font-size:13px;opacity:.7">Hanya metadata (waktu, id kunci, hasil) — tidak pernah nilai kunci atau token.</p><table><thead><tr><th>Waktu (WIB)</th><th>Kunci</th><th>Hasil</th></tr></thead><tbody id="sde-logs-body"><tr><td colspan="3">Memuat…</td></tr></tbody></table></div><style>#sde-stepup-modal:not([hidden]),#sde-extend-modal:not([hidden]){display:flex}</style><div id="sde-stepup-modal" hidden style="position:fixed;inset:0;background:rgba(0,0,0,.5);align-items:center;justify-content:center;z-index:50"><div class="card" style="max-width:420px;width:92%;margin:0"><h3>Verifikasi ulang</h3><p style="font-size:13px">Operasi ini sensitif. Masukkan lagi kata sandi admin / token induk. Berlaku 10 menit.</p><form id="sde-stepup-form"><label>Kata sandi admin<input name="password" type="password" required autocomplete="off"></label><p><button type="submit">Verifikasi</button> <button type="button" id="sde-stepup-cancel">Batal</button></p><p id="sde-stepup-err" style="color:#dc2626;font-size:13px"></p></form></div></div><div id="sde-extend-modal" hidden style="position:fixed;inset:0;background:rgba(0,0,0,.5);align-items:center;justify-content:center;z-index:50"><div class="card" style="max-width:420px;width:92%;margin:0"><h3>Perpanjang kunci</h3><form id="sde-extend-form"><label>Tambah berapa hari?<input name="days" type="number" min="1" max="3650" value="30" required></label><p><button type="submit">Perpanjang</button> <button type="button" id="sde-extend-cancel">Batal</button></p></form></div></div><script>
var SDE_CSRF = ${JSON.stringify(csrf)};
var sdeStepUpToken = '';
var sdeRetryAfterStepUp = null;
var sdeExtendId = '';
function sdeEl(id) { return document.getElementById(id); }
function sdeMsg(t, bad) { var m = sdeEl('sde-msg'); if (!m) return; m.innerHTML = '<div class="card" style="border-left:4px solid ' + (bad ? '#dc2626' : '#16a34a') + '"><p style="margin:0">' + t + '</p></div>'; }
function sdeEsc(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
function sdeApi(path, method, body) {
  var h = {'Content-Type': 'application/json', 'x-csrf': SDE_CSRF};
  if (sdeStepUpToken) h['x-step-up'] = sdeStepUpToken;
  return fetch(path, {method: method, headers: h, body: body ? JSON.stringify(body) : undefined}).then(function(r) { return r.json().then(function(j) { return {status: r.status, json: j}; }); });
}
function sdeWithStepUp(fn) {
  return fn().then(function(res) {
    if (res && res.json && res.json.code === 'STEP_UP_REQUIRED') {
      sdeRetryAfterStepUp = function() { return sdeWithStepUp(fn); };
      sdeEl('sde-stepup-modal').hidden = false;
      return null;
    }
    return res;
  });
}
function sdeWib(ms) { var n = Number(ms || 0); if (!n) return '—'; return new Date(n + 7 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 16); }
function sdeBadge(k) {
  var now = Date.now();
  if (k.status === 'revoked') return '<b style="color:#dc2626">DICABUT</b>';
  if (k.status === 'banned') return '<b style="color:#dc2626">DI-BAN</b>';
  if (k.expires_at && k.expires_at <= now) return '<b style="color:#d97706">KEDALUWARSA</b>';
  return '<b style="color:#16a34a">AKTIF</b>';
}
function sdeLoadKeys() {
  sdeApi('/api/admin/sde-keys', 'GET').then(function(res) {
    if (!res || !res.json.ok) { sdeMsg('Gagal memuat kunci: ' + (res && res.json.error ? res.json.error : 'tidak diketahui'), true); return; }
    var rows = res.json.keys.map(function(k) {
      var acts = '<button type="button" data-act="extend" data-id="' + sdeEsc(k.id) + '">Perpanjang</button>';
      if (k.status === 'active') {
        acts += ' <button type="button" data-act="revoke" data-id="' + sdeEsc(k.id) + '" style="background:#dc2626">Cabut</button>';
        acts += ' <button type="button" data-act="ban" data-id="' + sdeEsc(k.id) + '" style="background:#dc2626">Ban</button>';
      } else {
        acts += ' <button type="button" data-act="unban" data-id="' + sdeEsc(k.id) + '">Lepas ban/cabut</button>';
      }
      return '<tr><td data-label="Label">' + sdeEsc(k.label) + '<br><span style="opacity:.6">' + sdeEsc(k.id) + '</span></td><td data-label="Status">' + sdeBadge(k) + '</td><td data-label="Mode">' + sdeEsc(k.mode) + (k.mode === 'multi_device' ? (k.max_devices ? ' (maks ' + k.max_devices + ')' : ' (tanpa batas)') : '') + '</td><td data-label="Perangkat">' + k.devices_count + (k.devices_count ? '<br><span style="opacity:.6">' + sdeEsc(k.devices.join(', ')) + '</span>' : '') + '</td><td data-label="Berakhir">' + (k.expires_at ? sdeEsc(sdeWib(k.expires_at)) : 'tidak pernah') + '</td><td data-label="Dibuat">' + sdeEsc(sdeWib(k.created_at)) + '</td><td data-label="Aksi">' + acts + '</td></tr>';
    }).join('');
    sdeEl('sde-keys-body').innerHTML = rows || '<tr><td colspan="7">Belum ada kunci.</td></tr>';
  });
}
function sdeLoadLogs() {
  sdeApi('/api/admin/sde-keys/logs?limit=50', 'GET').then(function(res) {
    if (!res || !res.json.ok) { sdeEl('sde-logs-body').innerHTML = '<tr><td colspan="3">Gagal memuat log.</td></tr>'; return; }
    var rows = res.json.logs.map(function(l) {
      return '<tr><td>' + sdeEsc(sdeWib(l.ts)) + '</td><td>' + sdeEsc(l.key_id || '—') + '</td><td>' + sdeEsc(l.hasil) + '</td></tr>';
    }).join('');
    sdeEl('sde-logs-body').innerHTML = rows || '<tr><td colspan="3">Belum ada log.</td></tr>';
  });
}
sdeEl('sde-mode').addEventListener('change', function(e) { sdeEl('sde-maxdev-wrap').hidden = e.target.value !== 'multi_device'; });
sdeEl('sde-create-form').addEventListener('submit', function(e) {
  e.preventDefault();
  var f = e.target;
  var data = {label: f.label.value.trim(), mode: f.mode.value, expires_days: f.expires_days.value ? parseInt(f.expires_days.value, 10) : null, max_devices: (f.mode.value === 'multi_device' && f.max_devices.value) ? parseInt(f.max_devices.value, 10) : null};
  sdeWithStepUp(function() { return sdeApi('/api/admin/sde-keys', 'POST', data); }).then(function(res) {
    if (!res) return;
    if (res.json.ok) {
      sdeEl('sde-newkey-val').textContent = res.json.kunci_pribadi;
      sdeEl('sde-newkey').hidden = false;
      sdeMsg('Kunci baru dibuat (' + sdeEsc(res.json.key.id) + '). Salin kunci pribadinya sekarang — hanya tampil sekali.');
      f.reset();
      sdeEl('sde-maxdev-wrap').hidden = true;
      sdeLoadKeys();
      sdeLoadLogs();
    } else { sdeMsg('Gagal: ' + sdeEsc(res.json.error || 'tidak diketahui'), true); }
  });
});
sdeEl('sde-copy').addEventListener('click', function() {
  var v = sdeEl('sde-newkey-val').textContent;
  if (navigator.clipboard && navigator.clipboard.writeText) { navigator.clipboard.writeText(v); sdeMsg('Kunci disalin.'); }
});
sdeEl('sde-keys-body').addEventListener('click', function(e) {
  var b = e.target.closest ? e.target.closest('button[data-act]') : null;
  if (!b) return;
  var act = b.getAttribute('data-act');
  var id = b.getAttribute('data-id');
  if (act === 'extend') { sdeExtendId = id; sdeEl('sde-extend-modal').hidden = false; return; }
  var label = act === 'revoke' ? 'mencabut' : act === 'ban' ? 'mem-ban' : 'melepas ban/cabut pada';
  if (!confirm('Yakin ' + label + ' kunci ' + id + '?')) return;
  sdeWithStepUp(function() { return sdeApi('/api/admin/sde-keys/' + id + '/' + act, 'POST', {}); }).then(function(res) {
    if (!res) return;
    if (res.json.ok) { sdeMsg('Berhasil: ' + act + ' ' + id + '.'); sdeLoadKeys(); sdeLoadLogs(); }
    else { sdeMsg('Gagal: ' + sdeEsc(res.json.error || 'tidak diketahui'), true); }
  });
});
sdeEl('sde-extend-form').addEventListener('submit', function(e) {
  e.preventDefault();
  if (!sdeExtendId) { sdeMsg('Pilih kunci dulu dari daftar.', true); sdeEl('sde-extend-modal').hidden = true; return; }
  var days = parseInt(e.target.days.value, 10);
  sdeEl('sde-extend-modal').hidden = true;
  sdeWithStepUp(function() { return sdeApi('/api/admin/sde-keys/' + sdeExtendId + '/extend', 'POST', {days: days}); }).then(function(res) {
    if (!res) return;
    if (res.json.ok) { sdeMsg('Kunci diperpanjang sampai ' + sdeEsc(sdeWib(res.json.expires_at)) + '.'); sdeLoadKeys(); sdeLoadLogs(); }
    else { sdeMsg('Gagal: ' + sdeEsc(res.json.error || 'tidak diketahui'), true); }
  });
});
sdeEl('sde-extend-cancel').addEventListener('click', function() { sdeEl('sde-extend-modal').hidden = true; });
sdeEl('sde-stepup-form').addEventListener('submit', function(e) {
  e.preventDefault();
  var pw = e.target.password.value;
  sdeApi('/api/admin/step-up', 'POST', {password: pw}).then(function(res) {
    if (res && res.json.ok) {
      sdeStepUpToken = res.json.step_up_token;
      sdeEl('sde-stepup-modal').hidden = true;
      sdeEl('sde-stepup-err').textContent = '';
      e.target.reset();
      var retry = sdeRetryAfterStepUp;
      sdeRetryAfterStepUp = null;
      if (retry) retry().then(function(r) {
        if (!r) return;
        if (r.json.ok) { sdeMsg('Berhasil.'); sdeLoadKeys(); sdeLoadLogs(); }
        else { sdeMsg('Gagal: ' + sdeEsc(r.json.error || 'tidak diketahui'), true); }
      });
    } else { sdeEl('sde-stepup-err').textContent = 'Verifikasi gagal. Coba lagi.'; }
  });
});
sdeEl('sde-stepup-cancel').addEventListener('click', function() { sdeEl('sde-stepup-modal').hidden = true; sdeRetryAfterStepUp = null; });
sdeLoadLogs();
</script>`;
}
