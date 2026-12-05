// threat.js — Perisai: pertahanan berlapis "Pyramid of Pain" untuk hozin-cms.
//
// Enam level, dari yang paling mudah diganti penyerang sampai yang paling
// menyakitkan bila diblokir:
//   L1 Hash    — hash SHA-256 konten (upload/share) yang terdaftar diblokir.
//   L2 IP      — IP dalam daftar blokir ditolak.
//   L3 Domain  — Referer/Origin dari domain yang diblokir ditolak.
//   L4 Artefak — pola serangan di request (SQLi/XSS/traversal/path probe/
//                user-agent tool scanner) dinilai skor; melewati ambang
//                -> diblokir (ENFORCE) / dicatat (PANTAU).
//   L5 Tools   — perilaku scanner: rentetan hit ke path probe dalam
//                jendela waktu -> auto-ban IP sementara.
//   L6 TTP     — pola taktik lintas request: enumerasi (banyak path probe
//                BERBEDA) dan credential stuffing (banyak login gagal ke
//                satu akun dari banyak IP) -> kunci IP/akun sementara.
//
// Mode: PANTAU (default) = hanya mencatat ke threat_log, tidak pernah
// memblokir. ENFORCE = memblokir + auto-ban. Mode + semua ambang disimpan
// di cms_settings (kunci threat_*) dengan default di THREAT_CONFIG_DEFAULTS
// di bawah — tidak ada angka ajaib tersebar di kode.
//
// Degradasi anggun: kegagalan D1 apa pun membuat modul fail-open (request
// publik tetap jalan, panel menampilkan "degradasi"). checkThreat TIDAK
// PERNAH melempar. Log hanya metadata (IP, level, aturan, aksi, path,
// detail non-rahasia) — tidak pernah isi body, password, atau token.
import { esc, html, clientIp, readCappedBody, safeEqualHex } from './util.js';
import { getAllSettings } from './store.js';
import { checkRateLimit } from './security.js';
import { csrfToken } from './auth.js';
import { requireStepUp } from './sde-otak.js';

// ---- Konfigurasi (satu tempat; cms_settings menimpa default) ----

export const THREAT_CONFIG_DEFAULTS = {
  mode: 'pantau', // 'pantau' | 'enforce'
  l4ScoreBlock: 40, // skor artefak minimal untuk blokir (L4)
  scanWindowMs: 10 * 60 * 1000, // jendela hitung probe (L5/L6)
  scanProbeLimit: 8, // jumlah probe dalam jendela -> auto-ban (L5)
  enumPathsLimit: 5, // jumlah path probe BERBEDA dalam jendela -> auto-ban (L6)
  autoBanMs: 60 * 60 * 1000, // durasi auto-ban IP
  stuffingIpLimit: 5, // IP berbeda gagal login ke 1 akun dalam jendela -> kunci akun (L6)
  stuffingWindowMs: 15 * 60 * 1000, // jendela hitung stuffing (L6)
  accountLockMs: 30 * 60 * 1000, // durasi kunci akun (L6)
  logRetentionDays: 30, // retensi threat_log (prune saat panel dibuka)
  cacheTtlMs: 60 * 1000, // TTL cache config + daftar blokir di memori isolate
};

// Kunci cms_settings -> field config (kind + batas validasi). Hanya kunci
// di sini yang bisa diubah lewat panel / API — kunci lain ditolak.
const THREAT_SETTING_KEYS = {
  threat_mode: { field: 'mode', kind: 'mode' },
  threat_l4_score_block: { field: 'l4ScoreBlock', kind: 'int', min: 1, max: 200 },
  threat_scan_window_ms: { field: 'scanWindowMs', kind: 'int', min: 60 * 1000, max: 24 * 3600 * 1000 },
  threat_scan_probe_limit: { field: 'scanProbeLimit', kind: 'int', min: 2, max: 100 },
  threat_enum_paths_limit: { field: 'enumPathsLimit', kind: 'int', min: 2, max: 50 },
  threat_auto_ban_ms: { field: 'autoBanMs', kind: 'int', min: 60 * 1000, max: 7 * 24 * 3600 * 1000 },
  threat_stuffing_ip_limit: { field: 'stuffingIpLimit', kind: 'int', min: 2, max: 50 },
  threat_stuffing_window_ms: { field: 'stuffingWindowMs', kind: 'int', min: 60 * 1000, max: 24 * 3600 * 1000 },
  threat_account_lock_ms: { field: 'accountLockMs', kind: 'int', min: 60 * 1000, max: 7 * 24 * 3600 * 1000 },
};
export const THREAT_CONFIG_KEYS = Object.keys(THREAT_SETTING_KEYS);

export const THREAT_BLOCK_TYPES = ['ip', 'domain', 'hash', 'account'];

// Rate limit endpoint admin Perisai (JSON API): 30/menit per IP.
const THREAT_ADMIN_LIMIT = 30;
const THREAT_ADMIN_WINDOW_MS = 60 * 1000;

// ---- Aturan artefak L4 (pola + skor; bukan angka ajaib di logika) ----
// target: 'url' = path+query (sudah URL-decode), 'path' = path saja,
// 'ua' = User-Agent. Skor dijumlahkan; >= l4ScoreBlock -> blokir.
export const THREAT_L4_RULES = [
  { id: 'sqli', score: 40, target: 'url', re: /(union\s+select|or\s+1\s*=\s*1|'\s*or\s+'|"\s*or\s+"|drop\s+table|insert\s+into|select\s+.+\s+from\s+|sleep\s*\(\s*\d|benchmark\s*\(|;\s*--\s*$)/i },
  { id: 'xss', score: 40, target: 'url', re: /(<script|onerror\s*=|onload\s*=|<iframe|javascript\s*:|vbscript\s*:)/i },
  { id: 'traversal', score: 40, target: 'url', re: /(\.\.\/|\.\.%2f|%2e%2e%2f|%252e%252e)/i },
  { id: 'probe-path', score: 30, target: 'path', re: /^\/(\.env|\.git(\/|$)|wp-admin|wp-login|phpmyadmin|admin\.php|config\.php|\.svn|backup\.zip|\.sql$|xmlrpc\.php)/i },
  { id: 'scanner-ua', score: 25, target: 'ua', re: /(sqlmap|nikto|nmap|masscan|dirbuster|gobuster|hydra|acunetix|nessus|zgrab|wpscan|whatweb)/i },
];

// ---- SQL (satu tempat; MockDB test.mjs meniru pola persis ini) ----

const SQL_ACTIVE_BLOCKS = `SELECT id, type, value, reason, source, created_by, created_at, expires_at FROM threat_blocks WHERE expires_at IS NULL OR expires_at > ? ORDER BY created_at DESC`;
const SQL_BLOCK_BY_TYPE_VALUE = `SELECT id, type, value, reason, source, created_by, created_at, expires_at FROM threat_blocks WHERE type = ? AND value = ?`;
const SQL_ALL_BLOCKS = `SELECT id, type, value, reason, source, created_by, created_at, expires_at FROM threat_blocks ORDER BY created_at DESC`;
const SQL_INSERT_BLOCK = `INSERT INTO threat_blocks (type, value, reason, source, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)`;
const SQL_UPDATE_BLOCK = `UPDATE threat_blocks SET expires_at = ?, reason = ?, source = ? WHERE type = ? AND value = ?`;
const SQL_DELETE_BLOCK_ID = `DELETE FROM threat_blocks WHERE id = ?`;
const SQL_DELETE_BLOCK_TV = `DELETE FROM threat_blocks WHERE type = ? AND value = ?`;
const SQL_INSERT_LOG = `INSERT INTO threat_log (ts, ip, level, rule, action, path, detail) VALUES (?, ?, ?, ?, ?, ?, ?)`;
const SQL_COUNT_LOG_IP_LEVEL = `SELECT COUNT(*) AS n FROM threat_log WHERE ip = ? AND level = ? AND ts > ?`;
const SQL_IPS_LOG_LEVEL_DETAIL = `SELECT ip FROM threat_log WHERE level = ? AND detail = ? AND ts > ?`;
const SQL_PATHS_LOG_IP = `SELECT path, level FROM threat_log WHERE ip = ? AND ts > ?`;
const SQL_RECENT_LOGS = `SELECT ts, ip, level, rule, action, path, detail FROM threat_log ORDER BY ts DESC LIMIT ?`;
const SQL_COUNT_LOG_SINCE = `SELECT COUNT(*) AS n FROM threat_log WHERE ts > ?`;
const SQL_PRUNE_LOG = `DELETE FROM threat_log WHERE ts < ?`;

// ---- Cache memori isolate (config + blokir aktif) ----

let cache = { at: 0, config: null, blocks: null, degraded: false };

export function resetThreatCacheForTest() {
  cache = { at: 0, config: null, blocks: null, degraded: false };
}

function cacheFresh() {
  return cache.at > 0 && (Date.now() - cache.at) < THREAT_CONFIG_DEFAULTS.cacheTtlMs;
}

function parseThreatInt(raw, fallback, min, max) {
  const n = parseInt(String(raw ?? ''), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}

// Muat config + blokir aktif sekaligus (1x per TTL per isolate). Gagal D1
// -> degraded: config default, daftar blokir kosong, fail-open.
async function ensureCache(env) {
  if (cacheFresh()) return;
  const cfg = { ...THREAT_CONFIG_DEFAULTS, degraded: false };
  let blocks = [];
  try {
    const all = await getAllSettings(env);
    for (const [key, spec] of Object.entries(THREAT_SETTING_KEYS)) {
      const raw = all.get(key);
      if (raw === undefined) continue;
      if (spec.kind === 'mode') {
        if (raw === 'pantau' || raw === 'enforce') cfg[spec.field] = raw;
      } else {
        cfg[spec.field] = parseThreatInt(raw, THREAT_CONFIG_DEFAULTS[spec.field], spec.min, spec.max);
      }
    }
    const rows = await env.DB.prepare(SQL_ACTIVE_BLOCKS).bind(Date.now()).all();
    blocks = rows.results || [];
  } catch (e) {
    cfg.degraded = true;
    blocks = [];
  }
  cache = { at: Date.now(), config: cfg, blocks, degraded: cfg.degraded };
}

export async function getThreatConfig(env) {
  await ensureCache(env);
  return cache.config;
}

export async function getActiveBlocks(env) {
  await ensureCache(env);
  return cache.blocks;
}

function invalidateThreatCache() {
  cache.at = 0;
}

// ---- Blokir (CRUD) ----

export async function getThreatBlocks(env) {
  const rows = await env.DB.prepare(SQL_ALL_BLOCKS).all();
  return rows.results || [];
}

// Tambah blokir (manual atau auto). Bila (type, value) sudah ada, hanya
// diperpanjang bila masa berlaku baru lebih lama — blokir permanen/manual
// tidak pernah dipendekkan oleh auto-ban.
export async function addThreatBlock(env, { type, value, reason, source, createdBy, expiresAt }) {
  const t = String(type || '').trim();
  const v = String(value || '').trim().slice(0, 200);
  if (!THREAT_BLOCK_TYPES.includes(t)) return { ok: false, error: 'type harus ip, domain, hash, atau account' };
  if (!v) return { ok: false, error: 'value wajib diisi' };
  if (t === 'domain') {
    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(v)) return { ok: false, error: 'domain tidak valid' };
  }
  if (t === 'ip') {
    if (!/^(\d{1,3}\.){3}\d{1,3}$/.test(v) && !/^[0-9a-f:]+$/i.test(v)) return { ok: false, error: 'IP tidak valid' };
  }
  if (t === 'hash') {
    if (!/^[0-9a-f]{64}$/i.test(v)) return { ok: false, error: 'hash harus SHA-256 (64 hex)' };
  }
  const val = t === 'domain' || t === 'hash' ? v.toLowerCase() : v;
  const exp = expiresAt == null ? null : Number(expiresAt);
  const rows = await env.DB.prepare(SQL_BLOCK_BY_TYPE_VALUE).bind(t, val).all();
  const cur = (rows.results || [])[0];
  const now = Date.now();
  if (cur) {
    const curExp = cur.expires_at == null ? Infinity : Number(cur.expires_at);
    const newExp = exp == null ? Infinity : exp;
    if (newExp > curExp) {
      await env.DB.prepare(SQL_UPDATE_BLOCK).bind(exp, String(reason || ''), String(source || 'manual'), t, val).run();
    }
    invalidateThreatCache();
    return { ok: true, id: cur.id, updated: newExp > curExp };
  }
  await env.DB.prepare(SQL_INSERT_BLOCK).bind(t, val, String(reason || ''), String(source || 'manual'), String(createdBy || 'admin'), now, exp).run();
  invalidateThreatCache();
  return { ok: true };
}

export async function deleteThreatBlock(env, id) {
  const n = Number(id);
  if (!Number.isInteger(n) || n < 1) return { ok: false, error: 'id tidak valid' };
  await env.DB.prepare(SQL_DELETE_BLOCK_ID).bind(n).run();
  invalidateThreatCache();
  return { ok: true };
}

export async function isHashBlocked(env, hashHex) {
  try {
    const blocks = await getActiveBlocks(env);
    const h = String(hashHex || '').toLowerCase();
    return blocks.some(b => b.type === 'hash' && String(b.value).toLowerCase() === h);
  } catch (e) {
    return false;
  }
}

export async function threatHashBytes(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

// ---- Log ancaman (metadata saja; gagal tulis tidak menggagalkan request) ----

export async function logThreat(env, { ip, level, rule, action, path, detail }) {
  try {
    await env.DB.prepare(SQL_INSERT_LOG).bind(Date.now(), String(ip || ''), String(level || ''), String(rule || ''), String(action || ''), String(path || '').slice(0, 500), String(detail || '').slice(0, 500)).run();
  } catch (e) { /* abaikan */ }
}

export async function getThreatLogs(env, limit) {
  const n = Math.min(Math.max(parseInt(limit || 50, 10) || 50, 1), 500);
  const rows = await env.DB.prepare(SQL_RECENT_LOGS).bind(n).all();
  return rows.results || [];
}

export async function pruneThreatLog(env) {
  try {
    const cfg = await getThreatConfig(env);
    const cutoff = Date.now() - cfg.logRetentionDays * 24 * 3600 * 1000;
    const res = await env.DB.prepare(SQL_PRUNE_LOG).bind(cutoff).run();
    return Number(res && res.meta ? res.meta.changes : 0) || 0;
  } catch (e) {
    return 0;
  }
}

// ---- Mode + config (mutasi panel/API; step-up ditegakkan di handler) ----

export async function setThreatMode(env, mode) {
  if (mode !== 'pantau' && mode !== 'enforce') return { ok: false, error: 'mode harus pantau atau enforce' };
  await env.DB.prepare(`INSERT OR REPLACE INTO cms_settings (key, value) VALUES ('threat_mode', ?)`).bind(mode).run();
  invalidateThreatCache();
  return { ok: true, mode };
}

export async function setThreatConfig(env, key, value) {
  const spec = THREAT_SETTING_KEYS[key];
  if (!spec) return { ok: false, error: 'kunci config tidak dikenal' };
  if (spec.kind === 'mode') return setThreatMode(env, String(value || ''));
  const n = parseThreatInt(value, NaN, spec.min, spec.max);
  if (!Number.isFinite(n)) return { ok: false, error: 'nilai harus angka ' + spec.min + '–' + spec.max };
  // Kunci diinterpolasi sebagai literal SETELAH lolos allowlist
  // THREAT_SETTING_KEYS (bukan input mentah) — mengikuti pola worker.js
  // (VALUES ('site_title', ?)) yang juga dipakai MockDB test.mjs.
  await env.DB.prepare(`INSERT OR REPLACE INTO cms_settings (key, value) VALUES ('${key}', ?)`).bind(String(n)).run();
  invalidateThreatCache();
  return { ok: true, key, value: n };
}

export async function getThreatStatus(env) {
  const cfg = await getThreatConfig(env);
  const blocks = await getActiveBlocks(env);
  const counts = { ip: 0, domain: 0, hash: 0, account: 0 };
  for (const b of blocks) if (counts[b.type] !== undefined) counts[b.type]++;
  let logs24h = 0;
  try {
    const row = await env.DB.prepare(SQL_COUNT_LOG_SINCE).bind(Date.now() - 24 * 3600 * 1000).first();
    logs24h = Number(row?.n) || 0;
  } catch (e) { /* 0 */ }
  return { mode: cfg.mode, degraded: cfg.degraded, blocks: counts, totalBlocks: blocks.length, logs24h, config: { ...cfg, degraded: undefined } };
}

// ---- L4: nilai request ----

function refererHost(request) {
  const ref = request.headers.get('referer') || request.headers.get('origin') || '';
  if (!ref) return '';
  try {
    return new URL(ref).hostname.toLowerCase();
  } catch (e) {
    return '';
  }
}

export function scoreRequest(request, url) {
  let target = url.pathname + (url.search || '');
  try { target = decodeURIComponent(target); } catch (e) { /* pakai mentah */ }
  const ua = String(request.headers.get('user-agent') || '');
  let score = 0;
  const rules = [];
  for (const r of THREAT_L4_RULES) {
    const hay = r.target === 'ua' ? ua : r.target === 'path' ? url.pathname : target;
    if (r.re.test(hay)) { score += r.score; rules.push(r.id); }
  }
  return { score, rules, isProbe: rules.includes('probe-path') };
}

function threatBlockResponse(request, message) {
  const path = new URL(request.url).pathname;
  if (path.startsWith('/api/')) {
    return new Response(JSON.stringify({ ok: false, error: 'diblokir-perisai', message }), { status: 403, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
  }
  return html(`<div class="card"><h2>Diblokir Perisai</h2><p>${esc(message)}</p><p><a href="/">Kembali ke beranda</a></p></div>`, 403);
}

// ---- L5/L6: probe + auto-ban ----

async function autoBanOrWouldBan(env, cfg, ip, level, rule, reason) {
  if (cfg.mode === 'enforce') {
    try {
      await addThreatBlock(env, { type: 'ip', value: ip, reason, source: 'auto', createdBy: 'perisai-auto', expiresAt: Date.now() + cfg.autoBanMs });
    } catch (e) { /* abaikan */ }
    await logThreat(env, { ip, level, rule, action: 'auto-ban', path: '', detail: reason });
    return { banned: true, level };
  }
  await logThreat(env, { ip, level, rule: rule + '-would', action: 'would-ban', path: '', detail: reason });
  return { banned: false, level };
}

// Dipanggil tiap hit ke path probe (L4 id 'probe-path').
// L6 dulu (enumerasi: banyak path BERBEDA), baru L5 (rentetan hit).
// Mengembalikan {banned} — true hanya bila auto-ban benar-benar dibuat
// (mode ENFORCE); mode PANTAU hanya mencatat 'would-ban'.
async function noteProbeHit(env, cfg, ip, path) {
  await logThreat(env, { ip, level: '5', rule: 'l5-scan', action: 'log', path, detail: '' });
  const windowStart = Date.now() - cfg.scanWindowMs;
  let distinct = 0;
  try {
    const rows = await env.DB.prepare(SQL_PATHS_LOG_IP).bind(ip, windowStart).all();
    const paths = new Set((rows.results || []).filter(r => r.level === '5').map(r => r.path));
    distinct = paths.size;
  } catch (e) { distinct = 0; }
  if (distinct >= cfg.enumPathsLimit) {
    return autoBanOrWouldBan(env, cfg, ip, '6', 'l6-enumerasi', 'auto: enumerasi (L6) — ' + distinct + ' path probe berbeda dalam ' + Math.round(cfg.scanWindowMs / 60000) + ' menit');
  }
  let count = 0;
  try {
    const row = await env.DB.prepare(SQL_COUNT_LOG_IP_LEVEL).bind(ip, '5', windowStart).first();
    count = Number(row?.n) || 0;
  } catch (e) { count = 0; }
  if (count >= cfg.scanProbeLimit) {
    return autoBanOrWouldBan(env, cfg, ip, '5', 'l5-autoban', 'auto: pemindaian (L5) — ' + count + ' probe dalam ' + Math.round(cfg.scanWindowMs / 60000) + ' menit');
  }
  return { banned: false };
}

// ---- Middleware utama: dipanggil tiap request (setelah schema + admin) ----
// Tidak pernah melempar. Sesi admin dilewati pemanggil (worker.js).
// Halaman login dikecualikan dari blokir IP — rate-limit + kunci akun
// tetap jalan di handler login.
export async function checkThreat(request, env) {
  try {
    const cfg = await getThreatConfig(env);
    if (cfg.degraded) return null; // fail-open
    const url = new URL(request.url);
    const path = url.pathname;
    if (path === '/akun/login' || path === '/akun/logout' || path === '/kendali/login' || path === '/kendali/logout') return null;
    const ip = clientIp(request);
    const blocks = await getActiveBlocks(env);
    // L2 IP
    const ipBlock = blocks.find(b => b.type === 'ip' && b.value === ip);
    if (ipBlock) {
      await logThreat(env, { ip, level: '2', rule: 'l2-ip-block', action: cfg.mode === 'enforce' ? 'block' : 'allow-pantau', path, detail: ipBlock.reason || '' });
      return cfg.mode === 'enforce' ? threatBlockResponse(request, 'Alamat IP ini diblokir oleh Perisai.') : null;
    }
    // L3 Domain (Referer/Origin)
    const host = refererHost(request);
    if (host) {
      const domBlock = blocks.find(b => b.type === 'domain' && String(b.value).toLowerCase() === host);
      if (domBlock) {
        await logThreat(env, { ip, level: '3', rule: 'l3-domain-block', action: cfg.mode === 'enforce' ? 'block' : 'allow-pantau', path, detail: host });
        return cfg.mode === 'enforce' ? threatBlockResponse(request, 'Domain perujuk ini diblokir oleh Perisai.') : null;
      }
    }
    // L4 Artefak — skor + catat
    const scored = scoreRequest(request, url);
    if (scored.score > 0) {
      await logThreat(env, { ip, level: '4', rule: 'l4-' + scored.rules.join('+'), action: scored.score >= cfg.l4ScoreBlock ? (cfg.mode === 'enforce' ? 'block' : 'allow-pantau') : 'log', path, detail: 'skor ' + scored.score });
    }
    // L5/L6 — probe path (auto-ban di ENFORCE, would-ban di PANTAU)
    if (scored.isProbe) {
      const probe = await noteProbeHit(env, cfg, ip, path);
      if (probe.banned && cfg.mode === 'enforce') return threatBlockResponse(request, 'Perisai: aktivitas pemindaian terdeteksi, IP diblokir sementara.');
    }
    // L4 — blokir bila skor melewati ambang
    if (scored.score >= cfg.l4ScoreBlock) {
      return cfg.mode === 'enforce' ? threatBlockResponse(request, 'Perisai: pola serangan terdeteksi pada request ini.') : null;
    }
    return null;
  } catch (e) {
    return null; // fail-open: jangan pernah merusak request publik
  }
}

// ---- L6: credential stuffing (dipanggil dari handler login) ----
// Setiap login gagal dicatat (level 6, detail 'acct:<username>'). Bila
// dalam jendela ada >= stuffingIpLimit IP BERBEDA gagal ke akun yang sama,
// akun dikunci sementara (blokir type 'account'). Login benar membuka
// kunci lewat threatUnlockAccount. Tidak pernah melempar.
export async function threatNoteLoginFail(env, ip, account) {
  try {
    const acct = String(account || '').trim().toLowerCase();
    if (!acct) return;
    const key = 'acct:' + acct;
    await logThreat(env, { ip, level: '6', rule: 'l6-stuffing', action: 'log', path: '/akun/login', detail: key });
    const cfg = await getThreatConfig(env);
    if (cfg.degraded) return;
    const windowStart = Date.now() - cfg.stuffingWindowMs;
    const rows = await env.DB.prepare(SQL_IPS_LOG_LEVEL_DETAIL).bind('6', key, windowStart).all();
    const ips = new Set((rows.results || []).map(r => r.ip).filter(x => x));
    if (ips.size >= cfg.stuffingIpLimit) {
      await addThreatBlock(env, { type: 'account', value: acct, reason: 'auto: credential stuffing (L6) — ' + ips.size + ' IP berbeda', source: 'auto', createdBy: 'perisai-auto', expiresAt: Date.now() + cfg.accountLockMs });
      await logThreat(env, { ip, level: '6', rule: 'l6-account-lock', action: 'auto-ban', path: '/akun/login', detail: key });
    }
  } catch (e) { /* abaikan */ }
}

export async function threatIsAccountLocked(env, account) {
  try {
    const acct = String(account || '').trim().toLowerCase();
    if (!acct) return false;
    const blocks = await getActiveBlocks(env);
    return blocks.some(b => b.type === 'account' && String(b.value).toLowerCase() === acct);
  } catch (e) {
    return false; // fail-open
  }
}

export async function threatUnlockAccount(env, account) {
  try {
    const acct = String(account || '').trim().toLowerCase();
    if (!acct) return;
    await env.DB.prepare(SQL_DELETE_BLOCK_TV).bind('account', acct).run();
    invalidateThreatCache();
  } catch (e) { /* abaikan */ }
}

// ---- API admin JSON: /api/admin/threat/* ----

function threatJson(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
}

export async function handleThreatAdmin(request, env, url, admin) {
  const path = url.pathname;
  if (!path.startsWith('/api/admin/threat')) return null;
  if (!admin) return threatJson({ ok: false, error: 'not found' }, 404);
  if (!safeEqualHex(String(request.headers.get('x-csrf') || ''), await csrfToken(env))) return threatJson({ ok: false, error: 'csrf tidak valid' }, 403);
  if (!(await checkRateLimit(env, 'threat-admin:' + clientIp(request), THREAT_ADMIN_LIMIT, THREAT_ADMIN_WINDOW_MS))) return threatJson({ ok: false, error: 'terlalu banyak permintaan' }, 429);
  const method = request.method;
  async function readJson() {
    const raw = await readCappedBody(request, 100 * 1024);
    if (raw === null) return { err: 'body terlalu besar (maks 100 KB)' };
    if (!raw || raw.length === 0) return { body: {} };
    try { return { body: JSON.parse(new TextDecoder().decode(raw)) }; } catch (e) { return { err: 'body JSON tidak valid' }; }
  }
  // GET /api/admin/threat/status — mode + hitungan blokir + log 24 jam.
  if (path === '/api/admin/threat/status' && method === 'GET') {
    const st = await getThreatStatus(env);
    return threatJson({ ok: true, ...st });
  }
  // GET /api/admin/threat/blocks — semua blokir (aktif + kedaluwarsa).
  if (path === '/api/admin/threat/blocks' && method === 'GET') {
    const blocks = await getThreatBlocks(env);
    return threatJson({ ok: true, blocks });
  }
  // POST /api/admin/threat/blocks — tambah blokir (step-up wajib).
  if (path === '/api/admin/threat/blocks' && method === 'POST') {
    const step = await requireStepUp(request, env);
    if (step) return step;
    const { body, err } = await readJson();
    if (err) return threatJson({ ok: false, error: err }, 400);
    const expiresHours = (body.expires_hours === undefined || body.expires_hours === null || body.expires_hours === '') ? null : Number(body.expires_hours);
    if (expiresHours !== null && (!Number.isFinite(expiresHours) || expiresHours < 1 || expiresHours > 8760)) return threatJson({ ok: false, error: 'expires_hours harus 1–8760 atau kosong (permanen)' }, 400);
    const res = await addThreatBlock(env, { type: body.type, value: body.value, reason: body.reason || '', source: 'manual', createdBy: 'admin', expiresAt: expiresHours == null ? null : Date.now() + expiresHours * 3600000 });
    if (!res.ok) return threatJson({ ok: false, error: res.error }, 400);
    return threatJson({ ok: true }, 201);
  }
  // POST /api/admin/threat/blocks/delete — hapus blokir (step-up wajib).
  if (path === '/api/admin/threat/blocks/delete' && method === 'POST') {
    const step = await requireStepUp(request, env);
    if (step) return step;
    const { body, err } = await readJson();
    if (err) return threatJson({ ok: false, error: err }, 400);
    const res = await deleteThreatBlock(env, body.id);
    if (!res.ok) return threatJson({ ok: false, error: res.error }, 400);
    return threatJson({ ok: true });
  }
  // GET /api/admin/threat/logs — log ancaman terbaru.
  if (path === '/api/admin/threat/logs' && method === 'GET') {
    const limit = Math.min(Math.max(parseInt(url.searchParams.get('limit') || '50', 10) || 50, 1), 500);
    const logs = await getThreatLogs(env, limit);
    return threatJson({ ok: true, logs });
  }
  // POST /api/admin/threat/mode — ganti mode pantau/enforce (step-up wajib).
  if (path === '/api/admin/threat/mode' && method === 'POST') {
    const step = await requireStepUp(request, env);
    if (step) return step;
    const { body, err } = await readJson();
    if (err) return threatJson({ ok: false, error: err }, 400);
    const res = await setThreatMode(env, String(body.mode || ''));
    if (!res.ok) return threatJson({ ok: false, error: res.error }, 400);
    return threatJson({ ok: true, mode: res.mode });
  }
  // POST /api/admin/threat/config — ubah satu ambang (step-up wajib).
  if (path === '/api/admin/threat/config' && method === 'POST') {
    const step = await requireStepUp(request, env);
    if (step) return step;
    const { body, err } = await readJson();
    if (err) return threatJson({ ok: false, error: err }, 400);
    const res = await setThreatConfig(env, String(body.key || ''), body.value);
    if (!res.ok) return threatJson({ ok: false, error: res.error }, 400);
    return threatJson({ ok: true, key: res.key, value: res.value });
  }
  // POST /api/admin/threat/prune — hapus log lama (step-up wajib).
  if (path === '/api/admin/threat/prune' && method === 'POST') {
    const step = await requireStepUp(request, env);
    if (step) return step;
    const deleted = await pruneThreatLog(env);
    return threatJson({ ok: true, deleted });
  }
  return threatJson({ ok: false, error: 'not found' }, 404);
}

// ---- Panel admin /kendali/perisai ----

function wibShort(ms) {
  const n = Number(ms || 0);
  if (!n) return '—';
  return new Date(n + 7 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 16);
}

export async function renderPerisaiPanel(env, csrf, nav, notice) {
  let st;
  try {
    st = await getThreatStatus(env);
  } catch (e) {
    st = { mode: 'pantau', degraded: true, blocks: { ip: 0, domain: 0, hash: 0, account: 0 }, totalBlocks: 0, logs24h: 0, config: { ...THREAT_CONFIG_DEFAULTS } };
  }
  const cfg = st.config || { ...THREAT_CONFIG_DEFAULTS };
  let blocks = [];
  let logs = [];
  try { blocks = await getThreatBlocks(env); } catch (e) { blocks = []; }
  try { logs = await getThreatLogs(env, 100); } catch (e) { logs = []; }
  try { await pruneThreatLog(env); } catch (e) { /* abaikan */ }
  const now = Date.now();
  const activeBlocks = blocks.filter(b => b.expires_at == null || Number(b.expires_at) > now);
  const expiredBlocks = blocks.filter(b => b.expires_at != null && Number(b.expires_at) <= now);
  const levelCounts = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0 };
  for (const l of logs) if (levelCounts[l.level] !== undefined) levelCounts[l.level]++;
  const levelDesc = {
    1: 'Hash — hash konten terdaftar diblokir',
    2: 'IP — alamat IP dalam daftar blokir',
    3: 'Domain — Referer/Origin dari domain blokir',
    4: 'Artefak — pola SQLi/XSS/traversal/probe/UA scanner',
    5: 'Tools — rentetan probe scanner -> auto-ban IP',
    6: 'TTP — enumerasi & credential stuffing -> kunci IP/akun',
  };
  const levelCards = [1, 2, 3, 4, 5, 6].map(lv =>
    `<div class="card" style="display:inline-block;min-width:180px;margin:0 8px 8px 0"><b>Level ${lv}</b><p style="margin:4px 0">${esc(levelDesc[lv])}</p><p style="margin:0">Log terbaru: <b>${levelCounts[lv]}</b></p></div>`
  ).join('');
  const blockRows = blocks.map(b => {
    const expired = b.expires_at != null && Number(b.expires_at) <= now;
    return `<tr><td data-label="ID">${b.id}</td><td data-label="Tipe">${esc(b.type)}</td><td data-label="Nilai" style="word-break:break-all">${esc(b.value)}</td><td data-label="Alasan">${esc(b.reason || '—')}</td><td data-label="Sumber">${esc(b.source || 'manual')}</td><td data-label="Berakhir">${b.expires_at == null ? 'permanen' : esc(wibShort(b.expires_at)) + (expired ? ' (kedaluwarsa)' : '')}</td><td data-label="Aksi"><form method="post" action="/kendali/perisai/block-delete" style="display:inline"><input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="id" value="${b.id}"><button type="submit">Hapus</button></form></td></tr>`;
  }).join('') || '<tr><td colspan="7">Belum ada blokir.</td></tr>';
  const logRows = logs.map(l =>
    `<tr><td>${esc(wibShort(l.ts))}</td><td>${esc(l.ip || '—')}</td><td>L${esc(l.level)}</td><td>${esc(l.rule)}</td><td>${esc(l.action)}</td><td style="word-break:break-all">${esc(l.path || '—')}</td><td>${esc(l.detail || '')}</td></tr>`
  ).join('') || '<tr><td colspan="7">Belum ada log ancaman.</td></tr>';
  const degradedHtml = st.degraded
    ? '<div class="card" style="border-color:#dc2626"><p><b>Perisai degradasi:</b> D1 tidak bisa dibaca — modul fail-open (request tetap jalan, tidak ada pemblokiran) sampai database kembali.</p></div>'
    : '';
  const modeBadge = st.mode === 'enforce'
    ? '<b style="color:#dc2626">ENFORCE — memblokir + auto-ban aktif</b>'
    : '<b style="color:#16a34a">PANTAU — hanya mencatat, tidak memblokir</b>';
  return `<h2>Perisai — Pyramid of Pain</h2>${nav}${notice}${degradedHtml}<div class="card"><h3>Status</h3><p>Mode: ${modeBadge}</p><p>Blokir aktif: <b>${activeBlocks.length}</b> (IP ${st.blocks.ip} · domain ${st.blocks.domain} · hash ${st.blocks.hash} · akun ${st.blocks.account}) · kedaluwarsa: ${expiredBlocks.length} · log 24 jam: <b>${st.logs24h}</b></p><p style="font-size:13px;opacity:.7">Mode PANTAU = semua level hanya mencatat ke log, tidak ada request yang ditolak. Mode ENFORCE = blokir + auto-ban jalan. Semua mutasi di halaman ini (tambah/hapus blokir, ganti mode/config) meminta verifikasi ulang — sesi login saja tidak cukup.</p></div><div class="card"><h3>Mode</h3><form method="post" action="/kendali/perisai/mode"><input type="hidden" name="csrf" value="${csrf}"><label>Mode Perisai<select name="mode"><option value="pantau" ${st.mode !== 'enforce' ? 'selected' : ''}>PANTAU — hanya mencatat</option><option value="enforce" ${st.mode === 'enforce' ? 'selected' : ''}>ENFORCE — blokir + auto-ban</option></select></label><p><button type="submit">Simpan Mode</button></p></form></div><div class="card"><h3>Ambang &amp; durasi</h3><form method="post" action="/kendali/perisai/config"><input type="hidden" name="csrf" value="${csrf}"><label>Skor artefak minimal untuk blokir (L4)<input name="threat_l4_score_block" type="number" min="1" max="200" value="${cfg.l4ScoreBlock}" required></label><label>Jendela hitung probe (menit, L5/L6)<input name="threat_scan_window_ms" type="number" min="1" max="1440" value="${Math.round(cfg.scanWindowMs / 60000)}" required></label><label>Jumlah probe dalam jendela -&gt; auto-ban (L5)<input name="threat_scan_probe_limit" type="number" min="2" max="100" value="${cfg.scanProbeLimit}" required></label><label>Jumlah path probe BERBEDA dalam jendela -&gt; auto-ban (L6)<input name="threat_enum_paths_limit" type="number" min="2" max="50" value="${cfg.enumPathsLimit}" required></label><label>Durasi auto-ban IP (jam)<input name="threat_auto_ban_ms" type="number" min="1" max="168" value="${Math.round(cfg.autoBanMs / 3600000)}" required></label><label>IP berbeda gagal login ke 1 akun -&gt; kunci akun (L6)<input name="threat_stuffing_ip_limit" type="number" min="2" max="50" value="${cfg.stuffingIpLimit}" required></label><label>Jendela hitung stuffing (menit, L6)<input name="threat_stuffing_window_ms" type="number" min="1" max="1440" value="${Math.round(cfg.stuffingWindowMs / 60000)}" required></label><label>Durasi kunci akun (menit, L6)<input name="threat_account_lock_ms" type="number" min="1" max="10080" value="${Math.round(cfg.accountLockMs / 60000)}" required></label><p><button type="submit">Simpan Ambang</button></p></form></div><div class="card"><h3>Level pertahanan</h3>${levelCards}</div><div class="card"><h3>Tambah blokir</h3><form method="post" action="/kendali/perisai/block-add"><input type="hidden" name="csrf" value="${csrf}"><label>Tipe<select name="type"><option value="ip">IP</option><option value="domain">Domain</option><option value="hash">Hash SHA-256</option><option value="account">Akun (username)</option></select></label><label>Nilai<input name="value" required maxlength="200" placeholder="mis. 203.0.113.9 / jahat.example / 64 hex / nama-akun" autocomplete="off"></label><label>Alasan<input name="reason" maxlength="200" placeholder="mis. percobaan login berulang"></label><label>Masa berlaku (jam, kosong = permanen)<input name="expires_hours" type="number" min="1" max="8760" placeholder="kosong = permanen"></label><p><button type="submit">Tambah Blokir</button></p></form></div><div class="card"><h3>Daftar blokir (${blocks.length})</h3><table><thead><tr><th>ID</th><th>Tipe</th><th>Nilai</th><th>Alasan</th><th>Sumber</th><th>Berakhir</th><th>Aksi</th></tr></thead><tbody>${blockRows}</tbody></table></div><div class="card"><h3>Log ancaman terbaru (${logs.length})</h3><p style="font-size:13px;opacity:.7">Hanya metadata (waktu, IP, level, aturan, aksi, path) — tidak pernah isi body, password, atau token. Log lebih dari 30 hari dihapus otomatis saat panel dibuka.</p><table><thead><tr><th>Waktu (WIB)</th><th>IP</th><th>Level</th><th>Aturan</th><th>Aksi</th><th>Path</th><th>Detail</th></tr></thead><tbody>${logRows}</tbody></table></div>`;
}
