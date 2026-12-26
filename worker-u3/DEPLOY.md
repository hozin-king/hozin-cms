# Backend Worker U3 — pratinjau HozinNotes

Kas 26 Des 2026 22:15–22:16 WIB: gambar pratinjau diunggah ke U3 Altare
bucket **catatan**, aksesnya lewat backend Cloudflare Worker (ini backend-nya),
dan backend ini ditaruh di **repo hozin-cms**.

## Kenapa Worker

- Bucket U3 tetap **Private**, tidak perlu Public access / CORS di Altare.
- Kunci U3 hanya hidup sebagai **secret Worker** di Cloudflare. Kunci tidak
  masuk APK, tidak masuk repo, tidak lewat chat.
- Aplikasi/browser cukup `GET https://<worker>/pratinjau/<berkas>`,
  Worker menandatangani permintaan S3 (SigV4) ke `u3.altare.global`,
  meneruskan gambarnya, dengan cache 1 jam + CORS.

## Berkas (staging, untuk repo hozin-cms)

Taruh folder ini apa adanya di repo **hozin-cms** sebagai `worker-u3/`:

- `worker-u3/src/index.js` — Worker-nya (GET/HEAD pratinjau, CORS, cache)
- `worker-u3/wrangler.toml` — nama `hozin-notes-u3`, var endpoint/bucket/region
- `worker-u3/test/worker-u3.test.mjs` — uji lokal (kunci dummy, fetch mock)
- `worker-u3/DEPLOY.md` — berkas ini

## Deploy (parent/Kas)

1. **Ganti kunci dulu.** Kunci U3 yang pernah tampil di tangkapan layar chat
   dianggap terekspos: hapus kunci itu di konsol Altare
   (Storage → U3 → Keys), buat kunci baru. Jangan pakai kunci lama.
   Nilai kunci baru jangan dikirim lewat chat/tangkapan layar.
2. Dari folder `worker-u3/` di repo hozin-cms, pasang secret (prompt
   interaktif, nilai hanya masuk Cloudflare):

   ```
   wrangler secret put U3_ACCESS_KEY_ID
   wrangler secret put U3_SECRET_ACCESS_KEY
   ```

3. Deploy:

   ```
   wrangler deploy
   ```

   URL hasil deploy kira-kira
   `https://hozin-notes-u3.<subdomain>.workers.dev` — sesuaikan dengan
   subdomain akun Kas bila berbeda.
4. Unggah gambar pratinjau ke bucket **catatan** di bawah awalan
   `pratinjau/`, mis. `pratinjau/pratinjau.webp` (atlas yang sekarang),
   lewat tombol **Upload files** di konsol Altare atau klien S3 Kas sendiri.
   Worker sengaja hanya-baca (PUT/DELETE ditolak 405) supaya tidak ada
   unggahan publik tanpa autentikasi.
5. Uji:

   ```
   curl -I https://hozin-notes-u3.<subdomain>.workers.dev/pratinjau/pratinjau.webp
   ```

   Harus 200, `Content-Type: image/webp`, ada
   `Access-Control-Allow-Origin: *`; permintaan kedua `X-Cache: HIT`.
   503 `u3_secret_not_configured` = secret belum dipasang.
   502 `u3_upstream_error` = kunci/bucket/region salah atau objek belum ada
   di bucket (404 objek = `not_found`).

## Rute dan batas

- `GET /` health JSON. `GET|HEAD /pratinjau/<berkas>` gambar
  webp/png/jpg/jpeg/gif/avif saja, subfolder boleh
  (`pratinjau/ff22lan/ak47.png`), traversal `..` ditolak.
- Di luar `pratinjau/` tidak dilayani — isi bucket lain tidak terekspos.
- Cache Cloudflare 3600 detik + ETag/304; ganti gambar dengan nama berkas
  baru (atau tunggu cache lewat) bila ingin langsung berubah.
- CORS `*` hanya untuk baca gambar pratinjau publik; tidak ada kredensial
  yang bisa dipakai dari browser.

## Bukti lokal

`node --test test/worker-u3.test.mjs` (4/4 lulus) — normalizeKey (traversal/diluar awalan/ekstensi
ditolak), SigV4 path-style ke `u3.altare.global/catatan/pratinjau/...`
dengan kunci dummy (secret tidak muncul di permintaan), GET diteruskan
bertanda tangan + CORS/cache header, tanpa secret 503, PUT 405,
preflight 204. Belum deploy, belum uji ke U3 asli (menunggu kunci baru
dipasang sebagai secret).
