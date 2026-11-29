// Hub Muse (22 Nov 2026) — tukar perintah antar-Muse lewat Worker + D1.
// Office Online (Alyaa) + Muse lain (Sekar dulu, nanti bisa nambah):
// tiap Muse punya kunci sendiri; yang disimpan di D1 HANYA hash SHA-256
// kuncinya — plaintext kunci hanya tampil SEKALI di panel admin saat
// pendaftaran, tidak pernah disimpan, di-log, atau dikembalikan lagi.
// Tabel di cms-db (env.DB): hub_muses + hub_tasks (dibuat ensureSchema).
// Auth: kunci Muse terdaftar (Authorization: Bearer <key> / x-hub-key)
// ATAU sesi admin + header x-csrf (pola /api/admin/cerpen-*).
// Endpoint: GET /api/hub/status, GET /api/hub/tasks,
// POST /api/hub/tasks, POST /api/hub/tasks/:id/status,
// GET /api/hub/muses, POST /api/hub/muses (dua terakhir admin saja).
import { esc, sha256Hex, randomHex, clientIp } from './util.js';
import { csrfToken } from './auth.js';
import { checkRateLimit } from './security.js';
import { ensureSchema } from './store.js';

export const HUB_STATUSES = ['baru', 'dikerjakan', 'selesai', 'batal'];
export const HUB_MUSE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const HUB_ROOM_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
// Room (27 Nov 2026): pesan obrolan antar-Muse + file teks + tugas dari
// pesan. Batas ikut pola yang sudah ada: body JSON maks 100 KB
// (readJsonBody), body tugas maks 5000 karakter.
const HUB_MSG_BODY_MAX = 5000;
const HUB_FILE_MAX = 90000; // karakter isi file teks (muat di body JSON)
const HUB_FILE_NAME_MAX = 100;
const HUB_MSG_LIST_MAX = 100;
const HUB_ROOM_RETENTION_MS = 90 * 24 * 3600 * 1000;
const HUB_PRUNE_BATCH = 500;
const HUB_FILE_NAME_RE = /^[^/\\][^/\\]{0,99}$/;
const HUB_KEY_PREFIX = 'hb-';
const wib = v => { const n = Number(v || 0); const ms = (n > 0 && n < 1e12) ? n * 1000 : n; return new Date(ms + 7 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 16); };

// Cari Muse dari kunci yang dikirim (hash dicocokkan di D1; kunci mentah
// tidak pernah disimpan). Sukses -> last_seen_at diperbarui (best-effort).
async function authHubMuse(request, env) {
  const auth = request.headers.get('authorization') || '';
  const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  const raw = bearer || String(request.headers.get('x-hub-key') || '').trim();
  if (!raw) return null;
  let row = null;
  try {
    const hash = await sha256Hex(raw);
    row = await env.DB.prepare(`SELECT id, name, room, created_at, last_seen_at FROM hub_muses WHERE key_hash = ?`).bind(hash).first();
  } catch (e) { return null; }
  if (!row) return null;
  try { await env.DB.prepare(`UPDATE hub_muses SET last_seen_at = ? WHERE id = ?`).bind(Date.now(), row.id).run(); } catch (e) {}
  return row;
}

// Room: Muse boleh mengakses room miliknya sendiri, atau room tempat ia
// punya tugas / pernah mengirim pesan. Admin boleh semua room.
async function canAccessRoom(env, muse, isAdm, room) {
  if (isAdm) return true;
  if (!muse) return false;
  if (muse.room === room) return true;
  const t = await env.DB.prepare(`SELECT 1 FROM hub_tasks WHERE to_muse = ? AND room = ? LIMIT 1`).bind(muse.id, room).first();
  if (t) return true;
  const m = await env.DB.prepare(`SELECT 1 FROM hub_messages WHERE from_muse = ? AND room = ? LIMIT 1`).bind(muse.id, room).first();
  return !!m;
}

// Daftar room: registry hub_rooms + room implisit dari muses/tasks/
// messages. Untuk Muse, hanya room yang bisa ia akses.
async function listRooms(env, muse, isAdm) {
  const [reg, museRooms, taskRooms, msgAgg] = await Promise.all([
    env.DB.prepare(`SELECT id, description, created_at FROM hub_rooms ORDER BY id ASC`).all(),
    env.DB.prepare(`SELECT DISTINCT room FROM hub_muses`).all(),
    env.DB.prepare(`SELECT DISTINCT room FROM hub_tasks`).all(),
    env.DB.prepare(`SELECT room, COUNT(*) AS c, MAX(created_at) AS last_at FROM hub_messages GROUP BY room`).all(),
  ]);
  const counts = {};
  for (const r of (msgAgg.results || [])) counts[r.room] = { messages: Number(r.c) || 0, last_at: Number(r.last_at) || 0 };
  const seen = new Map();
  for (const r of (reg.results || [])) seen.set(r.id, { id: r.id, description: r.description || '', messages: 0, last_at: 0 });
  for (const row of [...(museRooms.results || []), ...(taskRooms.results || [])]) {
    if (!seen.has(row.room)) seen.set(row.room, { id: row.room, description: '', messages: 0, last_at: 0 });
  }
  for (const [room, c] of Object.entries(counts)) {
    if (!seen.has(room)) seen.set(room, { id: room, description: '', messages: 0, last_at: 0 });
    seen.get(room).messages = c.messages;
    seen.get(room).last_at = c.last_at;
  }
  let rooms = [...seen.values()].sort((a, b) => a.id.localeCompare(b.id));
  if (!isAdm && muse) {
    const mine = new Set([muse.room]);
    const myTasks = await env.DB.prepare(`SELECT DISTINCT room FROM hub_tasks WHERE to_muse = ?`).bind(muse.id).all();
    const myMsgs = await env.DB.prepare(`SELECT DISTINCT room FROM hub_messages WHERE from_muse = ?`).bind(muse.id).all();
    for (const r of [...(myTasks.results || []), ...(myMsgs.results || [])]) mine.add(r.room);
    rooms = rooms.filter(r => mine.has(r.id));
  }
  return rooms;
}

export async function handleHubApi(request, env, url, admin) {
  const hj = (obj, status) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
  try {
    await ensureSchema(env);
    const path = url.pathname;
    // Auth: kunci Muse ATAU sesi admin. Tanpa keduanya -> 404 (sama seperti path tidak ada).
    const muse = await authHubMuse(request, env);
    const isAdm = !!admin;
    if (!muse && !isAdm) return hj({ ok: false, error: 'not found' }, 404);
    // Sesi admin wajib membawa x-csrf (pola cerpen-admin); kunci Muse
    // tidak butuh CSRF karena bukan sesi cookie.
    if (isAdm && !muse) {
      if (String(request.headers.get('x-csrf') || '') !== await csrfToken(env)) return hj({ ok: false, error: 'csrf tidak valid' }, 403);
    }
    if (!(await checkRateLimit(env, 'hub:' + clientIp(request), 60, 10 * 60 * 1000))) return hj({ ok: false, error: 'terlalu banyak permintaan' }, 429);
    async function readJsonBody() {
      const raw = await request.text();
      if (raw.length > 100 * 1024) return { err: 'body terlalu besar (maks 100 KB)' };
      if (!raw.trim()) return { body: {} };
      try { return { body: JSON.parse(raw) }; } catch (e) { return { err: 'body JSON tidak valid' }; }
    }

    // GET /api/hub/status — health + hitungan (kunci Muse atau admin).
    if (path === '/api/hub/status' && request.method === 'GET') {
      const m = await env.DB.prepare(`SELECT COUNT(*) AS c FROM hub_muses`).first();
      const t = await env.DB.prepare(`SELECT COUNT(*) AS c FROM hub_tasks WHERE status = 'baru'`).first();
      const d = await env.DB.prepare(`SELECT COUNT(*) AS c FROM hub_tasks WHERE status = 'dikerjakan'`).first();
      const rm = await env.DB.prepare(`SELECT COUNT(*) AS c FROM hub_rooms`).first();
      const mm = await env.DB.prepare(`SELECT COUNT(*) AS c FROM hub_messages`).first();
      return hj({ ok: true, muses: Number(m && m.c) || 0, tasks_baru: Number(t && t.c) || 0, tasks_dikerjakan: Number(d && d.c) || 0, rooms: Number(rm && rm.c) || 0, messages: Number(mm && mm.c) || 0, now: Date.now() });
    }

    // GET /api/hub/tasks?to=<id>&status=baru — antrean tugas.
    // Muse hanya boleh melihat tugas untuk dirinya sendiri (to dipaksa ke
    // id-nya); admin boleh memfilter to apa pun / tanpa filter.
    if (path === '/api/hub/tasks' && request.method === 'GET') {
      const qTo = String(url.searchParams.get('to') || '');
      const qStatus = String(url.searchParams.get('status') || '');
      if (muse && qTo && qTo !== muse.id) return hj({ ok: false, error: 'not found' }, 404);
      if (qStatus && !HUB_STATUSES.includes(qStatus)) return hj({ ok: false, error: 'status tidak valid' }, 400);
      const rows = await env.DB.prepare(`SELECT id, room, from_muse, to_muse, title, body, status, done_note, created_at, updated_at FROM hub_tasks ORDER BY created_at DESC LIMIT 200`).all();
      let tasks = rows.results || [];
      const wantTo = muse ? muse.id : qTo;
      if (wantTo) tasks = tasks.filter(t => t.to_muse === wantTo);
      if (qStatus) tasks = tasks.filter(t => t.status === qStatus);
      return hj({ ok: true, tasks: tasks.slice(0, 50) });
    }

    // POST /api/hub/tasks — beri perintah ke Muse lain.
    // from_muse = Muse yang terautentikasi (atau 'admin').
    if (path === '/api/hub/tasks' && request.method === 'POST') {
      const { body, err } = await readJsonBody();
      if (err) return hj({ ok: false, error: err }, 400);
      const toMuse = String(body.to_muse || '').trim();
      const title = String(body.title || '').trim();
      const taskBody = String(body.body || '').slice(0, 5000);
      const room = String(body.room || 'kantor').trim();
      if (!HUB_MUSE_ID_RE.test(toMuse)) return hj({ ok: false, error: 'to_muse tidak valid' }, 400);
      if (!title || title.length > 200) return hj({ ok: false, error: 'title wajib 1-200 karakter' }, 400);
      if (!HUB_ROOM_RE.test(room)) return hj({ ok: false, error: 'room tidak valid' }, 400);
      const target = await env.DB.prepare(`SELECT id FROM hub_muses WHERE id = ?`).bind(toMuse).first();
      if (!target) return hj({ ok: false, error: 'muse tujuan tidak dikenal' }, 400);
      const now = Date.now();
      const id = 'task-' + randomHex(12);
      const from = muse ? muse.id : 'admin';
      await env.DB.prepare(`INSERT INTO hub_tasks (id, room, from_muse, to_muse, title, body, status, done_note, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'baru', '', ?, ?)`).bind(id, room, from, toMuse, title, taskBody, now, now).run();
      return hj({ ok: true, task: { id, room, from_muse: from, to_muse: toMuse, title, body: taskBody, status: 'baru', done_note: '', created_at: now, updated_at: now } }, 201);
    }

    // POST /api/hub/tasks/:id/status — Muse yang ditugasi (atau admin)
    // mengubah status + catatan selesai.
    const mStatus = path.match(/^\/api\/hub\/tasks\/([^/]+)\/status$/);
    if (mStatus && request.method === 'POST') {
      const taskId = decodeURIComponent(mStatus[1]);
      const { body, err } = await readJsonBody();
      if (err) return hj({ ok: false, error: err }, 400);
      const status = String(body.status || '').trim();
      const note = String(body.note || '').slice(0, 1000);
      if (!HUB_STATUSES.includes(status)) return hj({ ok: false, error: 'status tidak valid' }, 400);
      const row = await env.DB.prepare(`SELECT id, room, from_muse, to_muse, title, body, status, done_note, created_at, updated_at FROM hub_tasks WHERE id = ?`).bind(taskId).first();
      if (!row) return hj({ ok: false, error: 'tugas tidak ditemukan' }, 404);
      if (muse && row.to_muse !== muse.id) return hj({ ok: false, error: 'not found' }, 404);
      const now = Date.now();
      await env.DB.prepare(`UPDATE hub_tasks SET status = ?, done_note = ?, updated_at = ? WHERE id = ?`).bind(status, note, now, taskId).run();
      return hj({ ok: true, task: { ...row, status, done_note: note, updated_at: now } });
    }

    // GET /api/hub/muses — daftar Muse (admin saja; tanpa key_hash).
    if (path === '/api/hub/muses' && request.method === 'GET') {
      if (!isAdm) return hj({ ok: false, error: 'not found' }, 404);
      const rows = await env.DB.prepare(`SELECT id, name, room, created_at, last_seen_at FROM hub_muses ORDER BY created_at ASC`).all();
      return hj({ ok: true, muses: rows.results || [] });
    }

    // POST /api/hub/muses — daftarkan Muse baru (admin saja). Kunci acak
    // dibuat di server; yang disimpan HANYA hash SHA-256-nya; plaintext
    // kunci dikembalikan SEKALI di respons ini — panel menampilkannya
    // sekali + tombol salin, lalu tidak pernah bisa dilihat lagi.
    if (path === '/api/hub/muses' && request.method === 'POST') {
      if (!isAdm) return hj({ ok: false, error: 'not found' }, 404);
      const { body, err } = await readJsonBody();
      if (err) return hj({ ok: false, error: err }, 400);
      const id = String(body.id || '').trim().toLowerCase();
      const name = String(body.name || '').trim();
      const room = String(body.room || 'kantor').trim();
      if (!HUB_MUSE_ID_RE.test(id)) return hj({ ok: false, error: 'id tidak valid (huruf kecil/angka/_/-, maks 32)' }, 400);
      if (!name || name.length > 80) return hj({ ok: false, error: 'name wajib 1-80 karakter' }, 400);
      if (!HUB_ROOM_RE.test(room)) return hj({ ok: false, error: 'room tidak valid' }, 400);
      const clash = await env.DB.prepare(`SELECT id FROM hub_muses WHERE id = ?`).bind(id).first();
      if (clash) return hj({ ok: false, error: 'id sudah terdaftar' }, 409);
      const key = HUB_KEY_PREFIX + randomHex(32);
      const keyHash = await sha256Hex(key);
      const now = Date.now();
      await env.DB.prepare(`INSERT INTO hub_muses (id, name, key_hash, room, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, NULL)`).bind(id, name, keyHash, room, now).run();
      return hj({ ok: true, muse: { id, name, room, created_at: now, last_seen_at: null }, key }, 201);
    }

    // ---- Room Muse (27 Nov 2026): obrolan + file teks + tugas dari pesan.
    // Polling singkat via D1 (tanpa WebSocket). Auth sama seperti hub
    // (kunci Muse / admin + x-csrf); tanpa auth -> 404 di atas.
    // GET /api/hub/rooms — daftar room (Muse: hanya room yang bisa diakses).
    if (path === '/api/hub/rooms' && request.method === 'GET') {
      const rooms = await listRooms(env, muse, isAdm);
      return hj({ ok: true, rooms });
    }

    // POST /api/hub/rooms — buat room (admin saja).
    if (path === '/api/hub/rooms' && request.method === 'POST') {
      if (!isAdm) return hj({ ok: false, error: 'not found' }, 404);
      const { body, err } = await readJsonBody();
      if (err) return hj({ ok: false, error: err }, 400);
      const id = String(body.id || '').trim().toLowerCase();
      const description = String(body.description || '').trim().slice(0, 200);
      if (!HUB_ROOM_RE.test(id)) return hj({ ok: false, error: 'id room tidak valid (huruf kecil/angka/_/-, maks 32)' }, 400);
      const clash = await env.DB.prepare(`SELECT id FROM hub_rooms WHERE id = ?`).bind(id).first();
      if (clash) return hj({ ok: false, error: 'room sudah ada' }, 409);
      const now = Date.now();
      await env.DB.prepare(`INSERT INTO hub_rooms (id, description, created_at) VALUES (?, ?, ?)`).bind(id, description, now).run();
      return hj({ ok: true, room: { id, description, created_at: now } }, 201);
    }

    // GET /api/hub/rooms/:room/messages?since=<id>&limit= — pesan room
    // (tanpa isi file; unduh lewat /api/hub/files/:id). since = id pesan
    // terakhir yang sudah dibaca (polling).
    const mMsgList = path.match(/^\/api\/hub\/rooms\/([^/]+)\/messages$/);
    if (mMsgList && request.method === 'GET') {
      const room = decodeURIComponent(mMsgList[1]);
      if (!HUB_ROOM_RE.test(room)) return hj({ ok: false, error: 'room tidak valid' }, 400);
      if (!(await canAccessRoom(env, muse, isAdm, room))) return hj({ ok: false, error: 'not found' }, 404);
      const since = String(url.searchParams.get('since') || '');
      let lim = parseInt(url.searchParams.get('limit') || '50', 10);
      if (Number.isNaN(lim)) lim = 50;
      lim = Math.min(HUB_MSG_LIST_MAX, Math.max(1, lim));
      const cols = `id, room, from_muse, kind, body, file_name, file_size, task_id, created_at`;
      let rows;
      if (since) {
        const prev = await env.DB.prepare(`SELECT created_at FROM hub_messages WHERE id = ?`).bind(since).first();
        if (!prev) return hj({ ok: false, error: 'since tidak valid' }, 400);
        const ts = Number(prev.created_at) || 0;
        rows = await env.DB.prepare(`SELECT ${cols} FROM hub_messages WHERE room = ? AND (created_at > ? OR (created_at = ? AND id > ?)) ORDER BY created_at ASC, id ASC LIMIT ?`).bind(room, ts, ts, since, lim).all();
      } else {
        rows = await env.DB.prepare(`SELECT ${cols} FROM hub_messages WHERE room = ? ORDER BY created_at ASC, id ASC LIMIT ?`).bind(room, lim).all();
      }
      return hj({ ok: true, room, messages: rows.results || [] });
    }

    // POST /api/hub/rooms/:room/messages — kirim pesan (chat / file teks /
    // tautan tugas). Muse hanya boleh kirim ke room yang bisa ia akses.
    const mMsgSend = path.match(/^\/api\/hub\/rooms\/([^/]+)\/messages$/);
    if (mMsgSend && request.method === 'POST') {
      const room = decodeURIComponent(mMsgSend[1]);
      if (!HUB_ROOM_RE.test(room)) return hj({ ok: false, error: 'room tidak valid' }, 400);
      if (!(await canAccessRoom(env, muse, isAdm, room))) return hj({ ok: false, error: 'not found' }, 404);
      const { body, err } = await readJsonBody();
      if (err) return hj({ ok: false, error: err }, 400);
      const text = String(body.body || '').slice(0, HUB_MSG_BODY_MAX);
      const fileName = String(body.file_name || '').trim();
      const fileContent = String(body.file_content || '');
      const taskId = String(body.task_id || '').trim();
      if (!text && !fileName) return hj({ ok: false, error: 'body atau file wajib diisi' }, 400);
      if (fileName) {
        if (fileName.length > HUB_FILE_NAME_MAX || !HUB_FILE_NAME_RE.test(fileName)) return hj({ ok: false, error: 'nama file tidak valid' }, 400);
        if (!fileContent || fileContent.length > HUB_FILE_MAX) return hj({ ok: false, error: 'isi file wajib 1-90000 karakter' }, 400);
      }
      if (taskId) {
        const t = await env.DB.prepare(`SELECT id, room, from_muse, to_muse, title, body, status, done_note, created_at, updated_at FROM hub_tasks WHERE id = ?`).bind(taskId).first();
        if (!t) return hj({ ok: false, error: 'tugas tidak ditemukan' }, 400);
        if (t.room !== room) return hj({ ok: false, error: 'tugas bukan dari room ini' }, 400);
      }
      const kind = fileName ? 'file' : (taskId ? 'task' : 'chat');
      const now = Date.now();
      const id = 'msg-' + randomHex(12);
      const from = muse ? muse.id : 'admin';
      await env.DB.prepare(`INSERT INTO hub_messages (id, room, from_muse, kind, body, file_name, file_size, file_content, task_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(id, room, from, kind, text, fileName, fileContent.length, fileContent, taskId, now).run();
      return hj({ ok: true, message: { id, room, from_muse: from, kind, body: text, file_name: fileName, file_size: fileContent.length, task_id: taskId, created_at: now } }, 201);
    }

    // GET /api/hub/files/:id — unduh isi file teks dari sebuah pesan file.
    const mFile = path.match(/^\/api\/hub\/files\/([^/]+)$/);
    if (mFile && request.method === 'GET') {
      const msgId = decodeURIComponent(mFile[1]);
      const row = await env.DB.prepare(`SELECT id, room, from_muse, kind, body, file_name, file_size, file_content, task_id, created_at FROM hub_messages WHERE id = ?`).bind(msgId).first();
      if (!row || row.kind !== 'file') return hj({ ok: false, error: 'not found' }, 404);
      if (!(await canAccessRoom(env, muse, isAdm, row.room))) return hj({ ok: false, error: 'not found' }, 404);
      return hj({ ok: true, file: { id: row.id, room: row.room, from_muse: row.from_muse, name: row.file_name, size: row.file_size, content: row.file_content, created_at: row.created_at } });
    }

    // POST /api/hub/rooms/:room/messages/:id/task — jadikan pesan sebagai
    // tugas (pakai tabel hub_tasks yang sudah ada) + tautkan ke pesan.
    const mMsgTask = path.match(/^\/api\/hub\/rooms\/([^/]+)\/messages\/([^/]+)\/task$/);
    if (mMsgTask && request.method === 'POST') {
      const room = decodeURIComponent(mMsgTask[1]);
      const msgId = decodeURIComponent(mMsgTask[2]);
      if (!HUB_ROOM_RE.test(room)) return hj({ ok: false, error: 'room tidak valid' }, 400);
      if (!(await canAccessRoom(env, muse, isAdm, room))) return hj({ ok: false, error: 'not found' }, 404);
      const msg = await env.DB.prepare(`SELECT id, room, from_muse, kind, body, file_name, file_size, file_content, task_id, created_at FROM hub_messages WHERE id = ?`).bind(msgId).first();
      if (!msg || msg.room !== room) return hj({ ok: false, error: 'pesan tidak ditemukan' }, 404);
      const { body, err } = await readJsonBody();
      if (err) return hj({ ok: false, error: err }, 400);
      const toMuse = String(body.to_muse || '').trim();
      const title = String(body.title || '').trim().slice(0, 200) || String(msg.body || '').slice(0, 200) || 'Tugas dari room ' + room;
      if (!HUB_MUSE_ID_RE.test(toMuse)) return hj({ ok: false, error: 'to_muse tidak valid' }, 400);
      const target = await env.DB.prepare(`SELECT id FROM hub_muses WHERE id = ?`).bind(toMuse).first();
      if (!target) return hj({ ok: false, error: 'muse tujuan tidak dikenal' }, 400);
      const now = Date.now();
      const taskId = 'task-' + randomHex(12);
      const from = muse ? muse.id : 'admin';
      const taskBody = 'Dari pesan room ' + room + ' oleh ' + msg.from_muse + ': ' + String(msg.body || '').slice(0, 1000);
      await env.DB.prepare(`INSERT INTO hub_tasks (id, room, from_muse, to_muse, title, body, status, done_note, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'baru', '', ?, ?)`).bind(taskId, room, from, toMuse, title, taskBody, now, now).run();
      await env.DB.prepare(`UPDATE hub_messages SET task_id = ? WHERE id = ?`).bind(taskId, msgId).run();
      return hj({ ok: true, task: { id: taskId, room, from_muse: from, to_muse: toMuse, title, body: taskBody, status: 'baru', done_note: '', created_at: now, updated_at: now }, message_id: msgId }, 201);
    }

    return hj({ ok: false, error: 'not found' }, 404);
  } catch (e) {
    return hj({ ok: false, error: 'kesalahan server' }, 500);
  }
}

// ---- Admin: panel /kendali/hub ----
// Sengaja tanpa <table>: daftar memakai .adm-row/.adm-stats seperti panel
// admin lain, supaya tidak meluber di layar HP.
export async function renderHubPanel(env, csrf, nav, notice, url) {
  await ensureSchema(env);
  const fStatus = String(url.searchParams.get('status') || '');
  const statusValid = HUB_STATUSES.includes(fStatus);
  const [musesRes, tasksRes, cBaru, cKerja, cSelesai] = await Promise.all([
    env.DB.prepare(`SELECT id, name, room, created_at, last_seen_at FROM hub_muses ORDER BY created_at ASC`).all(),
    env.DB.prepare(`SELECT id, room, from_muse, to_muse, title, body, status, done_note, created_at, updated_at FROM hub_tasks ORDER BY created_at DESC LIMIT 50`).all(),
    env.DB.prepare(`SELECT COUNT(*) AS c FROM hub_tasks WHERE status = 'baru'`).first(),
    env.DB.prepare(`SELECT COUNT(*) AS c FROM hub_tasks WHERE status = 'dikerjakan'`).first(),
    env.DB.prepare(`SELECT COUNT(*) AS c FROM hub_tasks WHERE status = 'selesai'`).first(),
  ]);
  const muses = musesRes.results || [];
  let tasks = tasksRes.results || [];
  if (statusValid) tasks = tasks.filter(t => t.status === fStatus);
  const statusBadge = s => s === 'baru' ? '<b style="color:#b45309">BARU</b>' : s === 'dikerjakan' ? '<b style="color:#2563eb">DIKERJAKAN</b>' : s === 'selesai' ? '<b style="color:#16a34a">SELESAI</b>' : '<b style="color:#6b7280">BATAL</b>';
  const museRows = muses.map(m => `<div class="adm-row"><div class="adm-row-body"><span class="adm-row-title">${esc(m.id)} · ${esc(m.name)}</span><div class="adm-row-meta">room ${esc(m.room)} · terdaftar ${esc(wib(m.created_at))} WIB · terakhir polling ${m.last_seen_at ? esc(wib(m.last_seen_at)) + ' WIB' : 'belum pernah'}</div></div></div>`).join('') || '<p>Belum ada Muse terdaftar. Daftarkan yang pertama di bawah.</p>';
  const taskRows = tasks.map(t => `<div class="adm-row"><div class="adm-row-body"><span class="adm-row-title">${esc(t.title)}</span><div class="adm-row-meta">${esc(t.from_muse)} → ${esc(t.to_muse)} · room ${esc(t.room)} · ${esc(wib(t.created_at))} WIB</div>${t.body ? `<div class="adm-row-meta" style="word-break:break-word">${esc(String(t.body).slice(0, 300))}</div>` : ''}${t.done_note ? `<div class="adm-row-meta">Catatan: ${esc(String(t.done_note).slice(0, 300))}</div>` : ''}</div>${statusBadge(t.status)}</div>`).join('') || '<p>Belum ada tugas.</p>';
  const statusOpts = [''].concat(HUB_STATUSES).map(s => `<option value="${esc(s)}"${(statusValid ? fStatus : '') === s ? ' selected' : ''}>${s === '' ? 'semua status' : s}</option>`).join('');
  const copyScript = `<script>(function(){async function copyText(t){try{await navigator.clipboard.writeText(t);return true;}catch(e){try{var ta=document.createElement('textarea');ta.value=t;ta.style.position='fixed';ta.style.opacity='0';document.body.appendChild(ta);ta.select();var ok=document.execCommand('copy');document.body.removeChild(ta);return ok;}catch(e2){return false;}}}document.querySelectorAll('[data-hub-copy]').forEach(function(b){b.addEventListener('click',async function(){var ok=await copyText(b.getAttribute('data-hub-copy')||'');b.textContent=ok?'Tersalin':'Gagal menyalin';setTimeout(function(){b.textContent='Salin';},2000);});});})();</script>`;
  const panelScript = `<script>
const HUB_CSRF = "${csrf}";
const hubMsg = document.getElementById('hub-muse-msg');
function hubShowMsg(text, ok) { hubMsg.innerHTML = '<div class="card" style="border-color:' + (ok ? '#22c55e' : '#dc2626') + '"><p><b>' + (ok ? 'Berhasil:' : 'Gagal:') + '</b> ' + text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;') + '</p></div>'; }
async function hubCall(method, url, body) {
  const res = await fetch(url, { method: method, headers: { 'x-csrf': HUB_CSRF, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(function () { return {}; });
  if (!res.ok || !data.ok) throw new Error(data.error || ('HTTP ' + res.status));
  return data;
}
document.getElementById('hub-muse-form').addEventListener('submit', async function (e) {
  e.preventDefault();
  const f = e.target;
  try {
    const data = await hubCall('POST', '/api/hub/muses', { id: f.id.value.trim().toLowerCase(), name: f.name.value.trim(), room: f.room.value.trim() || 'kantor' });
    document.getElementById('hub-key-text').textContent = data.key;
    document.getElementById('hub-key-copy').setAttribute('data-hub-copy', data.key);
    document.getElementById('hub-key-box').hidden = false;
    hubShowMsg('Muse ' + data.muse.id + ' terdaftar. Kunci di bawah hanya tampil sekali — salin sekarang.', true);
  } catch (err) { hubShowMsg(err.message, false); }
});
</script>`;
  return `<h2>Hub Muse</h2>${nav}${notice}`
    + `<div class="card"><h3>Ringkasan</h3><div class="adm-stats"><div class="adm-stat"><span class="adm-stat-num">${muses.length}</span><span class="adm-stat-label">Muse terdaftar</span></div><div class="adm-stat"><span class="adm-stat-num">${Number(cBaru && cBaru.c) || 0}</span><span class="adm-stat-label">tugas baru</span></div><div class="adm-stat"><span class="adm-stat-num">${Number(cKerja && cKerja.c) || 0}</span><span class="adm-stat-label">dikerjakan</span></div><div class="adm-stat"><span class="adm-stat-num">${Number(cSelesai && cSelesai.c) || 0}</span><span class="adm-stat-label">selesai</span></div></div><p style="font-size:13px;opacity:.7">Tiap Muse (Alyaa, Sekar, dst) polling <code>GET /api/hub/tasks?to=&lt;id&gt;&amp;status=baru</code> dengan kuncinya sendiri, lalu mengubah status lewat <code>POST /api/hub/tasks/:id/status</code>. Kunci plaintext tidak pernah disimpan di server — yang tersimpan hanya hash SHA-256-nya.</p></div>`
    + `<div class="card"><h3>Daftarkan Muse baru</h3><div id="hub-muse-msg"></div><form id="hub-muse-form"><label>ID (huruf kecil/angka/_/-, maks 32)<input name="id" required maxlength="32" pattern="[a-z0-9][a-z0-9_-]{0,31}" placeholder="mis. sekar" autocomplete="off"></label><label>Nama<input name="name" required maxlength="80" placeholder="mis. Sekar Larasati"></label><label>Room<input name="room" maxlength="32" placeholder="kantor" value="kantor"></label><p><button type="submit">Daftarkan Muse</button></p></form><div id="hub-key-box" hidden><p><b>Kunci Muse baru — hanya tampil sekali, salin sekarang:</b></p><div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center"><code id="hub-key-text" style="word-break:break-all;font-size:15px"></code><button type="button" id="hub-key-copy" data-hub-copy="">Salin</button></div><p style="font-size:13px;opacity:.7">Setelah halaman dimuat ulang, kunci ini tidak bisa dilihat lagi — yang tersimpan di server hanya hash-nya. Tempel kunci ini di pihak Muse yang bersangkutan.</p></div></div>`
    + `<div class="card"><h3>Daftar Muse</h3>${museRows}</div>`
    + `<div class="card"><h3>Tugas terbaru</h3><form method="get" action="/kendali/hub" style="display:flex;gap:8px;flex-wrap:wrap;align-items:flex-end"><label style="margin:0">Status<select name="status">${statusOpts}</select></label><button type="submit">Filter</button></form>${taskRows}</div>`
    + copyScript + panelScript;
}

// ---- Admin: panel /kendali/room (27 Nov 2026) ----
// Satu halaman kelola room: thread live (polling 15 detik — ikut batas
// rate-limit hub 60/10 menit/IP), kirim pesan + lampir file teks,
// jadikan pesan sebagai tugas, daftar room + Muse + tugas terbaru.
// Prune pesan > 90 hari (maks 500) saat panel dibuka, pola dl.js.
// Pesan dirender server + ditambah JS pakai textContent (bukan innerHTML)
// supaya isi pesan tidak bisa menyuntik HTML.
export async function renderRoomPanel(env, csrf, nav, notice, url) {
  await ensureSchema(env);
  const now = Date.now();
  try {
    await env.DB.prepare(`DELETE FROM hub_messages WHERE id IN (SELECT id FROM hub_messages WHERE created_at < ? ORDER BY created_at ASC, id ASC LIMIT ?)`).bind(now - HUB_ROOM_RETENTION_MS, HUB_PRUNE_BATCH).run();
  } catch (e) {}
  const rooms = await listRooms(env, null, true);
  const qRoom = String(url.searchParams.get('room') || '');
  const selRoom = HUB_ROOM_RE.test(qRoom) ? qRoom : (rooms[0] ? rooms[0].id : 'kantor');
  const [musesRes, tasksRes, cBaru, cMsg] = await Promise.all([
    env.DB.prepare(`SELECT id, name, room, created_at, last_seen_at FROM hub_muses ORDER BY created_at ASC`).all(),
    env.DB.prepare(`SELECT id, room, from_muse, to_muse, title, body, status, done_note, created_at, updated_at FROM hub_tasks ORDER BY created_at DESC LIMIT 20`).all(),
    env.DB.prepare(`SELECT COUNT(*) AS c FROM hub_tasks WHERE status = 'baru'`).first(),
    env.DB.prepare(`SELECT COUNT(*) AS c FROM hub_messages`).first(),
  ]);
  const muses = musesRes.results || [];
  const tasks = tasksRes.results || [];
  const msgsRes = await env.DB.prepare(`SELECT id, room, from_muse, kind, body, file_name, file_size, task_id, created_at FROM hub_messages WHERE room = ? ORDER BY created_at DESC, id DESC LIMIT 50`).all();
  const msgs = [...(msgsRes.results || [])].reverse();
  const statusBadge = s => s === 'baru' ? '<b style="color:#b45309">BARU</b>' : s === 'dikerjakan' ? '<b style="color:#2563eb">DIKERJAKAN</b>' : s === 'selesai' ? '<b style="color:#16a34a">SELESAI</b>' : '<b style="color:#6b7280">BATAL</b>';
  const kindBadge = k => k === 'file' ? '<b style="color:#7c3aed">FILE</b>' : k === 'task' ? '<b style="color:#2563eb">TUGAS</b>' : '<b style="color:#6b7280">CHAT</b>';
  const fmtSize = n => n >= 1024 ? (n / 1024).toFixed(1) + ' KB' : n + ' B';
  const msgRow = m => `<div class="adm-row" data-msg-id="${esc(m.id)}"><div class="adm-row-body"><span class="adm-row-title">${esc(m.from_muse)} · ${esc(wib(m.created_at))} WIB</span>${m.body ? `<div class="adm-row-meta" style="word-break:break-word">${esc(m.body)}</div>` : ''}${m.kind === 'file' ? `<div class="adm-row-meta">📎 ${esc(m.file_name)} (${esc(fmtSize(Number(m.file_size) || 0))}) <button type="button" data-action="dl" data-file-id="${esc(m.id)}">Unduh</button></div>` : ''}${m.task_id ? `<div class="adm-row-meta">→ tugas <code>${esc(m.task_id)}</code></div>` : ''}<div class="adm-row-meta"><button type="button" data-action="task" data-msg-id="${esc(m.id)}" data-msg-body="${esc(String(m.body || '').slice(0, 120))}">Jadikan tugas</button></div></div>${kindBadge(m.kind)}</div>`;
  const msgRows = msgs.map(msgRow).join('') || '<p>Belum ada pesan di room ini.</p>';
  const roomOpts = rooms.map(r => `<option value="${esc(r.id)}"${r.id === selRoom ? ' selected' : ''}>${esc(r.id)} (${Number(r.messages) || 0} pesan)</option>`).join('');
  const roomRows = rooms.map(r => `<div class="adm-row"><div class="adm-row-body"><span class="adm-row-title">${esc(r.id)}</span><div class="adm-row-meta">${r.description ? esc(r.description) + ' · ' : ''}${Number(r.messages) || 0} pesan${r.last_at ? ' · terakhir ' + esc(wib(r.last_at)) + ' WIB' : ''}</div></div><a href="/kendali/room?room=${esc(r.id)}">Buka</a></div>`).join('') || '<p>Belum ada room. Buat yang pertama di bawah.</p>';
  const museRows = muses.map(m => `<div class="adm-row"><div class="adm-row-body"><span class="adm-row-title">${esc(m.id)} · ${esc(m.name)}</span><div class="adm-row-meta">room ${esc(m.room)} · terdaftar ${esc(wib(m.created_at))} WIB · terakhir polling ${m.last_seen_at ? esc(wib(m.last_seen_at)) + ' WIB' : 'belum pernah'}</div></div></div>`).join('') || '<p>Belum ada Muse terdaftar. Daftarkan di <a href="/kendali/hub">Hub Muse</a>.</p>';
  const taskRows = tasks.map(t => `<div class="adm-row"><div class="adm-row-body"><span class="adm-row-title">${esc(t.title)}</span><div class="adm-row-meta">${esc(t.from_muse)} → ${esc(t.to_muse)} · room ${esc(t.room)} · ${esc(wib(t.created_at))} WIB</div></div>${statusBadge(t.status)}</div>`).join('') || '<p>Belum ada tugas.</p>';
  const museIdsJson = JSON.stringify(muses.map(m => m.id));
  const lastId = msgs.length ? msgs[msgs.length - 1].id : '';
  const roomScript = `<script>
const ROOM_CSRF = "${csrf}";
const ROOM_ID = "${esc(selRoom)}";
const ROOM_MUSES = ${museIdsJson};
let roomLastId = "${esc(lastId)}";
const roomThread = document.getElementById('room-thread');
const roomStatus = document.getElementById('room-status');
const roomMsg = document.getElementById('room-msg');
function roomShowMsg(text, ok) { roomMsg.innerHTML = '<div class="card" style="border-color:' + (ok ? '#22c55e' : '#dc2626') + '"><p><b>' + (ok ? 'Berhasil:' : 'Gagal:') + '</b> ' + text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;') + '</p></div>'; }
function roomFmtSize(n) { return n >= 1024 ? (n / 1024).toFixed(1) + ' KB' : n + ' B'; }
function roomWib(ms) { const d = new Date(Number(ms) + 7 * 3600 * 1000); return d.toISOString().replace('T', ' ').slice(0, 16); }
function roomRow(m) {
  const row = document.createElement('div');
  row.className = 'adm-row';
  row.setAttribute('data-msg-id', m.id);
  const body = document.createElement('div');
  body.className = 'adm-row-body';
  const title = document.createElement('span');
  title.className = 'adm-row-title';
  title.textContent = m.from_muse + ' · ' + roomWib(m.created_at) + ' WIB';
  body.appendChild(title);
  if (m.body) { const b = document.createElement('div'); b.className = 'adm-row-meta'; b.style.wordBreak = 'break-word'; b.textContent = m.body; body.appendChild(b); }
  if (m.kind === 'file') { const f = document.createElement('div'); f.className = 'adm-row-meta'; f.textContent = '📎 ' + m.file_name + ' (' + roomFmtSize(m.file_size || 0) + ') '; const dl = document.createElement('button'); dl.type = 'button'; dl.setAttribute('data-action', 'dl'); dl.setAttribute('data-file-id', m.id); dl.textContent = 'Unduh'; f.appendChild(dl); body.appendChild(f); }
  if (m.task_id) { const tk = document.createElement('div'); tk.className = 'adm-row-meta'; tk.textContent = '→ tugas ' + m.task_id; body.appendChild(tk); }
  const act = document.createElement('div');
  act.className = 'adm-row-meta';
  const tb = document.createElement('button');
  tb.type = 'button'; tb.setAttribute('data-action', 'task'); tb.setAttribute('data-msg-id', m.id); tb.setAttribute('data-msg-body', (m.body || '').slice(0, 120)); tb.textContent = 'Jadikan tugas';
  act.appendChild(tb); body.appendChild(act);
  row.appendChild(body);
  const badge = document.createElement('b');
  badge.style.color = m.kind === 'file' ? '#7c3aed' : m.kind === 'task' ? '#2563eb' : '#6b7280';
  badge.textContent = m.kind === 'file' ? 'FILE' : m.kind === 'task' ? 'TUGAS' : 'CHAT';
  row.appendChild(badge);
  return row;
}
async function roomPoll() {
  try {
    const res = await fetch('/api/hub/rooms/' + encodeURIComponent(ROOM_ID) + '/messages?since=' + encodeURIComponent(roomLastId) + '&limit=50', { headers: { 'x-csrf': ROOM_CSRF } });
    const data = await res.json().catch(function () { return {}; });
    if (!res.ok || !data.ok) throw new Error(data.error || ('HTTP ' + res.status));
    (data.messages || []).forEach(function (m) { const empty = roomThread.querySelector('p'); if (empty) empty.remove(); roomThread.appendChild(roomRow(m)); roomLastId = m.id; });
    roomStatus.textContent = 'Terakhir diperbarui ' + roomWib(Date.now()) + ' WIB';
  } catch (err) { roomStatus.textContent = 'Polling gagal: ' + err.message; }
}
setInterval(roomPoll, 15000);
document.getElementById('room-create-form').addEventListener('submit', async function (e) {
  e.preventDefault();
  const f = e.target;
  try {
    const res = await fetch('/api/hub/rooms', { method: 'POST', headers: { 'x-csrf': ROOM_CSRF, 'content-type': 'application/json' }, body: JSON.stringify({ id: f.id.value.trim().toLowerCase(), description: f.description.value.trim() }) });
    const data = await res.json().catch(function () { return {}; });
    if (!res.ok || !data.ok) throw new Error(data.error || ('HTTP ' + res.status));
    window.location.href = '/kendali/room?room=' + encodeURIComponent(data.room.id);
  } catch (err) { roomShowMsg(err.message, false); }
});
document.getElementById('room-send-form').addEventListener('submit', async function (e) {
  e.preventDefault();
  const f = e.target;
  const fileInput = document.getElementById('room-send-file');
  const file = fileInput.files && fileInput.files[0];
  const bodyText = f.body.value.trim();
  if (!bodyText && !file) { roomShowMsg('Tulis pesan atau lampirkan file.', false); return; }
  if (file && file.size > 90000) { roomShowMsg('File terlalu besar (maks 90 KB, file teks saja).', false); return; }
  try {
    let m;
    if (file) {
      const text = await file.text();
      const res = await fetch('/api/hub/rooms/' + encodeURIComponent(ROOM_ID) + '/messages', { method: 'POST', headers: { 'x-csrf': ROOM_CSRF, 'content-type': 'application/json' }, body: JSON.stringify({ body: bodyText, file_name: file.name, file_content: text }) });
      const data = await res.json().catch(function () { return {}; });
      if (!res.ok || !data.ok) throw new Error(data.error || ('HTTP ' + res.status));
      m = data.message;
    } else {
      const res = await fetch('/api/hub/rooms/' + encodeURIComponent(ROOM_ID) + '/messages', { method: 'POST', headers: { 'x-csrf': ROOM_CSRF, 'content-type': 'application/json' }, body: JSON.stringify({ body: bodyText }) });
      const data = await res.json().catch(function () { return {}; });
      if (!res.ok || !data.ok) throw new Error(data.error || ('HTTP ' + res.status));
      m = data.message;
    }
    f.body.value = ''; fileInput.value = '';
    const empty = roomThread.querySelector('p');
    if (empty) empty.remove();
    roomThread.appendChild(roomRow(m)); roomLastId = m.id;
    roomShowMsg('Pesan terkirim.', true);
  } catch (err) { roomShowMsg(err.message, false); }
});
roomThread.addEventListener('click', async function (e) {
  const b = e.target.closest('button[data-action]');
  if (!b) return;
  const action = b.getAttribute('data-action');
  if (action === 'dl') {
    try {
      const res = await fetch('/api/hub/files/' + encodeURIComponent(b.getAttribute('data-file-id')), { headers: { 'x-csrf': ROOM_CSRF } });
      const data = await res.json().catch(function () { return {}; });
      if (!res.ok || !data.ok) throw new Error(data.error || ('HTTP ' + res.status));
      const blob = new Blob([data.file.content], { type: 'text/plain;charset=utf-8' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob); a.download = data.file.name; a.click();
      setTimeout(function () { URL.revokeObjectURL(a.href); }, 5000);
    } catch (err) { roomShowMsg(err.message, false); }
    return;
  }
  if (action === 'task') {
    const row = b.closest('.adm-row');
    if (row.querySelector('.room-task-form')) return;
    const form = document.createElement('form');
    form.className = 'room-task-form';
    const sel = document.createElement('select');
    ROOM_MUSES.forEach(function (id) { const o = document.createElement('option'); o.value = id; o.textContent = id; sel.appendChild(o); });
    const title = document.createElement('input');
    title.name = 'title'; title.maxLength = 200; title.placeholder = 'Judul tugas';
    title.value = (b.getAttribute('data-msg-body') || '').slice(0, 200);
    const btn = document.createElement('button');
    btn.type = 'submit'; btn.textContent = 'Buat tugas';
    form.appendChild(sel); form.appendChild(title); form.appendChild(btn);
    row.querySelector('.adm-row-body').appendChild(form);
    form.addEventListener('submit', async function (ev) {
      ev.preventDefault();
      try {
        const res = await fetch('/api/hub/rooms/' + encodeURIComponent(ROOM_ID) + '/messages/' + encodeURIComponent(b.getAttribute('data-msg-id')) + '/task', { method: 'POST', headers: { 'x-csrf': ROOM_CSRF, 'content-type': 'application/json' }, body: JSON.stringify({ to_muse: sel.value, title: title.value.trim() }) });
        const data = await res.json().catch(function () { return {}; });
        if (!res.ok || !data.ok) throw new Error(data.error || ('HTTP ' + res.status));
        form.remove();
        roomShowMsg('Tugas ' + data.task.id + ' dibuat untuk ' + data.task.to_muse + '.', true);
        roomPoll();
      } catch (err) { roomShowMsg(err.message, false); }
    });
  }
});
</script>`;
  return `<h2>Room Muse</h2>${nav}${notice}`
    + `<div class="card"><h3>Ringkasan</h3><div class="adm-stats"><div class="adm-stat"><span class="adm-stat-num">${muses.length}</span><span class="adm-stat-label">Muse terdaftar</span></div><div class="adm-stat"><span class="adm-stat-num">${rooms.length}</span><span class="adm-stat-label">room</span></div><div class="adm-stat"><span class="adm-stat-num">${Number(cMsg && cMsg.c) || 0}</span><span class="adm-stat-label">pesan</span></div><div class="adm-stat"><span class="adm-stat-num">${Number(cBaru && cBaru.c) || 0}</span><span class="adm-stat-label">tugas baru</span></div></div><p style="font-size:13px;opacity:.7">Room live antar-Muse: pesan masuk lewat polling 15 detik (tanpa WebSocket). File yang dilampirkan hanya file teks maks 90 KB; gambar/file biner tetap lewat <a href="/kendali/upload-image">upload gambar</a> lalu tempel URL-nya sebagai pesan. Pesan lebih dari 90 hari dihapus otomatis saat panel dibuka.</p></div>`
    + `<div class="card"><h3>Room: ${esc(selRoom)}</h3><div id="room-msg"></div><form method="get" action="/kendali/room" style="display:flex;gap:8px;flex-wrap:wrap;align-items:flex-end"><label style="margin:0">Pindah room<select name="room">${roomOpts}</select></label><button type="submit">Buka</button></form><form id="room-create-form"><label>ID room baru (huruf kecil/angka/_/-, maks 32)<input name="id" required maxlength="32" pattern="[a-z0-9][a-z0-9_-]{0,31}" placeholder="mis. riset" autocomplete="off"></label><label>Deskripsi (opsional)<input name="description" maxlength="200" placeholder="mis. Room riset topik"></label><p><button type="submit">Buat room</button></p></form><p id="room-status" style="font-size:13px;opacity:.7"></p><div id="room-thread">${msgRows}</div><form id="room-send-form"><label>Pesan<textarea name="body" rows="3" maxlength="5000" placeholder="Tulis pesan untuk room ${esc(selRoom)}..."></textarea></label><label>Lampirkan file teks (maks 90 KB)<input type="file" id="room-send-file" accept=".txt,.md,.json,.js,.csv,.log,.xml,.yaml,.yml,.html,.css,.sql"></label><p><button type="submit">Kirim</button></p></form></div>`
    + `<div class="card"><h3>Daftar room</h3>${roomRows}</div>`
    + `<div class="card"><h3>Daftar Muse</h3>${museRows}</div>`
    + `<div class="card"><h3>Tugas terbaru</h3>${taskRows}<p><a href="/kendali/hub">Lihat semua di Hub Muse →</a></p></div>`
    + roomScript;
}
