// vault.js — Vault konfigurasi sensitif terenkripsi (AES-256-GCM) + log
// perubahan konfigurasi admin + step-up untuk form POST konfigurasi.
//
// Perlindungan "berkas otak" server-side (TUGAS 2026-12-04): kode boleh
// publik (repo hozin-cms TETAP PUBLIK), tapi isi berharganya terkunci.
// Yang dikunci di sini: kunci API ImgBB (sebelumnya plaintext di D1
// cms_settings) + catatan perubahan konfigurasi admin.
//
// - Kunci induk dari Worker Secret VAULT_MASTER_KEY (base64 32 byte; bila
//   isinya bukan base64 32 byte yang valid, kunci diturunkan dari SHA-256
//   string secret itu; bila secret TIDAK diset sama sekali, vaultAvailable
//   = false dan semua operasi vault GAGAL TERTUTUP — tidak ada fallback
//   ke plaintext diam-diam).
// - Blob terenkripsi disimpan di cms_settings key 'vault_enc_v1' sebagai
//   base64(iv 12 byte + ciphertext + tag 16 byte) dari satu objek JSON
//   {nama_kunci: nilai}. Blob ini BOLEH ikut backup D1: isinya sandi,
//   kunci pembukanya tetap di Worker Secret, bukan di backup.
// - Log perubahan konfigurasi (admin_config_log) HANYA metadata (waktu,
//   aksi, nama kunci, detail non-rahasia) — TIDAK PERNAH nilai secret.
// - Step-up form: perubahan konfigurasi wajib verifikasi ulang — token
//   step-up 10 menit (reuse verifyStepUpToken dari sde-otak.js) ATAU
//   kata sandi admin sekali jalan (one-shot, field step_up_password).
//   Tanpa keduanya, aksi DITOLAK dan halaman challenge ditampilkan
//   (field asli dipertahankan sebagai hidden input).
import { esc, html, safeEqualHex, clientIp } from './util.js';
import { verifyStepUpToken } from './sde-otak.js';
import { checkRateLimit } from './security.js';
import { renderPage, getSetting } from './store.js';

export const VAULT_BLOB_KEY = 'vault_enc_v1';
export const VAULT_IMGBB_KEY = 'imgbb_api_keys';
const STEP_UP_FORM_LIMIT = 5; // percobaan kata sandi step-up gagal per IP per 15 menit.
const STEP_UP_FORM_WINDOW_MS = 15 * 60 * 1000;

export function vaultAvailable(env) {
  return !!env.VAULT_MASTER_KEY;
}

function b64encode(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

function b64decode(str) {
  const bin = atob(String(str || ''));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// Turunkan kunci AES-256-GCM dari VAULT_MASTER_KEY. Bila secret berupa
// base64 32 byte, dipakai langsung; bila tidak, SHA-256 dari string-nya.
// null bila secret tidak diset.
async function getVaultKey(env) {
  const raw = String(env.VAULT_MASTER_KEY || '');
  if (!raw) return null;
  let keyBytes = null;
  try {
    const decoded = b64decode(raw);
    if (decoded.length === 32) keyBytes = decoded;
  } catch (e) { /* bukan base64 valid -> turunkan dari SHA-256 di bawah */ }
  if (!keyBytes) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(raw));
    keyBytes = new Uint8Array(digest);
  }
  return crypto.subtle.importKey('raw', keyBytes, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

export async function vaultEncrypt(env, plaintext) {
  const key = await getVaultKey(env);
  if (!key) throw new Error('vault belum dikonfigurasi');
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(plaintext));
  const out = new Uint8Array(12 + ct.byteLength);
  out.set(iv, 0);
  out.set(new Uint8Array(ct), 12);
  return b64encode(out);
}

export async function vaultDecrypt(env, blob) {
  const key = await getVaultKey(env);
  if (!key) throw new Error('vault belum dikonfigurasi');
  let bytes;
  try { bytes = b64decode(blob); } catch (e) { throw new Error('vault tidak bisa dibuka'); }
  if (bytes.length < 12 + 16) throw new Error('vault tidak bisa dibuka');
  const iv = bytes.slice(0, 12);
  const ct = bytes.slice(12);
  let pt;
  try { pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct); } catch (e) { throw new Error('vault tidak bisa dibuka'); }
  return new TextDecoder().decode(pt);
}

// Baca objek vault (null bila belum ada blob). Gagal tertutup bila blob
// ada tapi tidak bisa dibuka (secret belum diset / salah).
export async function readVaultObject(env) {
  const blob = await getSetting(env, VAULT_BLOB_KEY, '');
  if (!blob) return null;
  const text = await vaultDecrypt(env, blob);
  let obj = null;
  try { obj = JSON.parse(text); } catch (e) { throw new Error('vault tidak bisa dibuka'); }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('vault tidak bisa dibuka');
  return obj;
}

async function writeVaultObject(env, obj) {
  const blob = await vaultEncrypt(env, JSON.stringify(obj));
  await env.DB.prepare(`INSERT OR REPLACE INTO cms_settings (key, value) VALUES ('vault_enc_v1', ?)`).bind(blob).run();
}

export async function getVaultValue(env, key) {
  const obj = await readVaultObject(env);
  return obj ? obj[key] : undefined;
}

export async function setVaultValue(env, key, value) {
  if (!vaultAvailable(env)) throw new Error('vault belum dikonfigurasi');
  const obj = (await readVaultObject(env)) || {};
  obj[key] = value;
  await writeVaultObject(env, obj);
}

export async function deleteVaultValue(env, key) {
  if (!vaultAvailable(env)) throw new Error('vault belum dikonfigurasi');
  const obj = await readVaultObject(env);
  if (!obj || !(key in obj)) return;
  delete obj[key];
  await writeVaultObject(env, obj);
}

// Samarkan nilai sensitif untuk tampilan: 4 awal + 4 akhir saja.
export function vaultMask(value) {
  const t = String(value || '');
  if (t.length <= 8) return t.slice(0, 2) + '****';
  return t.slice(0, 4) + '****' + t.slice(-4);
}

// ---- Kunci ImgBB: plaintext lama vs vault ----

// Baca kunci ImgBB dari plaintext cms_settings (pra-migrasi): array JSON
// 'imgbb_api_keys', atau kunci tunggal lawas 'imgbb_api_key'.
export async function getPlainImgbbKeys(env) {
  const raw = await getSetting(env, 'imgbb_api_keys', '');
  if (raw) {
    try {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) return arr.filter(e => e && typeof e.k === 'string' && e.k);
    } catch (e) { /* bukan JSON -> lanjut ke kunci lawas */ }
  }
  const old = await getSetting(env, 'imgbb_api_key', '');
  return old ? [{ k: old, ok: '', fail: '', fail_reason: '' }] : [];
}

export async function deletePlainImgbbKeys(env) {
  await env.DB.prepare(`DELETE FROM cms_settings WHERE key = ?`).bind('imgbb_api_keys').run();
  await env.DB.prepare(`DELETE FROM cms_settings WHERE key = ?`).bind('imgbb_api_key').run();
}

// Baca kunci ImgBB dari vault: null bila belum ada blob vault (belum
// migrasi), array (bisa kosong) bila blob ada. Melempar bila blob ada
// tapi tidak bisa dibuka.
export async function getVaultImgbbKeys(env) {
  const obj = await readVaultObject(env);
  if (!obj) return null;
  const arr = obj[VAULT_IMGBB_KEY];
  return Array.isArray(arr) ? arr.filter(e => e && typeof e.k === 'string' && e.k) : [];
}

// Status vault untuk panel Pengaturan: lokasi kunci ImgBB + jumlahnya.
// Tidak pernah melempar — kegagalan dekripsi dilaporkan sebagai error.
export async function getVaultStatus(env) {
  const available = vaultAvailable(env);
  try {
    const obj = await readVaultObject(env);
    if (obj && Array.isArray(obj[VAULT_IMGBB_KEY])) {
      return { available, location: 'vault', count: obj[VAULT_IMGBB_KEY].length, error: null };
    }
  } catch (e) {
    return { available, location: 'error', count: 0, error: String(e && e.message ? e.message : e) };
  }
  const plain = await getPlainImgbbKeys(env);
  if (plain.length) return { available, location: 'plain', count: plain.length, error: null };
  return { available, location: 'none', count: 0, error: null };
}

// Pindahkan kunci ImgBB plaintext ke vault (gabung dengan yang sudah di
// vault, dedup berdasarkan nilai kunci), lalu hapus baris plaintext.
// Mengembalikan jumlah total kunci di vault sesudah migrasi (0 bila tidak
// ada yang perlu dimigrasi). Melempar bila vault tidak tersedia / tidak
// bisa dibuka.
export async function migrateImgbbToVault(env) {
  if (!vaultAvailable(env)) throw new Error('vault belum dikonfigurasi');
  const plain = await getPlainImgbbKeys(env);
  if (!plain.length) return 0;
  const cur = (await getVaultImgbbKeys(env)) || [];
  const merged = [...cur];
  for (const e of plain) if (!merged.some(x => x.k === e.k)) merged.push(e);
  await setVaultValue(env, VAULT_IMGBB_KEY, merged);
  await deletePlainImgbbKeys(env);
  return merged.length;
}

// ---- Log perubahan konfigurasi (metadata saja) ----

export async function logAdminConfig(env, aksi, kunci, detail) {
  // Kegagalan menulis log tidak boleh menggagalkan request.
  try {
    await env.DB.prepare(`INSERT INTO admin_config_log (ts, aksi, kunci, detail) VALUES (?, ?, ?, ?)`).bind(Date.now(), String(aksi || ''), String(kunci || ''), String(detail || '')).run();
  } catch (e) { /* abaikan */ }
}

export async function getAdminConfigLog(env, limit) {
  const n = Math.min(Math.max(parseInt(limit || 50, 10) || 50, 1), 200);
  const rows = await env.DB.prepare(`SELECT ts, aksi, kunci, detail FROM admin_config_log ORDER BY ts DESC LIMIT ?`).bind(n).all();
  return rows.results || [];
}

// ---- Step-up untuk form POST konfigurasi ----

// Hasil: 'ok' | 'missing' (tidak ada bukti step-up) | 'wrong' (kata sandi
// salah) | 'limited' (terlalu banyak percobaan kata sandi dari IP ini).
// Token step-up diverifikasi ulang memakai mekanisme yang sama dengan
// /api/admin/step-up (sde-otak.js); kata sandi sekali jalan (one-shot)
// dibandingkan dengan ADMIN_TOKEN. Hanya percobaan kata sandi yang GAGAL
// yang dihitung menuju batas (percobaan benar + token tidak dihitung,
// supaya simpan berulang yang sah tidak terkunci).
export async function verifyStepUpForm(request, form, env) {
  const token = String(form.get('step_up') || '');
  if (token) {
    const fakeRequest = { headers: { get: (name) => String(name).toLowerCase() === 'x-step-up' ? token : null } };
    if (await verifyStepUpToken(fakeRequest, env)) return 'ok';
    return 'missing';
  }
  const password = String(form.get('step_up_password') || '');
  if (!password) return 'missing';
  if (!env.ADMIN_TOKEN || !safeEqualHex(password, env.ADMIN_TOKEN)) {
    if (!(await checkRateLimit(env, 'stepup-form:' + clientIp(request), STEP_UP_FORM_LIMIT, STEP_UP_FORM_WINDOW_MS))) return 'limited';
    return 'wrong';
  }
  return 'ok';
}

// Halaman verifikasi ulang (403): form yang sama diposting ulang dengan
// SEMUA field asli sebagai hidden input + field kata sandi admin baru.
// Field step_up / step_up_password / csrf tidak dipertahankan dari form
// asli (csrf disisipkan sekali secara eksplisit).
export async function stepUpChallengePage({ env, action, form, csrf, error }) {
  const fields = [...form.entries()]
    .filter(([k, v]) => typeof v === 'string' && k !== 'step_up' && k !== 'step_up_password' && k !== 'csrf')
    .map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join('');
  const errHtml = error === 'wrong'
    ? '<p style="color:#dc2626;font-weight:700">Verifikasi gagal — kata sandi admin salah. Coba lagi.</p>'
    : error === 'limited'
      ? '<p style="color:#dc2626;font-weight:700">Terlalu banyak percobaan verifikasi dari perangkat ini. Coba lagi 15 menit lagi.</p>'
      : '';
  const content = `<h2>Verifikasi ulang</h2><div class="card"><p>Operasi ini mengubah konfigurasi atau kunci. Sesi login saja tidak cukup — masukkan lagi kata sandi admin / token induk untuk melanjutkan. Verifikasi ini berlaku untuk satu aksi ini saja.</p>${errHtml}<form method="post" action="${esc(action)}">${fields}<input type="hidden" name="csrf" value="${esc(csrf)}"><label>Kata sandi admin / token induk<input name="step_up_password" type="password" required autocomplete="off"></label><p><button type="submit">Verifikasi &amp; lanjutkan</button> <a href="/kendali">Batal</a></p></form></div>`;
  return html(await renderPage(env, 'Verifikasi ulang', content), 403);
}
