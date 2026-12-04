// scripts/scan-secrets.mjs — Pemindai rahasia tertanam di sumber hozin-cms.
//
// Perlindungan "berkas otak" server-side (TUGAS 2026-12-04): kode boleh
// publik (repo hozin-cms TETAP PUBLIK atas perintah Hozin), tapi TIDAK BOLEH
// ada satu pun rahasia asli tertulis di dalam sumber. Pemindai ini memeriksa
// *.js, *.md, *.sql, *.yml, *.yaml, *.json di repo (kecuali node_modules/,
// dist/, dan kedua file pemindai ini sendiri) dan gagal (exit 1) bila ada
// temuan yang TIDAK ada di scripts/scan-allowlist.json.
//
// Aturan:
//   known-prefix    — awalan token yang dikenal (ghp_, github_pat_, sk-,
//                     AKIA, xox*, re_ + 20 karakter, ya29., PEM private key).
//   assigned-secret — kunci bernama api_key/secret/token/password yang diberi
//                     nilai literal >= 12 karakter.
//   hex-long        — deretan hex >= 40 karakter (mis. SHA-256).
//   base64-long     — deretan base64-ish >= 32 karakter dengan entropi tinggi.
//   base64-blob     — deretan base64 > 1000 karakter (satu temuan per baris;
//                     ditampilkan awalan hasil decode-nya, bukan nilainya).
//   npm-integrity   — checksum "integrity" sha512 di package-lock.json.
//
// Keluaran TIDAK PERNAH mencetak nilai penuh temuan — hanya 8 karakter awal
// + 4 akhir. Temuan yang bukan rahasia asli WAJIB ada di allowlist beserta
// alasannya; selain itu exit code non-zero.
//
// Jalankan: node scripts/scan-secrets.mjs   (dari root repo)
// File ini TIDAK ikut bundle/deploy: build.mjs hanya membundle worker.js
// dari file *.js di root (scripts/ adalah subdirektori, tidak disalin).
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, dirname, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(fileURLToPath(import.meta.url)); // scripts/
const REPO = join(ROOT, '..');
const ALLOWLIST_PATH = join(ROOT, 'scan-allowlist.json');
const SELF_FILES = new Set(['scripts/scan-secrets.mjs', 'scripts/scan-allowlist.json']);
const SKIP_DIRS = new Set(['node_modules', 'dist', '.git']);
const EXTS = new Set(['.js', '.mjs', '.md', '.sql', '.yml', '.yaml', '.json']);

const KNOWN_PREFIX_RES = [
  /ghp_[A-Za-z0-9]{20,}/g,
  /github_pat_[A-Za-z0-9_]{20,}/g,
  /sk-proj-[A-Za-z0-9_-]{16,}/g,
  /sk-[A-Za-z0-9]{20,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /xox[baprs]-[A-Za-z0-9-]{10,}/g,
  /re_[A-Za-z0-9]{20,}/g,
  /ya29\.[A-Za-z0-9_-]{10,}/g,
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g,
];
const ASSIGNED_SECRET_RE = /(api[_-]?key|secret|token|password|passwd)\s*['"]?\s*[:=]\s*['"]([^'"]{12,})['"]/gi;
const HEX_LONG_RE = /\b[0-9a-fA-F]{40,}\b/g;
const B64_RUN_RE = /[A-Za-z0-9+/=_-]{32,}/g;
const NPM_INTEGRITY_RE = /"integrity"\s*:\s*"sha512-[A-Za-z0-9+/=]+"/g;

function shannonEntropy(s) {
  const freq = new Map();
  for (const ch of s) freq.set(ch, (freq.get(ch) || 0) + 1);
  let h = 0;
  for (const n of freq.values()) {
    const p = n / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

function mask(v) {
  if (v.length <= 12) return v.slice(0, 4) + '…';
  return v.slice(0, 8) + '…' + v.slice(-4);
}

function decodePrefix(b64) {
  try {
    const clean = b64.replace(/[^A-Za-z0-9+/=]/g, '').slice(0, 200);
    return Buffer.from(clean, 'base64').toString('utf8').replace(/[^ -~]/g, '').slice(0, 60);
  } catch (e) { return ''; }
}

function walk(dir, out) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) {
      if (!SKIP_DIRS.has(name)) walk(p, out);
    } else if (EXTS.has(name.slice(name.lastIndexOf('.')))) {
      out.push(p);
    }
  }
  return out;
}

function scanFile(absPath) {
  const rel = relative(REPO, absPath).split(sep).join('/');
  if (SELF_FILES.has(rel)) return [];
  const text = readFileSync(absPath, 'utf8');
  const lines = text.split('\n');
  const findings = [];
  const spans = []; // [start, end] per baris, untuk dedup antar-aturan
  const overlap = (lineNo, s, e) => spans.some(([l, a, b]) => l === lineNo && s < b && e > a);
  const claim = (lineNo, s, e) => spans.push([lineNo, s, e]);

  lines.forEach((line, idx) => {
    const lineNo = idx + 1;
    for (const re of KNOWN_PREFIX_RES) {
      re.lastIndex = 0;
      for (const m of line.matchAll(re)) {
        findings.push({ file: rel, line: lineNo, rule: 'known-prefix', value: m[0] });
        claim(lineNo, m.index, m.index + m[0].length);
      }
    }
    NPM_INTEGRITY_RE.lastIndex = 0;
    for (const m of line.matchAll(NPM_INTEGRITY_RE)) {
      findings.push({ file: rel, line: lineNo, rule: 'npm-integrity', value: m[0] });
      claim(lineNo, m.index, m.index + m[0].length);
    }
    ASSIGNED_SECRET_RE.lastIndex = 0;
    for (const m of line.matchAll(ASSIGNED_SECRET_RE)) {
      const v = m[2];
      const vs = m.index + m[0].indexOf(v);
      if (!overlap(lineNo, vs, vs + v.length)) {
        findings.push({ file: rel, line: lineNo, rule: 'assigned-secret', value: v });
        claim(lineNo, vs, vs + v.length);
      }
    }
    HEX_LONG_RE.lastIndex = 0;
    for (const m of line.matchAll(HEX_LONG_RE)) {
      if (!overlap(lineNo, m.index, m.index + m[0].length)) {
        findings.push({ file: rel, line: lineNo, rule: 'hex-long', value: m[0] });
        claim(lineNo, m.index, m.index + m[0].length);
      }
    }
    B64_RUN_RE.lastIndex = 0;
    for (const m of line.matchAll(B64_RUN_RE)) {
      const v = m[0];
      if (overlap(lineNo, m.index, m.index + v.length)) continue;
      if (v.length > 1000) {
        findings.push({ file: rel, line: lineNo, rule: 'base64-blob', value: v.slice(0, 64), extra: `panjang ${v.length} karakter, decode awal: ${decodePrefix(v)}` });
        claim(lineNo, m.index, m.index + v.length);
        continue;
      }
      // Abaikan deretan yang seluruhnya huruf kecil/angka pendek pola biasa
      // (mis. slug) — syarat entropi + campuran kelas karakter.
      const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[+/=_-]/].filter((r) => r.test(v)).length;
      if (classes >= 2 && shannonEntropy(v) >= 4.0) {
        findings.push({ file: rel, line: lineNo, rule: 'base64-long', value: v });
        claim(lineNo, m.index, m.index + v.length);
      }
    }
  });
  return findings;
}

function loadAllowlist() {
  try {
    // Toleran terhadap baris komentar // di awal baris (JSON murni tidak
    // mengenal komentar; allowlist ditulis dengan komentar penjelasan).
    const text = readFileSync(ALLOWLIST_PATH, 'utf8')
      .split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
    const raw = JSON.parse(text);
    return Array.isArray(raw) ? raw : raw.entries || [];
  } catch (e) {
    console.error(`allowlist tidak bisa dibaca (${ALLOWLIST_PATH}): ${e.message}`);
    return [];
  }
}

const files = walk(REPO, []);
const findings = files.flatMap(scanFile);
const allowlist = loadAllowlist().map((e) => ({
  file: e.file, rule: e.rule, re: e.match ? new RegExp(e.match) : null, reason: e.reason || '',
}));

let allowed = 0;
let unallowed = 0;
for (const f of findings) {
  const hit = allowlist.find((a) => a.file === f.file && a.rule === f.rule && (!a.re || a.re.test(f.value)));
  f.allowlisted = !!hit;
  f.reason = hit ? hit.reason : '';
  if (hit) allowed++;
  else unallowed++;
}

console.log(`scan-secrets: ${files.length} file dipindai, ${findings.length} temuan (${allowed} di allowlist, ${unallowed} di luar allowlist)`);
for (const f of findings) {
  const tag = f.allowlisted ? 'ALLOW ' : 'TEMUAN';
  console.log(`[${tag}] ${f.file}:${f.line} [${f.rule}] ${mask(f.value)}${f.extra ? ' — ' + f.extra : ''}${f.allowlisted ? ' — ' + f.reason : ''}`);
}
console.log(unallowed === 0
  ? 'HASIL: nol rahasia asli — semua temuan tercakup allowlist.'
  : `HASIL: ${unallowed} temuan di luar allowlist — periksa dan (bila bukan rahasia asli) tambahkan ke scan-allowlist.json, atau ROTASI bila itu rahasia asli.`);
process.exit(unallowed === 0 ? 0 : 1);
