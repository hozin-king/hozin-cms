// Hozin Raw — raw seperti GitHub, gabungan Hozin CMS.
// Rute publik: /raw (buat), /raw/<id> (lihat), /raw/<id>/<nama-file> (raw mentah),
// /raw/<id>/raw (raw mentah). Admin penuh: /kendali/raw (super admin CMS sama).
// Semua metadata + isi disimpan di D1 stopwatch-db (binding env.BACKUP_DB), tabel raw_items.
// Anonim boleh buat (dibatasi ukuran+rate), menerima owner token sekali tampil untuk
// edit/hapus miliknya. Admin (isSuperAdmin CMS) full: lihat/edit/hapus semua.
// Akses per item: public | password | private(admin/owner token). Expired opsional,
// burn-after-read opsional. Password di-hash PBKDF2, owner token di-hash SHA-256.
//
// Integrasi Worker hozin-cms, sebelum handler /kendali lama:
//   import { handleRaw, KENDALI_RAW_MENU_HTML } from "./kendali-raw.js";
//   const raw = await handleRaw(request, env, {
//     isSuperAdmin: (req,e)=>cekSesiSuperAdminCms(req,e),
//   });
//   if (raw) return raw;
// Binding D1 wajib: DB -> stopwatch-db. Skema dibuat otomatis (CREATE IF NOT EXISTS)
// dan juga tersedia di schema.sql untuk dipasang manual lewat dashboard.

const ID_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789";
const ANON_MAX_BYTES = 256 * 1024;
const ADMIN_MAX_BYTES = 1500 * 1024; // di bawah batas baris D1 ~2 MB
const ANON_RATE_PER_HOUR = 20;
const PBKDF2_ITER = 100000;

export const KENDALI_RAW_MENU_HTML = `<a href="/kendali/raw" style="display:block;padding:16px 18px;border-radius:14px;border:1px solid rgba(255,255,255,.16);background:rgba(17,25,42,.78);color:inherit;text-decoration:none"><strong style="display:block;font-size:16px;margin-bottom:4px">Raw</strong><span style="opacity:.75;font-size:13.5px;line-height:1.5">Raw seperti GitHub: anonim/admin, expired, password, ID. Semua tersimpan di D1 stopwatch-db.</span></a>`;

const enc = new TextEncoder();
const dec = new TextDecoder();
function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...extra } });
}
function notFound() { return json({ ok: false, error: "not_found" }, 404); }
function esc(s) { return String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
function hex(buf) { return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join(""); }
function unhex(s) { const a = new Uint8Array(s.length / 2); for (let i = 0; i < a.length; i++) a[i] = parseInt(s.substr(i * 2, 2), 16); return a; }
async function sha256Hex(text) { return hex(await crypto.subtle.digest("SHA-256", enc.encode(text))); }
function randomId(len = 10) { const a = new Uint8Array(len); crypto.getRandomValues(a); return [...a].map(b => ID_ALPHABET[b % ID_ALPHABET.length]).join(""); }
function randomToken() { const a = new Uint8Array(32); crypto.getRandomValues(a); return hex(a.buffer); }
function timingSafeEq(a, b) { if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; }
function safeFilename(name) {
  let n = String(name || "file.txt").split(/[\\/]/).pop().trim().replace(/[^\w.\- ]+/g, "_").replace(/\s+/g, "-").slice(0, 120);
  if (!n || n === "." || n === "..") n = "file.txt";
  return n;
}
function contentTypeFor(filename, given) {
  // Seperti GitHub raw: teks/kode selalu text/plain agar tidak dieksekusi browser.
  const ext = (filename.split(".").pop() || "").toLowerCase();
  const map = { json: "application/json; charset=utf-8", md: "text/markdown; charset=utf-8", csv: "text/csv; charset=utf-8", xml: "application/xml; charset=utf-8", svg: "image/svg+xml" };
  if (map[ext]) return map[ext];
  if (given && /^(image|audio|video)\//.test(given) && ext !== "svg") return given;
  return "text/plain; charset=utf-8";
}

const schemaReady = new WeakMap();
async function ensureSchema(db) {
  if (!schemaReady.has(db)) {
    schemaReady.set(db, (async () => {
      await db.prepare(`CREATE TABLE IF NOT EXISTS raw_items (
        id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', filename TEXT NOT NULL,
        content TEXT NOT NULL, encoding TEXT NOT NULL DEFAULT 'utf8',
        content_type TEXT NOT NULL DEFAULT 'text/plain; charset=utf-8',
        size INTEGER NOT NULL, sha256 TEXT NOT NULL,
        owner_kind TEXT NOT NULL DEFAULT 'anon', access TEXT NOT NULL DEFAULT 'public',
        password_salt TEXT, password_hash TEXT, owner_token_hash TEXT,
        expires_at INTEGER, burn_after_read INTEGER NOT NULL DEFAULT 0,
        max_views INTEGER, views INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`).run();
      await db.prepare(`CREATE INDEX IF NOT EXISTS idx_raw_items_created ON raw_items(created_at DESC)`).run();
      await db.prepare(`CREATE INDEX IF NOT EXISTS idx_raw_items_expires ON raw_items(expires_at)`).run();
      await db.prepare(`CREATE TABLE IF NOT EXISTS raw_rate (
        bucket TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 0, window_start INTEGER NOT NULL)`).run();
    })().catch(e => { schemaReady.delete(db); throw e; }));
  }
  return schemaReady.get(db);
}

async function hashPassword(password, saltHex) {
  const salt = saltHex ? unhex(saltHex) : crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: PBKDF2_ITER }, key, 256);
  return { salt: hex(salt.buffer), hash: hex(bits) };
}
async function checkPassword(item, password) {
  if (!item.password_hash || !password) return false;
  const { hash } = await hashPassword(password, item.password_salt);
  return timingSafeEq(hash, item.password_hash);
}
async function unlockCookieValue(item) {
  const exp = Date.now() + 12 * 3600 * 1000;
  const sig = await sha256Hex(`${item.id}.${exp}.${item.password_hash}`);
  return `${exp}.${sig}`;
}
async function cookieUnlocked(request, item) {
  const cookie = request.headers.get("Cookie") || "";
  const m = cookie.match(new RegExp(`(?:^|;\\s*)raw_${item.id}=([^;]+)`));
  if (!m) return false;
  const [exp, sig] = decodeURIComponent(m[1]).split(".");
  if (!exp || Number(exp) < Date.now()) return false;
  return timingSafeEq(sig || "", await sha256Hex(`${item.id}.${exp}.${item.password_hash}`));
}

function publicMeta(item, origin) {
  return {
    id: item.id, title: item.title, filename: item.filename, size: item.size,
    contentType: item.content_type, sha256: item.sha256, ownerKind: item.owner_kind,
    access: item.access, hasPassword: !!item.password_hash,
    expiresAt: item.expires_at, burnAfterRead: !!item.burn_after_read,
    maxViews: item.max_views, views: item.views,
    createdAt: item.created_at, updatedAt: item.updated_at,
    url: `${origin}/raw/${item.id}`,
    rawUrl: `${origin}/raw/${item.id}/${encodeURIComponent(item.filename)}`,
  };
}

async function getItem(db, id) {
  const item = await db.prepare("SELECT * FROM raw_items WHERE id = ?").bind(id).first();
  if (!item) return null;
  if (item.expires_at && item.expires_at <= Date.now()) {
    await db.prepare("DELETE FROM raw_items WHERE id = ?").bind(id).run();
    return null;
  }
  return item;
}
async function isAdmin(request, env, opts) {
  try { return !!(opts.isSuperAdmin && await opts.isSuperAdmin(request, env)); } catch { return false; }
}
async function ownerOk(request, item) {
  const token = request.headers.get("X-Raw-Owner-Token") || new URL(request.url).searchParams.get("owner") || "";
  if (!token || !item.owner_token_hash) return false;
  return timingSafeEq(await sha256Hex(token), item.owner_token_hash);
}
async function canRead(request, env, opts, item, password) {
  if (item.access === "public") return true;
  if (await isAdmin(request, env, opts)) return true;
  if (await ownerOk(request, item)) return true;
  if (item.access === "password") {
    if (await cookieUnlocked(request, item)) return true;
    let pw = password || request.headers.get("X-Raw-Password") || "";
    if (!pw) { const auth = request.headers.get("Authorization") || ""; if (auth.startsWith("Basic ")) { try { pw = atob(auth.slice(6)).split(":").slice(1).join(":"); } catch {} } }
    return checkPassword(item, pw);
  }
  return false; // private
}
async function consumeView(db, item) {
  if (!item.burn_after_read && !item.max_views) return false; // hindari tulis D1 tiap baca
  const views = item.views + 1;
  const burn = item.burn_after_read || (item.max_views && views >= item.max_views);
  if (burn) await db.prepare("DELETE FROM raw_items WHERE id = ?").bind(item.id).run();
  else await db.prepare("UPDATE raw_items SET views = ? WHERE id = ?").bind(views, item.id).run();
  return burn;
}
async function rateLimitAnon(db, request) {
  const ip = request.headers.get("CF-Connecting-IP") || request.headers.get("X-Forwarded-For") || "unknown";
  const hour = Math.floor(Date.now() / 3600000);
  const bucket = await sha256Hex(`raw:${hour}:${ip}`);
  const row = await db.prepare("SELECT count FROM raw_rate WHERE bucket = ?").bind(bucket).first();
  if (row && row.count >= ANON_RATE_PER_HOUR) return false;
  await db.prepare(`INSERT INTO raw_rate(bucket,count,window_start) VALUES(?,1,?)
    ON CONFLICT(bucket) DO UPDATE SET count = count + 1`).bind(bucket, hour * 3600000).run();
  return true;
}
export async function cleanupExpiredRaw(env) {
  const db = env?.BACKUP_DB; if (!db) return 0;
  await ensureSchema(db);
  const r = await db.prepare("DELETE FROM raw_items WHERE expires_at IS NOT NULL AND expires_at <= ?").bind(Date.now()).run();
  await db.prepare("DELETE FROM raw_rate WHERE window_start < ?").bind(Date.now() - 86400000).run();
  return r?.meta?.changes ?? 0;
}

function parseExpiry(body) {
  if (body.expiresAt) { const t = Number(body.expiresAt); return Number.isFinite(t) && t > Date.now() ? t : null; }
  const mins = Number(body.expiresInMinutes || 0);
  if (mins > 0) return Date.now() + Math.min(mins, 60 * 24 * 365) * 60000;
  return null;
}

async function createItem(request, env, opts, db) {
  const admin = await isAdmin(request, env, opts);
  let body;
  const ct = request.headers.get("Content-Type") || "";
  if (ct.includes("multipart/form-data")) {
    const form = await request.formData();
    const file = form.get("file");
    body = Object.fromEntries([...form.entries()].filter(([, v]) => typeof v === "string"));
    if (file && typeof file !== "string") {
      body.filename = body.filename || file.name;
      body.contentType = file.type;
      const buf = new Uint8Array(await file.arrayBuffer());
      try { body.content = dec.decode(buf); body.encoding = "utf8"; }
      catch { body.content = btoa(String.fromCharCode(...buf)); body.encoding = "base64"; }
    }
    body.burnAfterRead = body.burnAfterRead === "1" || body.burnAfterRead === "true";
  } else {
    body = await request.json().catch(() => null);
    if (!body) return json({ ok: false, error: "body_json_tidak_valid" }, 400);
  }
  const content = typeof body.content === "string" ? body.content : "";
  if (!content) return json({ ok: false, error: "isi_kosong" }, 400);
  const size = enc.encode(content).length;
  const max = admin ? ADMIN_MAX_BYTES : ANON_MAX_BYTES;
  if (size > max) return json({ ok: false, error: "terlalu_besar", maxBytes: max }, 413);
  if (!admin && !(await rateLimitAnon(db, request))) return json({ ok: false, error: "rate_limit", message: "Terlalu banyak raw anonim jam ini, coba lagi nanti." }, 429);

  const access = ["public", "password", "private"].includes(body.access) ? body.access : (body.password ? "password" : "public");
  if (access === "password" && !body.password) return json({ ok: false, error: "password_wajib" }, 400);
  if (access === "private" && !admin && !body.password) { /* anonim private = owner token saja, boleh */ }
  const filename = safeFilename(body.filename || "file.txt");
  let customId = null;
  if (admin && body.id) {
    customId = String(body.id).trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{2,63}$/.test(customId) || ["api","admin","raw","kendali","list","create"].includes(customId.toLowerCase()))
      return json({ ok:false, error:"id_tidak_valid" },400);
  }
  let expiresAt = parseExpiry(body);
  if (!admin) { const maxExp = Date.now()+30*86400000; expiresAt = expiresAt ? Math.min(expiresAt,maxExp) : Date.now()+7*86400000; }
  const ownerToken = randomToken();
  const pw = body.password ? await hashPassword(String(body.password)) : null;
  const now = Date.now();
  const item = {
    id: customId || randomId(), title: String(body.title || "").slice(0, 200), filename, content,
    encoding: body.encoding === "base64" ? "base64" : "utf8",
    content_type: contentTypeFor(filename, body.contentType), size,
    sha256: await sha256Hex(content), owner_kind: admin ? "admin" : "anon", access,
    password_salt: pw?.salt || null, password_hash: pw?.hash || null,
    owner_token_hash: await sha256Hex(ownerToken),
    expires_at: expiresAt, burn_after_read: body.burnAfterRead ? 1 : 0,
    max_views: Number(body.maxViews) > 0 ? Math.floor(Number(body.maxViews)) : null,
    views: 0, created_at: now, updated_at: now,
  };
  for (let attempt = 0; ; attempt++) {
    try {
      await db.prepare(`INSERT INTO raw_items(id,title,filename,content,encoding,content_type,size,sha256,owner_kind,access,password_salt,password_hash,owner_token_hash,expires_at,burn_after_read,max_views,views,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .bind(item.id, item.title, item.filename, item.content, item.encoding, item.content_type, item.size, item.sha256, item.owner_kind, item.access, item.password_salt, item.password_hash, item.owner_token_hash, item.expires_at, item.burn_after_read, item.max_views, 0, now, now).run();
      break;
    } catch (e) {
      if (attempt < 4 && /unique|constraint/i.test(String(e?.message || e))) { item.id = randomId(); continue; }
      throw e;
    }
  }
  const origin = new URL(request.url).origin;
  return json({ ok: true, ...publicMeta(item, origin), ownerToken, note: "Simpan ownerToken: hanya tampil sekali, untuk edit/hapus raw ini." }, 201);
}

async function updateItem(request, env, opts, db, id) {
  const item = await getItem(db, id); if (!item) return notFound();
  if (!(await isAdmin(request, env, opts)) && !(await ownerOk(request, item))) return notFound();
  const body = await request.json().catch(() => null); if (!body) return json({ ok: false, error: "body_json_tidak_valid" }, 400);
  const admin = await isAdmin(request, env, opts);
  if (typeof body.content === "string") {
    const size = enc.encode(body.content).length;
    if (size > (admin ? ADMIN_MAX_BYTES : ANON_MAX_BYTES)) return json({ ok: false, error: "terlalu_besar" }, 413);
    item.content = body.content; item.size = size; item.sha256 = await sha256Hex(body.content);
    item.encoding = body.encoding === "base64" ? "base64" : "utf8";
  }
  if (body.title !== undefined) item.title = String(body.title).slice(0, 200);
  if (body.filename) { item.filename = safeFilename(body.filename); item.content_type = contentTypeFor(item.filename, body.contentType); }
  if (["public", "password", "private"].includes(body.access)) item.access = body.access;
  if (body.password !== undefined) {
    if (body.password) { const pw = await hashPassword(String(body.password)); item.password_salt = pw.salt; item.password_hash = pw.hash; if (item.access === "public") item.access = "password"; }
    else { item.password_salt = null; item.password_hash = null; if (item.access === "password") item.access = "public"; }
  }
  if (body.expiresInMinutes !== undefined || body.expiresAt !== undefined) { item.expires_at = parseExpiry(body); if (!admin) { const maxExp=Date.now()+30*86400000; item.expires_at = item.expires_at ? Math.min(item.expires_at,maxExp) : Date.now()+7*86400000; } }
  if (body.burnAfterRead !== undefined) item.burn_after_read = body.burnAfterRead ? 1 : 0;
  if (body.maxViews !== undefined) item.max_views = Number(body.maxViews) > 0 ? Math.floor(Number(body.maxViews)) : null;
  item.updated_at = Date.now();
  await db.prepare(`UPDATE raw_items SET title=?,filename=?,content=?,encoding=?,content_type=?,size=?,sha256=?,access=?,password_salt=?,password_hash=?,expires_at=?,burn_after_read=?,max_views=?,updated_at=? WHERE id=?`)
    .bind(item.title, item.filename, item.content, item.encoding, item.content_type, item.size, item.sha256, item.access, item.password_salt, item.password_hash, item.expires_at, item.burn_after_read, item.max_views, item.updated_at, id).run();
  return json({ ok: true, ...publicMeta(item, new URL(request.url).origin) });
}

function rawResponse(request, item, burned) {
  const etag = `"${item.sha256}"`;
  const headers = {
    "Content-Type": item.content_type, "ETag": etag,
    "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "sandbox",
    "Content-Disposition": `inline; filename="${item.filename.replace(/"/g, "")}"`,
    "Cache-Control": item.access === "public" && !item.burn_after_read ? "public, max-age=60" : "private, no-store",
    "X-Raw-Id": item.id,
  };
  if (request.headers.get("If-None-Match") === etag && !burned) return new Response(null, { status: 304, headers });
  let body = item.content;
  if (item.encoding === "base64") body = Uint8Array.from(atob(item.content), c => c.charCodeAt(0));
  return new Response(body, { headers });
}

const PAGE_CSS = `*{box-sizing:border-box}body{font-family:system-ui,sans-serif;margin:0;padding:20px 14px 48px;color:#eaf1fb;background:#0b0e13;min-height:100vh}.wrap{max-width:980px;margin:auto;display:grid;gap:16px}.card{padding:20px;border-radius:16px;background:rgba(17,25,42,.78);border:1px solid rgba(255,255,255,.14);backdrop-filter:blur(14px)}h1{font-size:22px;margin:0 0 6px}.sub{color:#9fb0c3;font-size:14px;line-height:1.55}label{display:block;font-size:13px;color:#9fb0c3;margin:14px 0 6px}input,select,textarea{width:100%;padding:11px 12px;border-radius:10px;border:1px solid rgba(255,255,255,.18);background:rgba(0,0,0,.28);color:inherit;font-size:15px}textarea{min-height:220px;font-family:ui-monospace,monospace}button,.btn{display:inline-block;padding:11px 16px;border-radius:10px;border:0;background:#2f7bff;color:#fff;font-weight:600;cursor:pointer;text-decoration:none;margin:6px 6px 0 0}.ghost{background:rgba(255,255,255,.1)}.danger{background:rgba(220,38,38,.88)}button:hover,.btn:hover{filter:brightness(1.1)}input:focus,select:focus,textarea:focus{border-color:#2f7bff;box-shadow:0 0 0 3px rgba(47,123,255,.3);outline:none}pre{white-space:pre-wrap;word-break:break-word;background:rgba(0,0,0,.35);padding:16px;border-radius:12px;overflow:auto}.row{display:grid;grid-template-columns:1fr 1fr;gap:12px}@media(max-width:640px){.row{grid-template-columns:1fr}}code{background:rgba(0,0,0,.35);padding:2px 6px;border-radius:6px;word-break:break-all}.err{color:#f87171}.ok{color:#4ade80}`;

function page(title, inner) {
  return new Response(`<!doctype html><html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} — Hozin Raw</title><style>${PAGE_CSS}</style></head><body><div class="wrap">${inner}</div></body></html>`,
    { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
}
function createPage(admin) {
  return page("Buat Raw", `<div class="card"><h1>Hozin Raw</h1><p class="sub">Raw seperti GitHub. ${admin ? "Kamu masuk sebagai admin (full)." : "Bisa anonim tanpa login."} Semua tersimpan + diberi ID di database D1 stopwatch-db. URL raw langsung: <code>/raw/&lt;id&gt;/&lt;nama-file&gt;</code></p>
  <label>Judul</label><input id="title" placeholder="Judul (opsional)">
  <div class="row"><div><label>Nama file</label><input id="filename" value="file.txt"></div>
  <div><label>Akses</label><select id="access"><option value="public">Publik</option><option value="password">Pakai password</option><option value="private">Privat (admin/owner token)</option></select></div></div>
  <div class="row"><div><label>Password (bila akses password)</label><input id="password" type="password" autocomplete="new-password"></div>
  <div><label>Expired</label><select id="exp"><option value="0">Tidak expired</option><option value="60">1 jam</option><option value="1440">1 hari</option><option value="10080">7 hari</option><option value="43200">30 hari</option></select></div></div>
  <label>Atau upload file</label><input id="file" type="file">
  <label>Isi</label><textarea id="content" placeholder="Tempel teks/kode di sini..."></textarea>
  <label><input type="checkbox" id="burn" style="width:auto"> Hapus sesudah dibaca sekali (burn after read)</label>
  <button id="go">Buat Raw</button><p id="out"></p></div>
  <script>
  const $=id=>document.getElementById(id);
  $('file').onchange=async e=>{const f=e.target.files[0];if(!f)return;$('filename').value=f.name;$('content').value=await f.text();};
  $('go').onclick=async()=>{const out=$('out');out.textContent='Menyimpan...';
   const r=await fetch('/raw/api/create',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({title:$('title').value,filename:$('filename').value,content:$('content').value,access:$('access').value,password:$('password').value||undefined,expiresInMinutes:Number($('exp').value),burnAfterRead:$('burn').checked})});
   const d=await r.json().catch(()=>({}));
   if(!r.ok){out.innerHTML='<span class=err>Gagal: '+(d.error||r.status)+'</span>';return;}
   try{const mine=JSON.parse(localStorage.getItem('hozin-raw-mine')||'[]');mine.push({id:d.id,ownerToken:d.ownerToken,filename:d.filename});localStorage.setItem('hozin-raw-mine',JSON.stringify(mine));}catch(e){}
   out.innerHTML='<span class=ok>Jadi. ID: <code>'+d.id+'</code></span><br>Lihat: <a href="'+d.url+'">'+d.url+'</a><br>Raw: <a href="'+d.rawUrl+'">'+d.rawUrl+'</a><br>Owner token (simpan, sekali tampil): <code>'+d.ownerToken+'</code>';};
  </script>`);
}
function viewPage(item, origin) {
  const meta = publicMeta(item, origin);
  return page(item.filename, `<div class="card"><h1>${esc(item.title || item.filename)}</h1>
  <p class="sub">ID <code>${esc(item.id)}</code> · ${esc(item.filename)} · ${item.size} byte · ${esc(item.owner_kind)} · ${esc(item.access)}${item.expires_at ? ` · expired ${new Date(item.expires_at).toLocaleString("id-ID")}` : ""} · dilihat ${item.views}x</p>
  <a class="btn" href="${esc(meta.rawUrl)}">Raw mentah</a><button class="ghost" onclick="navigator.clipboard&&navigator.clipboard.writeText('${esc(meta.rawUrl)}');this.textContent='Tersalin'">Salin URL raw</button>
  <pre>${esc(item.encoding === "base64" ? "(file biner — buka Raw mentah)" : item.content)}</pre></div>`);
}
function passwordPage(item, wrong) {
  return page("Password", `<div class="card"><h1>Raw terkunci</h1><p class="sub">ID <code>${esc(item.id)}</code> · ${esc(item.filename)} — masukkan password untuk membuka.</p>
  ${wrong ? '<p class="err">Password salah.</p>' : ""}
  <form method="POST" action="/raw/${esc(item.id)}/unlock"><label>Password</label><input name="password" type="password" required autofocus><button>Buka</button></form></div>`);
}
async function adminPage(request, env, opts, db) {
  if (!(await isAdmin(request, env, opts))) return notFound();
  const { results } = await db.prepare("SELECT id,title,filename,size,owner_kind,access,expires_at,views,created_at FROM raw_items ORDER BY created_at DESC LIMIT 200").all();
  const origin = new URL(request.url).origin;
  const rows = (results || []).map(r => `<div class="card"><strong>${esc(r.title || r.filename)}</strong><p class="sub">ID <code>${esc(r.id)}</code> · ${esc(r.filename)} · ${r.size} B · ${esc(r.owner_kind)} · ${esc(r.access)} · ${r.views}x${r.expires_at ? " · exp " + new Date(r.expires_at).toLocaleString("id-ID") : ""}</p><a class="btn ghost" href="/raw/${esc(r.id)}">Lihat</a><a class="btn ghost" href="${origin}/raw/${esc(r.id)}/${encodeURIComponent(r.filename)}">Raw</a><button class="ghost" onclick="if(confirm('Hapus raw ${esc(r.id)}?'))fetch('/raw/api/${esc(r.id)}',{method:'DELETE'}).then(()=>location.reload())">Hapus</button></div>`).join("");
  return page("Admin Raw", `<div class="card"><h1>Raw — Admin penuh</h1><p class="sub">Semua raw (anonim + admin) dari D1 stopwatch-db. <a href="/raw" style="color:#2f7bff">Buat raw baru</a></p></div>${rows || '<div class="card">Belum ada raw.</div>'}`);
}

export async function handleRaw(request, env, opts = {}) {
  const url = new URL(request.url);
  const path = url.pathname;
  const isRaw = path === "/raw" || path.startsWith("/raw/");
  const isAdminRaw = path === "/kendali/raw" || path.startsWith("/kendali/raw/");
  if (!isRaw && !isAdminRaw) return null;
  const db = env?.BACKUP_DB;
  if (!db) return json({ ok: false, error: "db_belum_terpasang", message: "Binding D1 DB (stopwatch-db) belum terpasang di Worker CMS." }, 503);
  await ensureSchema(db);
  const method = request.method.toUpperCase();

  if (isAdminRaw) {
    if (method === "GET" && path === "/kendali/raw") return adminPage(request, env, opts, db);
    return notFound();
  }
  if (path === "/raw" && method === "GET") return createPage(await isAdmin(request, env, opts));
  if (path === "/raw/api/create" && method === "POST") return createItem(request, env, opts, db);
  if (path === "/raw/api/list" && method === "GET") {
    const admin = await isAdmin(request, env, opts);
    const q = admin
      ? "SELECT * FROM raw_items ORDER BY created_at DESC LIMIT 200"
      : "SELECT * FROM raw_items WHERE access='public' AND owner_kind='admin' AND (expires_at IS NULL OR expires_at > ?) ORDER BY created_at DESC LIMIT 100";
    const stmt = admin ? db.prepare(q) : db.prepare(q).bind(Date.now());
    const { results } = await stmt.all();
    return json({ ok: true, items: (results || []).map(r => publicMeta(r, url.origin)) });
  }
  const apiM = path.match(/^\/raw\/api\/([A-Za-z0-9_-]{4,32})$/);
  if (apiM) {
    const item = await getItem(db, apiM[1]); if (!item) return notFound();
    if (method === "GET") {
      if (!(await canRead(request, env, opts, item))) return item.access === "password" ? json({ ok: false, error: "password_diperlukan" }, 401) : notFound();
      return json({ ok: true, ...publicMeta(item, url.origin) });
    }
    if (method === "PATCH" || method === "PUT") return updateItem(request, env, opts, db, apiM[1]);
    if (method === "DELETE") {
      if (!(await isAdmin(request, env, opts)) && !(await ownerOk(request, item))) return notFound();
      await db.prepare("DELETE FROM raw_items WHERE id = ?").bind(apiM[1]).run();
      return json({ ok: true, deleted: apiM[1] });
    }
    return notFound();
  }
  const m = path.match(/^\/raw\/([A-Za-z0-9_-]{4,32})(?:\/(.+))?$/);
  if (!m) return notFound();
  const [, id, restRaw] = m;
  const rest = restRaw ? decodeURIComponent(restRaw) : "";

  if (rest === "" && method === "GET" || rest === "unlock" && method === "POST") {
    const item = await getItem(db, id); if (!item) return notFound();
    let password = "";
    if (method === "POST") { const form = await request.formData().catch(() => null); password = form?.get("password") || ""; }
    if (!(await canRead(request, env, opts, item, password))) {
      if (item.access === "password") return passwordPage(item, method === "POST");
      return notFound();
    }
    const burned = await consumeView(db, item);
    const res = viewPage(item, url.origin);
    if (method === "POST" && item.access === "password") {
      const headers = new Headers(res.headers);
      headers.append("Set-Cookie", `raw_${item.id}=${encodeURIComponent(await unlockCookieValue(item))}; Path=/raw/${item.id}; HttpOnly; Secure; SameSite=Lax; Max-Age=43200`);
      return new Response(res.body, { status: res.status, headers });
    }
    return res;
  }
  if (rest === "api" || path.startsWith(`/raw/api/${id}`)) return notFound();
  if (method === "GET" && rest) { // /raw/<id>/<filename> atau /raw/<id>/raw
    const item = await getItem(db, id); if (!item) return notFound();
    if (rest !== "raw" && rest !== item.filename) return notFound();
    if (!(await canRead(request, env, opts, item))) {
      if (item.access === "password") return json({ ok: false, error: "password_diperlukan", message: "Kirim header X-Raw-Password atau buka halaman /raw/" + id }, 401);
      return notFound();
    }
    const burned = await consumeView(db, item);
    return rawResponse(request, item, burned);
  }
  return notFound();
}
