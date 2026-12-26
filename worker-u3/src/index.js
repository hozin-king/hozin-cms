// Backend pratinjau HozinNotes: Cloudflare Worker -> U3 Altare (S3-compatible).
//
// Kunci U3 HANYA dibaca dari secret Worker:
//   U3_ACCESS_KEY_ID, U3_SECRET_ACCESS_KEY   (wrangler secret put ...)
// Jangan pernah menulis nilai kunci di kode, wrangler.toml, repo, atau APK.
// Bucket tetap Private; aplikasi/browser hanya bicara ke Worker ini,
// Worker yang menandatangani permintaan S3 (SigV4) ke u3.altare.global.
//
// Rute publik (hanya baca):
//   GET  /                        -> health JSON
//   GET  /pratinjau/<berkas>      -> gambar pratinjau dari bucket "catatan"
//   HEAD /pratinjau/<berkas>      -> sama, tanpa body
//   OPTIONS *                     -> CORS preflight
// PUT/POST/DELETE sengaja ditolak: unggah gambar lewat konsol Altare
// (Upload files) atau klien S3 milik Kas sendiri, bukan lewat Worker publik.

const ALLOWED_EXT = new Map([
  ["webp", "image/webp"],
  ["png", "image/png"],
  ["jpg", "image/jpeg"],
  ["jpeg", "image/jpeg"],
  ["gif", "image/gif"],
  ["avif", "image/avif"],
]);
const MAX_KEY_LENGTH = 512;
const CACHE_SECONDS = 3600;

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
    "Access-Control-Allow-Headers": "Range, If-None-Match, If-Modified-Since",
    "Access-Control-Expose-Headers": "ETag, Content-Length, Content-Type, Accept-Ranges",
    "Access-Control-Max-Age": "86400",
  };
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...corsHeaders() },
  });
}

// Kunci objek yang boleh dilayani: hanya di bawah pratinjau/, hanya gambar,
// tanpa traversal. Mengembalikan kunci ternormalisasi atau null.
export function normalizeKey(pathname) {
  let path;
  try {
    path = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (!path.startsWith("/pratinjau/")) return null;
  const key = path.slice(1); // "pratinjau/<berkas>"
  if (key.length > MAX_KEY_LENGTH) return null;
  if (key.includes("\\") || key.includes("\0")) return null;
  const segments = key.split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) return null;
  const ext = segments[segments.length - 1].split(".").pop().toLowerCase();
  if (!ALLOWED_EXT.has(ext)) return null;
  return key;
}

function encodeSegment(segment) {
  return encodeURIComponent(segment).replace(
    /[!'()*]/g,
    (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase()
  );
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function hmac(keyBytes, text) {
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(text));
  return new Uint8Array(sig);
}

function toHex(bytes) {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Tanda tangan AWS SigV4 untuk GET/HEAD objek S3 (path-style, payload kosong).
// env: U3_ACCESS_KEY_ID + U3_SECRET_ACCESS_KEY (secret), U3_ENDPOINT,
//      U3_BUCKET, U3_REGION (var biasa, bukan rahasia).
export async function signedObjectRequest(env, method, key, now = new Date()) {
  const endpoint = new URL(env.U3_ENDPOINT || "https://u3.altare.global");
  const bucket = env.U3_BUCKET || "catatan";
  const region = env.U3_REGION || "auto";
  const canonicalUri =
    "/" + [bucket, ...key.split("/")].map(encodeSegment).join("/");
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const scope = `${dateStamp}/${region}/s3/aws4_request`;
  const signedHeaders = "host;x-amz-content-sha256;x-amz-date";
  const canonicalHeaders =
    `host:${endpoint.host}\n` +
    `x-amz-content-sha256:UNSIGNED-PAYLOAD\n` +
    `x-amz-date:${amzDate}\n`;
  const canonicalRequest = [
    method,
    canonicalUri,
    "",
    canonicalHeaders,
    signedHeaders,
    "UNSIGNED-PAYLOAD",
  ].join("\n");
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    scope,
    await sha256Hex(canonicalRequest),
  ].join("\n");
  let signingKey = await hmac(
    new TextEncoder().encode("AWS4" + env.U3_SECRET_ACCESS_KEY),
    dateStamp
  );
  signingKey = await hmac(signingKey, region);
  signingKey = await hmac(signingKey, "s3");
  signingKey = await hmac(signingKey, "aws4_request");
  const signature = toHex(await hmac(signingKey, stringToSign));
  const url = new URL(canonicalUri, endpoint.origin);
  return {
    url: url.toString(),
    headers: {
      Authorization:
        `AWS4-HMAC-SHA256 Credential=${env.U3_ACCESS_KEY_ID}/${scope}, ` +
        `SignedHeaders=${signedHeaders}, Signature=${signature}`,
      "x-amz-content-sha256": "UNSIGNED-PAYLOAD",
      "x-amz-date": amzDate,
    },
  };
}

async function handle(request, env, ctx) {
  const url = new URL(request.url);

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders() });
  }
  if (url.pathname === "/") {
    return json({ ok: true, service: "hozin-notes-u3", route: "/pratinjau/<berkas>" });
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    return json({ ok: false, error: "method_not_allowed" }, 405);
  }
  const key = normalizeKey(url.pathname);
  if (!key) return json({ ok: false, error: "not_found" }, 404);
  if (!env.U3_ACCESS_KEY_ID || !env.U3_SECRET_ACCESS_KEY) {
    // Secret belum dipasang lewat `wrangler secret put`; jangan bocorkan nilai apa pun.
    return json({ ok: false, error: "u3_secret_not_configured" }, 503);
  }

  const isRange = request.headers.has("range");
  const cache =
    typeof caches !== "undefined" && caches.default ? caches.default : null;
  const cacheKey = new Request(url.origin + "/" + key, { method: "GET" });

  if (cache && !isRange) {
    const hit = await cache.match(cacheKey);
    if (hit) {
      const etag = hit.headers.get("ETag");
      if (etag && request.headers.get("If-None-Match") === etag) {
        return new Response(null, {
          status: 304,
          headers: { ETag: etag, ...corsHeaders() },
        });
      }
      const headers = new Headers(hit.headers);
      for (const [k, v] of Object.entries(corsHeaders())) headers.set(k, v);
      headers.set("X-Cache", "HIT");
      return new Response(request.method === "HEAD" ? null : hit.body, {
        status: hit.status,
        headers,
      });
    }
  }

  const signed = await signedObjectRequest(env, request.method, key);
  const upstreamHeaders = { ...signed.headers };
  // Header kondisional/range diteruskan apa adanya (tidak ikut ditandatangani).
  for (const name of ["range", "if-none-match", "if-modified-since"]) {
    const value = request.headers.get(name);
    if (value) upstreamHeaders[name] = value;
  }
  let upstream;
  try {
    upstream = await fetch(signed.url, {
      method: request.method,
      headers: upstreamHeaders,
      cf: { cacheTtl: CACHE_SECONDS, cacheEverything: true },
    });
  } catch {
    return json({ ok: false, error: "u3_unreachable" }, 502);
  }

  if (upstream.status === 404) return json({ ok: false, error: "not_found" }, 404);
  if (upstream.status === 304) {
    return new Response(null, {
      status: 304,
      headers: { ETag: upstream.headers.get("ETag") || "", ...corsHeaders() },
    });
  }
  if (!upstream.ok && upstream.status !== 206) {
    // 403 di sini biasanya kunci/bucket salah; body upstream tidak diteruskan
    // supaya tidak membocorkan detail permintaan bertanda tangan.
    return json({ ok: false, error: "u3_upstream_error", upstream: upstream.status }, 502);
  }

  const ext = key.split(".").pop().toLowerCase();
  const headers = new Headers(corsHeaders());
  headers.set(
    "Content-Type",
    upstream.headers.get("Content-Type") || ALLOWED_EXT.get(ext) || "application/octet-stream"
  );
  headers.set("Content-Disposition", "inline");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Cache-Control", `public, max-age=${CACHE_SECONDS}`);
  headers.set("X-Cache", "MISS");
  for (const name of ["ETag", "Content-Length", "Content-Range", "Accept-Ranges", "Last-Modified"]) {
    const value = upstream.headers.get(name);
    if (value) headers.set(name, value);
  }

  const response = new Response(
    request.method === "HEAD" ? null : upstream.body,
    { status: upstream.status, headers }
  );
  if (cache && request.method === "GET" && upstream.status === 200 && !isRange) {
    const toCache = response.clone();
    if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(cache.put(cacheKey, toCache));
    else await cache.put(cacheKey, toCache);
  }
  return response;
}

export default {
  fetch(request, env, ctx) {
    return handle(request, env, ctx);
  },
};
