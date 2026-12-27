// Tema WorkerCMS — sistem tema data-driven.
// Responsif mobile / tablet / desktop. Aksen solid, tipografi nyaman, tidak gradient berat.
import { esc } from './util.js';
function baseCss(def) {
  const { bg, fg, card, muted, accent, border, font, radius, maxWidth } = def;
  return `body{margin:0;font-family:${font};background:${bg};color:${fg};line-height:1.65;display:flex;flex-direction:column;min-height:100vh;font-size:16px;-webkit-font-smoothing:antialiased}` +
    `*,*::before,*::after{box-sizing:border-box}` +
    `header{padding:14px 18px;border-bottom:1px solid ${border};background:${card}}header a{color:${fg};text-decoration:none}` +
    `header .brand{font-size:clamp(16px,3.2vw,19px);font-weight:700;display:inline-flex;align-items:center}header .mark{width:26px;height:26px;flex:0 0 26px;margin-right:9px}header .mark svg{width:26px;height:26px;display:block}header nav{margin-top:8px;font-size:14px;display:flex;flex-wrap:wrap;gap:6px 14px}` +
    `header nav a{color:${accent};font-weight:500}main{width:100%;max-width:${maxWidth}px;margin:0 auto;padding:18px 14px}` +
    `.card{background:${card};border:1px solid ${border};border-radius:${radius}px;padding:18px;margin:0 0 18px;overflow-wrap:anywhere;box-shadow:0 1px 2px rgba(0,0,0,.03)}` +
    `.card:target{outline:2px solid ${accent};outline-offset:2px}` +
    `.card h2{margin:0 0 6px;font-weight:700;font-size:clamp(19px,4.2vw,25px);line-height:1.3}.card h2 a{color:${fg};text-decoration:none}.meta{color:${muted};font-size:13px;margin-bottom:6px}` +
    `a{color:${accent}}img,video{max-width:100%;height:auto;border-radius:8px}audio{width:100%}iframe{max-width:100%;border:0;border-radius:8px}.card iframe{width:100%;aspect-ratio:16/9;height:auto}input,textarea,select{width:100%;box-sizing:border-box;padding:9px 12px;margin:3px 0 12px;border:1px solid ${border};border-radius:8px;background:${bg};color:${fg};font-size:16px;font-family:inherit}` +
    `:focus-visible{outline:2px solid ${accent};outline-offset:2px}` +
    `button{padding:9px 16px;border:0;border-radius:8px;background:${accent};color:#fff;font-weight:600;cursor:pointer;font-size:14.5px}` +
    `.post-cover{width:100%;aspect-ratio:16/9;object-fit:cover;border-radius:10px;display:block;margin-bottom:12px;background:linear-gradient(100deg,${border} 0%,${border} 40%,rgba(255,255,255,.35) 50%,${border} 60%,${border} 100%);background-size:200% 100%;animation:cms-cover 1.4s infinite linear}` +
    `.read-more{display:inline-block;padding:9px 16px;border-radius:8px;background:${accent};color:#fff!important;font-weight:600;text-decoration:none;font-size:14px}` +
    `.fab{position:fixed;right:18px;bottom:22px;width:54px;height:54px;border-radius:50%;display:flex;align-items:center;justify-content:center;font-size:26px;box-shadow:0 3px 10px rgba(0,0,0,.18);z-index:50;text-decoration:none;color:#fff;background:${accent}}` +
    // Code viewer (11 Nov 2026 — port dari live v44, ganti pre-wrap):
    // kode tampil SATU BARIS dan digeser horizontal di dalam kotak,
    // bukan patah mid-word. overflow-x:auto + max-width:100% menjaga
    // kotak tetap di dalam halaman, jadi lebar halaman HP tidak bocor.
    `pre{max-width:100%;overflow-x:auto;overflow-y:hidden;padding:12px 14px;border-radius:${radius}px;background:${card};border:1px solid ${border};font-size:13.5px;line-height:1.55;white-space:pre;overflow-wrap:normal;word-break:normal;tab-size:2;-webkit-overflow-scrolling:touch}` +
    `pre code{display:block;overflow-wrap:normal;word-break:normal;background:transparent;padding:0;font-size:inherit}` +
    `@media (max-width:640px){header{padding:10px 12px}main{padding:12px 10px}.card{padding:14px}button,.read-more{min-height:44px}}` +
    `@media (min-width:641px) and (max-width:900px){main,footer{max-width:680px;padding:16px 18px}}` +
    `@media (min-width:901px){main,footer{max-width:${maxWidth + 40}px;padding:24px 20px}}` +
    `footer{width:100%;max-width:${maxWidth}px;margin:0 auto;padding:20px 14px;color:${muted};font-size:13px;margin-top:auto;border-top:1px solid ${border}}` +
    `.view-eye{display:inline-block;width:22px;height:20px;vertical-align:-5px}.view-eye svg{width:22px;height:20px;display:block}.view-eye .eye-blink{transform-origin:center;transform-box:fill-box;animation:eyeBlink 4s infinite}@keyframes eyeBlink{0%,92%,100%{transform:scaleY(1)}95%{transform:scaleY(.1)}}` +
    // Optimistic UI (vote) + Skeleton shimmer + Progress bar (3 Des 2026):
    // tombol vote aktif diberi garis tepi supaya state-nya kelihatan;
    // .cms-skel = placeholder berkilau selama konten async dimuat;
    // .cms-progress = bar progres (cepat di awal, melambat di 90%).
    `.vote-form button[aria-pressed="true"]{outline:2px solid ${fg};outline-offset:1px;filter:brightness(.94)}` +
    `.cms-skel{position:relative;overflow:hidden;background:${border};border-radius:8px}` +
    `.cms-skel::after{content:"";position:absolute;inset:0;background:linear-gradient(90deg,transparent,rgba(255,255,255,.45),transparent);animation:cms-skel 1.2s infinite;transform:translateX(-100%)}` +
    `@keyframes cms-skel{to{transform:translateX(100%)}}` +
    `@media (prefers-reduced-motion:reduce){.cms-skel::after{animation:none}.view-eye .eye-blink{animation:none}}` +
    `.cms-progress{height:8px;border-radius:999px;background:${border};overflow:hidden}` +
    `.cms-progress-bar{display:block;height:100%;width:0%;border-radius:999px;background:${accent};transition:width .18s ease}` +
    `.cms-progress-label{font-size:13px;color:${muted};margin:4px 0 0}` +
    // Bar progres navigasi (3 Des 2026 — daftar/detail post + semua halaman):
    // tipis di atas halaman, cepat di awal, melambat di 90%, selesai saat
    // halaman baru tampil. Shimmer sampul post di daftar (gambar = satu-
    // satunya konten async di daftar): animasi berhenti begitu gambar
    // selesai dimuat/gagal (class cms-cover-done dari script navigasi).
    // Komentar optimis: kartu pending dibuat pudar, pesan error merah.
    `.cms-nav-progress{position:fixed;top:0;left:0;right:0;height:3px;z-index:200;pointer-events:none;opacity:0;transition:opacity .3s ease}` +
    `.cms-nav-progress.on{opacity:1}` +
    `.cms-nav-progress-bar{display:block;height:100%;width:0;background:${accent};transition:width .18s ease}` +
    `@media (prefers-reduced-motion:reduce){.cms-nav-progress-bar{transition:none}}` +
    `@keyframes cms-cover{0%{background-position:200% 0}100%{background-position:-200% 0}}` +
    `.post-cover.cms-cover-done{animation:none}` +
    `@media (prefers-reduced-motion:reduce){.post-cover{animation:none}}` +
    `.cms-comment-pending{opacity:.65}` +
    `.cms-comment-error{color:#dc2626}` +
    // Hero beranda + pil tag + hover kartu (18 Nov 2026 — poles homepage).
    // Parallax hero (30 Nov 2026 — ala video "Parallax Scrolling"): langit +
    // matahari 0.15x, gunung jauh 0.4x, gunung dekat 0.7x, konten 1.0x.
    // Langit = background statis hero; yang bergerak hanya matahari/bintang
    // + 2 lapis gunung, jadi tidak ada celah saat layer bergeser.
    `.hero{position:relative;overflow:hidden;padding:28px 22px 190px;background:linear-gradient(180deg,${rgba(accent,0.09)},${card} 72%)}.px-sky{position:absolute;inset:0;pointer-events:none;will-change:transform}.px-sun{position:absolute;top:20px;right:28px;width:52px;height:52px;border-radius:50%;background:#fbbf24;box-shadow:0 0 26px 8px rgba(251,191,36,.45)}.px-star{position:absolute;width:3px;height:3px;border-radius:50%;background:${muted};opacity:.65}.px-scene{position:absolute;left:0;right:0;bottom:0;height:210px;pointer-events:none}.px-layer{position:absolute;left:0;width:100%;display:block;will-change:transform}.px-far{bottom:56px;height:110px}.px-far path{fill:${rgba(accent,0.20)}}.px-near{bottom:0;height:130px}.px-near path{fill:rgba(22,163,74,.45)}.px-content{position:relative;z-index:2}@media (prefers-reduced-motion:reduce){.px-sky,.px-layer{transform:none!important}}` +
    `.hero .hero-eyebrow{margin:0 0 6px;color:${accent};font-size:13px;font-weight:700;letter-spacing:.12em;text-transform:uppercase}.hero h1{margin:0 0 8px;font-size:clamp(28px,6vw,40px);line-height:1.15;letter-spacing:-.01em}.hero .tagline{color:${muted};font-size:clamp(15px,3.4vw,17.5px);margin:0 0 14px;max-width:56ch}.hero-chips{display:flex;flex-wrap:wrap;gap:8px}.hero-chips span{display:inline-flex;align-items:center;padding:7px 13px;border:1px solid ${border};border-radius:999px;font-size:13.5px;font-weight:600;background:${bg}}` +
    `.meta a{display:inline-block;padding:2px 9px;border:1px solid ${border};border-radius:999px;text-decoration:none;font-size:12.5px}` +
    `@media (min-width:901px){.card{transition:transform .15s ease,box-shadow .15s ease}.card:hover{transform:translateY(-2px);box-shadow:0 6px 18px rgba(0,0,0,.08)}}`;
}
// 11 Nov 2026 — Navbar modern: Floating Pill + Bottom Tab Bar + Command Palette.
// 'klasik' = header statis lama (tidak berubah). 'modern' = ketiganya sekaligus:
// pill melayang di desktop (blur + mengecil saat scroll), tab bar bawah di HP
// (maks 5 item, zona jempol), palette Ctrl+K untuk lompat halaman/postingan.
function rgba(hex, a) {
  const h = String(hex || '').replace('#', '');
  const full = h.length === 3 ? h.split('').map(c => c + c).join('') : h;
  const n = parseInt(full, 16);
  if (Number.isNaN(n)) return hex;
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}
function navModernCss(def) {
  const { card, muted, accent, border, fg } = def;
  return `body.nav-modern header.nav-pill{position:fixed;top:14px;left:50%;transform:translateX(-50%);z-index:60;display:flex;align-items:center;gap:4px;max-width:min(680px,calc(100vw - 28px));padding:8px 10px 8px 16px;border:1px solid ${border};border-radius:999px;background:${rgba(card, 0.45)};background-image:linear-gradient(180deg,rgba(255,255,255,.16),rgba(255,255,255,0) 45%);backdrop-filter:blur(24px) saturate(1.8) brightness(1.05);-webkit-backdrop-filter:blur(24px) saturate(1.8) brightness(1.05);backdrop-filter:url(#liquid-glass) blur(12px) saturate(1.8) brightness(1.05);-webkit-backdrop-filter:url(#liquid-glass) blur(12px) saturate(1.8) brightness(1.05);box-shadow:0 6px 28px rgba(0,0,0,.14),inset 0 1px 0 rgba(255,255,255,.35),inset 0 -1px 0 rgba(255,255,255,.08),inset 1px 0 0 rgba(255,255,255,.08),inset -1px 0 0 rgba(255,255,255,.08);transition:transform .2s ease,box-shadow .2s ease}` +
  `body.nav-modern header.nav-pill::before{content:"";position:absolute;left:18px;right:18px;top:0;height:1px;border-radius:999px;background:linear-gradient(90deg,transparent,rgba(255,110,110,.5),rgba(255,210,110,.5),rgba(110,255,170,.5),rgba(110,170,255,.5),rgba(190,130,255,.5),transparent);pointer-events:none}` +
  `body.nav-modern header.nav-pill.scrolled{transform:translateX(-50%) scale(.96);box-shadow:0 4px 18px rgba(0,0,0,.16)}` +
  `body.nav-modern header.nav-pill .brand{flex:0 0 auto}` +
  `body.nav-modern header.nav-pill nav{margin-top:0;margin-left:auto;display:flex;align-items:center;gap:2px}` +
  `body.nav-modern header.nav-pill nav a{padding:7px 11px;border-radius:999px;color:${fg}}` +
  `body.nav-modern header.nav-pill nav a:hover{background:${rgba(accent, 0.12)}}` +
  `body.nav-modern header.nav-pill nav a.active{background:${accent};color:#fff}` +
  `body.nav-modern header.nav-pill .nav-search{flex:0 0 auto;margin-left:4px;padding:7px 12px;border:1px solid ${border};border-radius:999px;background:transparent;color:${muted};font:inherit;font-size:13px;cursor:pointer;min-height:0}` +
  `body.nav-modern .tabbar{display:none}` +
  `@media (min-width:641px){body.nav-modern main{padding-top:88px}}` +
  `@media (max-width:640px){body.nav-modern header.nav-pill{position:static;transform:none;max-width:none;margin:0;border:0;border-bottom:1px solid ${border};border-radius:0;box-shadow:none;backdrop-filter:none;-webkit-backdrop-filter:none;background:${card};padding:10px 12px}body.nav-modern header.nav-pill nav,body.nav-modern header.nav-pill .nav-search{display:none}body.nav-modern{padding-bottom:92px}body.nav-modern .tabbar{position:fixed;left:12px;right:12px;bottom:calc(12px + env(safe-area-inset-bottom));z-index:60;display:flex;background:${rgba(card, 0.42)};background-image:linear-gradient(180deg,rgba(255,255,255,.14),rgba(255,255,255,0) 50%);backdrop-filter:blur(28px) saturate(1.8) brightness(1.06);-webkit-backdrop-filter:blur(28px) saturate(1.8) brightness(1.06);backdrop-filter:url(#liquid-glass) blur(14px) saturate(1.8) brightness(1.06);-webkit-backdrop-filter:url(#liquid-glass) blur(14px) saturate(1.8) brightness(1.06);border:1px solid ${border};border-radius:999px;padding:6px 8px;box-shadow:0 8px 28px rgba(0,0,0,.22),inset 0 1px 0 rgba(255,255,255,.35),inset 0 -1px 0 rgba(255,255,255,.07)}body.nav-modern .tabbar::before{content:"";position:absolute;left:50%;top:-14px;width:74px;height:74px;margin-left:-37px;border-radius:50%;background:${rgba(card, 0.42)};background-image:linear-gradient(180deg,rgba(255,255,255,.16),rgba(255,255,255,0) 55%);backdrop-filter:blur(20px) saturate(1.6);-webkit-backdrop-filter:blur(20px) saturate(1.6);border:1px solid ${border};box-shadow:inset 0 1px 0 rgba(255,255,255,.32);z-index:0;pointer-events:none}body.nav-modern .tabbar::after{content:"";position:absolute;left:20px;right:20px;top:0;height:1px;border-radius:999px;background:linear-gradient(90deg,transparent,rgba(255,110,110,.45),rgba(255,210,110,.45),rgba(110,255,170,.45),rgba(110,170,255,.45),rgba(190,130,255,.45),transparent);pointer-events:none;z-index:1}body.nav-modern .tabbar a,body.nav-modern .tabbar button{position:relative;z-index:1;flex:1;display:flex;flex-direction:column;align-items:center;gap:2px;padding:4px 0 2px;background:none;border:0;color:${muted};font:inherit;font-size:11px;font-weight:600;text-decoration:none;cursor:pointer;min-height:0}body.nav-modern .tabbar a svg,body.nav-modern .tabbar button svg{width:22px;height:22px}body.nav-modern .tabbar a.active,body.nav-modern .tabbar button.active{color:${accent}}body.nav-modern .tabbar button[data-palette-open]{flex:0 0 52px;width:52px;height:52px;margin:0 2px;padding:0;border-radius:50%;background:${rgba(card, 0.32)};background-image:linear-gradient(180deg,rgba(255,255,255,.22),rgba(255,255,255,0) 55%);backdrop-filter:blur(20px) saturate(1.8) brightness(1.08);-webkit-backdrop-filter:blur(20px) saturate(1.8) brightness(1.08);backdrop-filter:url(#liquid-glass) blur(10px) saturate(1.8) brightness(1.08);-webkit-backdrop-filter:url(#liquid-glass) blur(10px) saturate(1.8) brightness(1.08);border:1px solid rgba(255,255,255,.4);color:${fg};transform:translateY(-18px);box-shadow:0 8px 20px rgba(0,0,0,.3),inset 0 1px 0 rgba(255,255,255,.45),inset 0 -1px 0 rgba(255,255,255,.12)}body.nav-modern .tabbar button[data-palette-open] span{display:none}body.nav-modern .tabbar button[data-palette-open] svg{width:24px;height:24px}body.nav-modern .fab{bottom:96px}}` +
  `.palette{position:fixed;inset:0;z-index:100;display:flex;justify-content:center;align-items:flex-start;padding:14vh 14px 14px}` +
  `.palette[hidden]{display:none}` +
  `.palette-backdrop{position:absolute;inset:0;background:rgba(0,0,0,.5)}` +
  `.palette-panel{position:relative;width:100%;max-width:520px;background:${card};border:1px solid ${border};border-radius:14px;box-shadow:0 18px 50px rgba(0,0,0,.3);overflow:hidden}` +
  `.palette-panel input{width:100%;margin:0;padding:14px 16px;border:0;border-bottom:1px solid ${border};border-radius:0;background:transparent;font-size:16px}` +
  `.palette-list{max-height:320px;overflow-y:auto;padding:6px}` +
  `.palette-list a{display:flex;align-items:center;gap:10px;padding:9px 10px;border-radius:8px;color:${fg};text-decoration:none;font-size:14.5px}` +
  `.palette-list a.sel{background:${rgba(accent, 0.14)}}` +
  `.palette-list a .k{margin-left:auto;font-size:11px;color:${muted}}` +
  `.palette-hint{padding:8px 14px;border-top:1px solid ${border};color:${muted};font-size:12px}`;
}
const NAV_ICONS = {
  home: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.5V21h14V9.5"/></svg>',
  user: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="8" r="4"/><path d="M4 21c1.5-4 5-5.5 8-5.5s6.5 1.5 8 5.5"/></svg>',
  search: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>',
  pulse: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12h4l3 8 4-16 3 8h4"/></svg>',
  gear: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.87-.34 1.7 1.7 0 0 0-1 1.55V21a2 2 0 1 1-4 0v-.09a1.7 1.7 0 0 0-1-1.55 1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.7 1.7 0 0 0 4.6 15a1.7 1.7 0 0 0-1.55-1H3a2 2 0 1 1 0-4h.09A1.7 1.7 0 0 0 4.6 9a1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.7 1.7 0 0 0 9 4.6a1.7 1.7 0 0 0 1-1.55V3a2 2 0 1 1 4 0v.09a1.7 1.7 0 0 0 1 1.55 1.7 1.7 0 0 0 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.7 1.7 0 0 0 19.4 9c.14.31.22.65.22 1a1.7 1.7 0 0 0 1.55 1H21a2 2 0 1 1 0 4h-.09a1.7 1.7 0 0 0-1.51 1Z"/></svg>',
};
function navPillHtml(brandHtml) {
  return `<header class="nav-pill">${brandHtml}<nav><a href="/" data-nav="/">Beranda</a><a href="/bio" data-nav="/bio">Bio</a><a href="/uptime" data-nav="/uptime">Uptime</a><a href="/akun" data-nav="/akun">Akun</a></nav><button type="button" class="nav-search" data-palette-open>Cari ⌘K</button></header>`;
}
function navTabbarPaletteHtml() {
  return `<svg width="0" height="0" style="position:absolute" aria-hidden="true"><defs><filter id="liquid-glass" x="-5%" y="-5%" width="110%" height="110%" color-interpolation-filters="sRGB"><feTurbulence type="fractalNoise" baseFrequency="0.012 0.02" numOctaves="2" seed="7" result="n"/><feDisplacementMap in="SourceGraphic" in2="n" scale="14" xChannelSelector="R" yChannelSelector="G"/></filter></defs></svg>` +
  `<nav class="tabbar" aria-label="Navigasi bawah"><a href="/" data-tab="/">${NAV_ICONS.home}<span>Beranda</span></a><a href="/bio" data-tab="/bio">${NAV_ICONS.user}<span>Bio</span></a><button type="button" data-palette-open aria-label="Cari">${NAV_ICONS.search}<span>Cari</span></button><a href="/uptime" data-tab="/uptime">${NAV_ICONS.pulse}<span>Uptime</span></a><a href="/akun" data-tab="/akun">${NAV_ICONS.gear}<span>Akun</span></a></nav>` +
  `<div class="palette" id="palette" hidden><div class="palette-backdrop" data-palette-close></div><div class="palette-panel" role="dialog" aria-label="Pencarian"><input id="palette-input" type="text" placeholder="Cari halaman atau postingan…" autocomplete="off"><div class="palette-list" id="palette-list"></div><div class="palette-hint">↑↓ pilih · Enter buka · Esc tutup</div></div></div>`;
}
// Palette: daftar halaman statis + 20 postingan terbaru dari /api/nav-posts
// (diambil malas saat palette pertama dibuka — tidak menambah query D1
// di pemuatan halaman biasa). Navigasi keyboard: ↑↓, Enter, Esc.
const navModernScript = `<script>(function(){try{var pill=document.querySelector('header.nav-pill');function onScroll(){if(!pill)return;if(window.scrollY>24){pill.classList.add('scrolled')}else{pill.classList.remove('scrolled')}}window.addEventListener('scroll',onScroll,{passive:true});onScroll();var path=window.location.pathname;function markActive(sel,attr){document.querySelectorAll(sel).forEach(function(el){var key=el.getAttribute(attr)||'';var on=key==='/'?(path==='/'||path.indexOf('/post/')===0||path.indexOf('/tag/')===0):(path===key||path.indexOf(key+'/')===0);if(on){el.classList.add('active')}})}markActive('header.nav-pill nav a','data-nav');markActive('.tabbar a','data-tab');var pal=document.getElementById('palette');var input=document.getElementById('palette-input');var list=document.getElementById('palette-list');var pages=[{t:'Beranda',h:'/',k:'Halaman'},{t:'Bio',h:'/bio',k:'Halaman'},{t:'Uptime',h:'/uptime',k:'Halaman'},{t:'Akun',h:'/akun',k:'Halaman'}];var posts=null;var postsLoading=false;var items=[];var sel=0;function esc(s){return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;')}function render(){var q=(input.value||'').trim().toLowerCase();var shown=items.filter(function(it){return !q||it.t.toLowerCase().indexOf(q)>-1});shown=shown.slice(0,10);if(sel>=shown.length){sel=0}var html=shown.map(function(it,i){return '<a href="'+it.h+'" class="'+(i===sel?'sel':'')+'"><span>'+esc(it.t)+'</span><span class="k">'+esc(it.k)+'</span></a>'}).join('')||'<a href="/" class="sel"><span>Tidak ada hasil</span><span class="k"></span></a>';if(postsLoading){var sk='';for(var i=0;i<5;i++){sk+='<div class="cms-skel" style="height:38px;margin:6px" aria-hidden="true"></div>'}html+=sk}list.innerHTML=html;list._shown=shown}function openPal(){if(!pal)return;pal.hidden=false;if(posts===null){posts=[];postsLoading=true;fetch('/api/nav-posts').then(function(r){return r.json()}).then(function(d){posts=(d.posts||[]).map(function(p){return {t:p.title,h:'/post/'+p.slug,k:'Postingan'}});postsLoading=false;items=pages.concat(posts);render()}).catch(function(){postsLoading=false;render()})}items=pages.concat(posts||[]);sel=0;render();setTimeout(function(){input.focus()},0)}function closePal(){if(!pal)return;pal.hidden=true}document.querySelectorAll('[data-palette-open]').forEach(function(b){b.addEventListener('click',openPal)});document.querySelectorAll('[data-palette-close]').forEach(function(b){b.addEventListener('click',closePal)});document.addEventListener('keydown',function(e){if((e.ctrlKey||e.metaKey)&&String(e.key).toLowerCase()==='k'){e.preventDefault();if(pal&&pal.hidden){openPal()}else{closePal()}return}if(e.key==='Escape'){closePal()}});if(input){input.addEventListener('input',function(){sel=0;render()});input.addEventListener('keydown',function(e){var shown=list._shown||[];if(e.key==='ArrowDown'){e.preventDefault();sel=Math.min(sel+1,shown.length-1);render()}else if(e.key==='ArrowUp'){e.preventDefault();sel=Math.max(sel-1,0);render()}else if(e.key==='Enter'){e.preventDefault();var it=shown[sel];if(it){if(window.__cmsNavStart){try{sessionStorage.setItem('cmsNavProg','1')}catch(err){}window.__cmsNavStart()}window.location.href=it.h}}})}if(list){list.addEventListener('click',function(){closePal()})}}catch(e){}})();<\/script>`;
// Google AdSense: satu setting (adsense_client) mengendalikan ketiganya —
// script + meta verifikasi di <head> halaman publik, dan baris ads.txt
// (route di worker.js). ID tidak valid = tidak ada yang disisipkan.
export function adsenseHead(client) {
  const c = typeof client === 'string' ? client.trim() : '';
  if (!/^ca-pub-\d+$/.test(c)) return '';
  return `<meta name="google-adsense-account" content="${c}"><script async src="https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=${c}" crossorigin="anonymous"></script>`;
}
// 17 Nov 2026 — Favicon + logo OG situs (H hijau + mahkota emas, file
// master WebP dikonversi ke PNG, di-host di ImgBB seperti gambar artikel).
// Facebook/WhatsApp/Telegram butuh URL absolut PNG/JPG untuk og:image.
const SITE_FAVICON_16 = 'https://i.ibb.co/LyL3Tt3/favicon-16.png';
const SITE_FAVICON_32 = 'https://i.ibb.co/Mxj5MjDD/favicon-32.png';
const SITE_APPLE_TOUCH_ICON = 'https://raw.githubusercontent.com/hozin-king/hozin-cms/main/public/logo/apple-touch-180.png';
// 24 Nov 2026 — og:image DIPINDAH dari ImgBB ke repo sendiri
// (public/logo/og-image-1200x630.png, file yang sama persis, md5 cocok).
// Alasan: WhatsApp menampilkan preview tanpa gambar (cache crawler +
// host pihak ketiga); gambar dari domain/repo sendiri paling andal
// diambil crawler. URL ImgBB lama: https://i.ibb.co/PsWLn47z/og-logo-1200x630.png
const SITE_OG_LOGO = 'https://raw.githubusercontent.com/hozin-king/hozin-cms/main/public/logo/og-image-1200x630.png';
// Deskripsi default situs (24 Nov 2026): dipakai halaman tanpa deskripsi
// sendiri (mis. Beranda) — tanpanya WhatsApp hanya menampilkan judul +
// domain, tanpa baris deskripsi.
const SITE_DEFAULT_DESC = 'Blog Hozin King — tutorial Android, mod game, dan proyek aplikasi, ditulis langsung oleh pemiliknya.';
// Logo baru (18 Nov 2026) — isi URL PNG hasil upload ke ImgBB setelah
// varian logo dipilih. Kosong = tag ukuran itu tidak dirender (fallback
// ke 16/32 lama). 48px adalah ukuran rekomendasi Google Search.
const SITE_FAVICON_48 = 'https://raw.githubusercontent.com/hozin-king/hozin-cms/main/public/logo/icon-48.png';
const SITE_FAVICON_96 = 'https://raw.githubusercontent.com/hozin-king/hozin-cms/main/public/logo/icon-96.png';
const SITE_FAVICON_144 = '';
const SITE_FAVICON_192 = 'https://raw.githubusercontent.com/hozin-king/hozin-cms/main/public/logo/icon-192.png';
// Mark SVG logo baru untuk header — tempel isi file logo-*-icon.svg
// varian terpilih (satu baris). Kosong = kembali ke huruf pertama judul.
const SITE_LOGO_MARK_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 240"><defs><linearGradient id="aGreen" gradientUnits="userSpaceOnUse" x1="0" y1="24" x2="0" y2="208"><stop offset="0" stop-color="#2BFF8F"/><stop offset="1" stop-color="#00A651"/></linearGradient><linearGradient id="aGold" gradientUnits="userSpaceOnUse" x1="0" y1="24" x2="0" y2="208"><stop offset="0" stop-color="#FFD34D"/><stop offset="1" stop-color="#F59E0B"/></linearGradient><radialGradient id="aGlow"><stop offset="0" stop-color="#00E676" stop-opacity="0.55"/><stop offset="1" stop-color="#00E676" stop-opacity="0"/></radialGradient><linearGradient id="aShine" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#fff" stop-opacity="0"/><stop offset="0.5" stop-color="#fff" stop-opacity="0.55"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></linearGradient></defs><defs><linearGradient id="bGreen" gradientUnits="userSpaceOnUse" x1="0" y1="24" x2="0" y2="208"><stop offset="0" stop-color="#2BFF8F"/><stop offset="1" stop-color="#00A651"/></linearGradient><linearGradient id="bGold" gradientUnits="userSpaceOnUse" x1="0" y1="24" x2="0" y2="208"><stop offset="0" stop-color="#FFD34D"/><stop offset="1" stop-color="#F59E0B"/></linearGradient><radialGradient id="bGlow"><stop offset="0" stop-color="#F5B301" stop-opacity="0.55"/><stop offset="1" stop-color="#F5B301" stop-opacity="0"/></radialGradient><linearGradient id="bShine" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#fff" stop-opacity="0"/><stop offset="0.5" stop-color="#fff" stop-opacity="0.55"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></linearGradient></defs><clipPath id="abClip"><path d="M120,16 L198,44 L198,126 C198,176 164,210 120,228 C76,210 44,176 44,126 L44,44 Z"/></clipPath><path d="M120,16 L198,44 L198,126 C198,176 164,210 120,228 C76,210 44,176 44,126 L44,44 Z" fill="#141a22" stroke="url(#bGold)" stroke-width="7"  stroke-linejoin="round"/><path d="M120,30 L186,54 L186,126 C186,168 158,196 120,212 C82,196 56,168 56,126 L56,54 Z" fill="none" stroke="#2A3442" stroke-width="2"/><g transform="translate(33.6 38.9) scale(0.72)"><g transform="translate(0 0)"><polygon points="80,58 90,30 103,55" fill="url(#aGold)"/><polygon points="106,58 120,24 134,58" fill="url(#aGold)"/><polygon points="137,55 150,30 160,58" fill="url(#aGold)"/><polygon points="80,58 160,58 156,72 84,72" fill="url(#aGold)"/><polygon points="96,61 100,65 96,69 92,65" fill="#B45309"/><polygon points="120,61 124,65 120,69 116,65" fill="#B45309"/><polygon points="144,61 148,65 144,69 140,65" fill="#B45309"/></g><polygon points="52,76 94,76 86,88 86,192 94,204 52,204 60,192 60,88" fill="url(#aGreen)"/><polygon points="146,76 188,76 180,88 180,192 188,204 146,204 154,192 154,88" fill="url(#aGreen)"/><rect x="86" y="128" width="68" height="22" fill="url(#aGreen)"/></g><g clip-path="url(#abClip)"><rect x="-140" y="10" width="70" height="220" fill="url(#aShine)"></rect></g></svg>';
// Bar progres navigasi (3 Des 2026 — daftar/detail post + semua halaman):
// klik tautan internal / submit form navigasi -> bar tipis di atas halaman
// jalan cepat di awal, melambat di 90%; halaman baru menyelesaikan ke 100%
// lewat penanda sessionStorage. Hormati prefers-reduced-motion. Sekali
// jalan per halaman (penanda window.__cmsNavProg). Juga menghentikan
// shimmer sampul post (.post-cover) begitu gambar selesai dimuat/gagal.
const navProgressScript = `<script>(function(){if(window.__cmsNavProg)return;window.__cmsNavProg=1;var bar=document.getElementById('cmsNavProg');if(!bar)return;var fill=bar.querySelector('.cms-nav-progress-bar');var reduce=false;try{reduce=window.matchMedia&&window.matchMedia('(prefers-reduced-motion: reduce)').matches}catch(e){}var p=0,timer=null;function paint(){if(fill){fill.style.width=Math.round(p)+'%'}}function tick(){p=p+(90-p)*0.08;if(p>89.5){p=89.5}paint()}function start(){if(bar.classList.contains('on')){return}p=0;bar.classList.add('on');paint();if(reduce){p=90;paint();return}if(timer){clearInterval(timer)}timer=setInterval(tick,100)}function done(){if(timer){clearInterval(timer);timer=null}p=100;paint();setTimeout(function(){bar.classList.remove('on');setTimeout(function(){p=0;paint()},350)},250)}window.__cmsNavStart=start;try{if(sessionStorage.getItem('cmsNavProg')==='1'){sessionStorage.removeItem('cmsNavProg');bar.classList.add('on');p=100;paint();setTimeout(function(){bar.classList.remove('on');setTimeout(function(){p=0;paint()},350)},250)}}catch(e){}window.addEventListener('pageshow',function(ev){if(ev.persisted){done()}});function isInternal(a){if(!a||!a.href){return false}if(a.target&&a.target!=='_self'){return false}if(a.hasAttribute('download')){return false}var u;try{u=new URL(a.href,window.location.href)}catch(err){return false}if(u.protocol!=='http:'&&u.protocol!=='https:'){return false}if(u.origin!==window.location.origin){return false}if(u.pathname===window.location.pathname&&u.search===window.location.search){return false}return true}document.addEventListener('click',function(e){if(e.defaultPrevented||e.button!==0||e.metaKey||e.ctrlKey||e.shiftKey||e.altKey){return}var a=(e.target&&e.target.closest)?e.target.closest('a'):null;if(!a||!isInternal(a)){return}try{sessionStorage.setItem('cmsNavProg','1')}catch(err){}start()});document.addEventListener('submit',function(e){var f=e.target;if(!f||!f.classList){return}if(f.target&&f.target!=='_self'){return}if(f.classList.contains('vote-form')||f.classList.contains('cms-comment-form')||f.classList.contains('cms-comment-edit')){return}if(f.id==='postForm'){return}try{sessionStorage.setItem('cmsNavProg','1')}catch(err){}start()});function settleCover(img){img.classList.add('cms-cover-done')}var covers=document.querySelectorAll('img.post-cover');for(var i=0;i<covers.length;i++){var im=covers[i];if(im.complete){settleCover(im)}else{im.addEventListener('load',function(){settleCover(this)});im.addEventListener('error',function(){settleCover(this)})}}})();<\/script>`;
function shell(css, def, siteTitle, pageTitle, content, siteAvatar, metaDesc = '', navbar = 'klasik', adsenseClient = '', metaImage = '', pageUrl = '', ogType = 'website') {
  // Escape di RENDER (bukan di caller): judul situs + judul halaman +
  // deskripsi di-escape di sini supaya caller yang lupa tidak membobol
  // <title>/meta/atribut. content tetap HTML (sudah disanitasi caller).
  const mark = esc(String(siteTitle || 'W').trim().charAt(0).toUpperCase() || 'W');
  siteTitle = esc(String(siteTitle ?? ''));
  pageTitle = esc(String(pageTitle ?? ''));
  const desc = metaDesc ? esc(String(metaDesc).slice(0, 155)) : esc(SITE_DEFAULT_DESC);
  const avatarHtml = siteAvatar ? `<img src="${siteAvatar}" alt="" style="width:26px;height:26px;flex:0 0 26px;margin-right:9px;border-radius:50%;object-fit:cover">` : '';
  const accent = def.accent;
  const markSvg = SITE_LOGO_MARK_SVG || `<svg viewBox="0 0 48 48" aria-hidden="true"><rect width="48" height="48" rx="11" fill="${accent}"/><text x="24" y="33" text-anchor="middle" font-size="26" font-weight="700" fill="#fff" font-family="Inter,system-ui,sans-serif">${mark}</text></svg>`;
  // og:image: gambar yang diteruskan caller, kalau tidak ada -> logo situs.
  // URL sudah divalidasi di renderPage (store.js); di sini dicek sekali lagi
  // supaya nilai yang lolos hanya https tanpa kutip/spasi.
  const ogImage = /^https:\/\/[^"'<\s]+$/.test(String(metaImage || '')) ? String(metaImage) : SITE_OG_LOGO;
  const canonical = /^https:\/\/[^"'<\s]+$/.test(String(pageUrl || '')) ? String(pageUrl) : '';
  // Ukuran gambar hanya diklaim untuk logo default (1200x630 PNG di repo);
  // gambar postingan dimensinya tidak diketahui, jadi jangan klaim.
  const isDefaultOg = ogImage === SITE_OG_LOGO;
  const ogImageSize = isDefaultOg ? `<meta property="og:image:width" content="1200"><meta property="og:image:height" content="630"><meta property="og:image:type" content="image/png"><meta property="og:image:alt" content="${pageTitle} — ${siteTitle}">` : '';
  // 26 Nov 2026 — hreflang self-referencing: situs hanya berbahasa
  // Indonesia, jadi tiap halaman menunjuk ke dirinya sendiri sebagai
  // id + x-default. Hanya tampil bila ada URL kanonis (sama seperti
  // og:url) — halaman error/akun tanpa pageUrl tetap bersih.
  const hreflangTags = canonical ? `<link rel="alternate" hreflang="id" href="${canonical}"><link rel="alternate" hreflang="x-default" href="${canonical}">` : '';
  const metaTags = `<meta property="og:title" content="${pageTitle} — ${siteTitle}"><meta property="og:type" content="${ogType === 'article' ? 'article' : 'website'}"><meta property="og:site_name" content="${siteTitle}"><meta property="og:locale" content="id_ID">${canonical ? `<meta property="og:url" content="${canonical}">` : ''}${hreflangTags}<meta name="description" content="${desc}"><meta property="og:description" content="${desc}"><meta property="og:image" content="${ogImage}">${ogImageSize}<meta name="twitter:card" content="summary_large_image"><meta name="twitter:title" content="${pageTitle} — ${siteTitle}"><meta name="twitter:description" content="${desc}"><meta name="twitter:image" content="${ogImage}">`;
  const faviconTags = `<link rel="icon" type="image/png" sizes="16x16" href="${SITE_FAVICON_16}"><link rel="icon" type="image/png" sizes="32x32" href="${SITE_FAVICON_32}">` +
    (SITE_FAVICON_48 ? `<link rel="icon" type="image/png" sizes="48x48" href="${SITE_FAVICON_48}">` : '') +
    (SITE_FAVICON_96 ? `<link rel="icon" type="image/png" sizes="96x96" href="${SITE_FAVICON_96}">` : '') +
    (SITE_FAVICON_144 ? `<link rel="icon" type="image/png" sizes="144x144" href="${SITE_FAVICON_144}">` : '') +
    (SITE_FAVICON_192 ? `<link rel="icon" type="image/png" sizes="192x192" href="${SITE_FAVICON_192}">` : '') +
    `<link rel="apple-touch-icon" href="${SITE_APPLE_TOUCH_ICON}">`;
  const modern = navbar === 'modern';
  const brandHtml = `<a class="brand" href="/">${avatarHtml || `<span class="mark">${markSvg}</span>`}${siteTitle}</a>`;
  const headerHtml = modern ? navPillHtml(brandHtml) : `<header>${brandHtml}<nav><a href="/">Beranda</a><a href="/akun">Akun</a></nav></header>`;
  const footerScript = `<script>(function(){try{var eyeDelay=-(Date.now() % 4000);document.querySelectorAll('.view-eye .eye-blink').forEach(function(el){el.style.animationDelay=eyeDelay+'ms';});var yr=document.getElementById('copyr');if(yr){var y=new Date().getFullYear();yr.textContent=y>2024?('2024–'+y):'2024'}}catch(e){}})();<\/script>`;
  // Tombol Salin di tiap blok kode (port dari live v44, v42 8 Nov 2026):
  // bungkus tiap <pre> jadi .codebox + tombol Salin (clipboard API +
  // fallback execCommand) + label bahasa.
  const codeBoxCss = `.codebox{position:relative}.codebox pre{padding-top:38px}.copy-btn{position:absolute;top:8px;right:8px;z-index:2;padding:6px 12px;border:0;border-radius:6px;background:${accent};color:#fff;font-weight:600;cursor:pointer;font-size:12.5px;min-height:0}.copy-btn.copied{background:#16a34a}.code-lang{position:absolute;top:9px;left:12px;z-index:2;font-size:11px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:${def.muted};font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;pointer-events:none}`;
  const copyScript = `<script>(function(){try{var NAMES={js:'JavaScript',javascript:'JavaScript',ts:'TypeScript',typescript:'TypeScript',kt:'Kotlin',kotlin:'Kotlin',java:'Java',cpp:'C++','c++':'C++',c:'C',py:'Python',python:'Python',sh:'Bash',bash:'Bash',shell:'Bash',html:'HTML',xml:'XML',css:'CSS',json:'JSON',sql:'SQL',go:'Go',rs:'Rust',rust:'Rust',rb:'Ruby',ruby:'Ruby',php:'PHP',swift:'Swift',dart:'Dart',lua:'Lua'};function detectLang(txt,cls){var m=/language-([\\w+-]+)/.exec(cls||'');if(m){var k=m[1].toLowerCase();return NAMES[k]||m[1];}var t=txt||'';if(/^\\s*javascript:/i.test(t))return 'JavaScript';if(/#include\\s*[<"][\\w.\\/]+[>"]/.test(t)||/\\bstd::/.test(t)||/\\bcout\\s*<</.test(t)||/\\bint\\s+main\\s*\\(/.test(t))return 'C++';if(/\\bpublic\\s+(static\\s+)?(class|void|int|String|final)\\b/.test(t)||/\\bSystem\\.out\\.println\\b/.test(t)||/import\\s+java\\./.test(t))return 'Java';if(/\\bfun\\s+\\w+\\s*\\(/.test(t)||/\\bval\\s+\\w+\\s*[=:]/.test(t)||/(^|\\n)\\s*println\\s*\\(/.test(t))return 'Kotlin';if(/(^|\\n)\\s*def\\s+\\w+\\s*\\(/.test(t)||(/\\bprint\\s*\\(/.test(t)&&/(^|\\n)[^\\n]*:\\s*$/.test(t)))return 'Python';if(/^\\s*#!/.test(t)||/(^|\\n)\\s*(sudo|apt|chmod|mkdir|cd)\\s+/.test(t))return 'Bash';if(/<!DOCTYPE\\s+html/i.test(t)||/<html[\\s>]/.test(t)||/<div[\\s>]/.test(t))return 'HTML';if(/\\b(SELECT|INSERT INTO|UPDATE|DELETE FROM|CREATE TABLE)\\b/i.test(t))return 'SQL';if(/\\bdocument\\.(createElement|querySelector|getElementById)\\b/.test(t)||/\\bconsole\\.(log|warn|error)\\b/.test(t)||/\\bfunction\\s+\\w+\\s*\\(/.test(t)||/=>/.test(t))return 'JavaScript';if(/^\\s*\\{[\\s\\S]*\\"\\w+\\"\\s*:/.test(t))return 'JSON';return 'Kode';}document.querySelectorAll('pre').forEach(function(pre){var box=document.createElement('div');box.className='codebox';pre.parentNode.insertBefore(box,pre);box.appendChild(pre);var code=pre.querySelector('code');var tag=document.createElement('span');tag.className='code-lang';tag.textContent=detectLang(pre.innerText||pre.textContent,code?code.className:'');box.appendChild(tag);var btn=document.createElement('button');btn.type='button';btn.className='copy-btn';btn.textContent='Salin';btn.addEventListener('click',function(){var txt=pre.innerText||pre.textContent;function done(){btn.textContent='Disalin \\u2713';btn.classList.add('copied');setTimeout(function(){btn.textContent='Salin';btn.classList.remove('copied')},1500)}function fallback(){var ta=document.createElement('textarea');ta.value=txt;ta.style.position='fixed';ta.style.opacity='0';document.body.appendChild(ta);ta.select();try{document.execCommand('copy');done()}catch(e){}document.body.removeChild(ta)}if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(txt).then(done,function(){fallback()})}else{fallback()}});box.appendChild(btn)})}catch(e){}})();<\/script>`;
  return `<!doctype html><html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${pageTitle} — ${siteTitle}</title>${faviconTags}${metaTags}${adsenseHead(adsenseClient)}<style>${css}${modern ? navModernCss(def) : ''}${codeBoxCss}</style></head><body${modern ? ' class="nav-modern"' : ''}><div class="cms-nav-progress" id="cmsNavProg" aria-hidden="true"><span class="cms-nav-progress-bar"></span></div>${headerHtml}<main>${content}</main><footer><p>© <span id="copyr">2024–2026</span> ${siteTitle} · <a href="/uptime">Uptime</a> · <a href="/privasi">Privasi</a> · <a href="/tentang">Tentang</a> · <a href="/kontak">Kontak</a></p></footer>${modern ? navTabbarPaletteHtml() + navModernScript : ''}${navProgressScript}${footerScript}${copyScript}</body></html>`;
}
const themeDefs = {
  terang: { name: 'Terang', bg: '#f8f9fa', fg: '#1a1a1a', card: '#fff', muted: '#5f6b7a', accent: '#2563eb', border: '#e5e7eb', font: 'Inter,system-ui,-apple-system,Segoe UI,Roboto,sans-serif', radius: 10, maxWidth: 720 },
  gelap: { name: 'Gelap', bg: '#05070d', fg: '#e7e9ea', card: '#1a1f26', muted: '#8b98a5', accent: '#3b82f6', border: '#2f3336', font: 'Inter,system-ui,-apple-system,Segoe UI,Roboto,sans-serif', radius: 10, maxWidth: 720 },
  majalah: { name: 'Majalah', bg: '#faf8f5', fg: '#1c1917', card: '#fff', muted: '#78716c', accent: '#1d4ed8', border: '#e7e5e4', font: 'Georgia,"Times New Roman",serif', radius: 8, maxWidth: 760 },
  minimal: { name: 'Minimal', bg: '#fff', fg: '#171717', card: '#fff', muted: '#737373', accent: '#171717', border: '#e5e5e5', font: 'Inter,system-ui,-apple-system,Segoe UI,Roboto,sans-serif', radius: 6, maxWidth: 680 },
};
export const themes = Object.fromEntries(Object.entries(themeDefs).map(([id, def]) => [id, {
  name: def.name,
  render: ({ siteTitle, pageTitle, content, siteAvatar, metaDesc, navbar, adsenseClient, metaImage, pageUrl, ogType }) => shell(baseCss(def), def, siteTitle, pageTitle, content, siteAvatar, metaDesc, navbar, adsenseClient, metaImage, pageUrl, ogType),
}]));
