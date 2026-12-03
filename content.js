// Content WorkerCMS — visibilitas post, kartu post, dan pohon komentar.
import { esc, stripTags, parseTags, tagSlug } from './util.js';
import { maskDirtyWords } from './plugins.js';

// Visibilitas post: 'public' (beranda + link), 'private' (hanya admin),
// 'unlisted' (tidak di beranda, bisa dibuka siapa pun yang tahu link),
// 'password' (link + password, isi TIDAK dimuat sama sekali sebelum kunci
// dibuka — lihat rute detail: metadata dulu, body hanya diambil setelah
// lolos). Terjadwal = publish_at di masa depan: beranda + pengunjung belum
// bisa melihat, admin bisa pratinjau. Tidak butuh cron: tiap request
// membandingkan publish_at dengan waktu sekarang, jadi begitu waktunya
// lewat, post otomatis tampil.
export function isScheduled(post, nowIso) {
  return post.publish_at && String(post.publish_at) > nowIso;
}
export function visibilityLabel(post, nowIso) {
  if (isScheduled(post, nowIso)) return 'Terjadwal';
  if (post.visibility === 'private') return 'Private';
  if (post.visibility === 'unlisted') return 'Link saja';
  if (post.visibility === 'password') return 'Password';
  return 'Publik';
}

// Slot iklan manual (bukan AdSense): hanya tampil bila gambar + link diisi
// di Pengaturan. Tidak ada script pihak ketiga, jadi tidak memperlambat
// halaman. Kosong = tidak tampil sama sekali, tidak ada kotak kosong.
export function adBanner(adImage, adLink, adText, adsenseClient = '', adsenseSlot = '') {
  const img = typeof adImage === 'string' && adImage.startsWith('https://') ? adImage : '';
  const link = typeof adLink === 'string' && adLink.startsWith('https://') ? adLink : '';
  const manual = (img && link) ? `<div class="card" style="text-align:center"><p class="meta">Iklan</p><a href="${esc(link)}" target="_blank" rel="sponsored noopener"><img src="${esc(img)}" alt="${esc(adText || 'Iklan')}" loading="lazy" style="max-width:100%;height:auto;border-radius:12px"></a>${adText ? `<p>${esc(adText)}</p>` : ''}</div>` : '';
  // AdSense: hanya bila client valid (ca-pub-angka). Slot kosong = unit auto.
  // Iklan AdSense baru tampil setelah Google menyetujui situs; sebelum itu
  // slot ini bisa kosong — itu perilaku AdSense, bukan bug CMS. Kotak unit
  // MULAI tersembunyi (display:none) dan HANYA ditampilkan bila AdSense
  // melaporkan unit terisi (data-ad-status="filled"), jadi tidak ada kedipan
  // kotak "Iklan" kosong di tiap fresh load. Tanpa timeout.
  const client = typeof adsenseClient === 'string' && /^ca-pub-\d+$/.test(adsenseClient.trim()) ? adsenseClient.trim() : '';
  const slot = typeof adsenseSlot === 'string' && /^\d+$/.test(adsenseSlot.trim()) ? adsenseSlot.trim() : '';
  if (!client) return manual;
  const adsense = `<div class="card adsense-box" style="text-align:center;display:none"><p class="meta">Iklan</p><script async src="https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=${esc(client)}" crossorigin="anonymous"></script><ins class="adsbygoogle" style="display:block" data-ad-client="${esc(client)}"${slot ? ` data-ad-slot="${esc(slot)}"` : ''} data-ad-format="auto" data-full-width-responsive="true"></ins><script>(adsbygoogle = window.adsbygoogle || []).push({});</script><script>(function(){function show(ins){var box=ins.closest('.adsense-box');if(box)box.style.display='';}function hide(ins){var box=ins.closest('.adsense-box');if(box)box.style.display='none';}document.querySelectorAll('.adsense-box ins.adsbygoogle').forEach(function(ins){var s=ins.getAttribute('data-ad-status');if(s==='filled')return show(ins);if(s==='unfilled')return hide(ins);new MutationObserver(function(m){m.forEach(function(x){if(x.attributeName==='data-ad-status'){var v=ins.getAttribute('data-ad-status');if(v==='filled')show(ins);else if(v==='unfilled')hide(ins);}});}).observe(ins,{attributes:true,attributeFilter:['data-ad-status']});});})();</script></div>`;
  return adsense + manual;
}


// Ikon mata kreatif (bukan emoji): SVG mata dengan iris biru-ungu, pupil,
// dan titik cahaya. Animasi kedip diatur .eye-blink (4 detik, CSS di themes.js);
// sinkronisasi fase dilakukan footer script di themes.js dari jam dinding
// (Date.now() % 4000), jadi semua penonton yang jam HP-nya benar (NTP)
// melihat kedip pada detik yang sama, bukan kedip acak per halaman.
export function viewEye(views) {
  return '<span class="view-eye" aria-label="Dilihat"><svg viewBox="0 0 32 28" fill="none" aria-hidden="true"><g class="eye-blink"><path d="M2 14 Q16 2 30 14 Q16 26 2 14 Z" fill="#ffffff" stroke="#3b82f6" stroke-width="1.5"/><circle cx="16" cy="14" r="7" fill="#3b82f6"/><circle cx="16" cy="14" r="3.5" fill="#0b1220"/><circle cx="18" cy="11.5" r="1.3" fill="#ffffff"/></g></svg></span> ' + views;
}

// Tag: tampil sebagai link ke arsip /tag/<slug>. Nama tag selalu di-escape,
// slug selalu lewat tagSlug, jadi tag berisi markup tidak bisa jadi HTML.
export function tagLinks(post) {
  const tags = parseTags(post.tags || '');
  if (!tags.length) return '';
  return 'Tag: ' + tags.map(t => `<a href="/tag/${esc(tagSlug(t))}">${esc(t)}</a>`).join(', ');
}

export function postCard(post, plugins, isAdmin = false) {
  const meta = plugins.map(p => p.postMeta ? p.postMeta(post) : '').join('');
  // Cuplikan selalu dari teks polos (tag HTML post dibuang), jadi cuplikan
  // tidak pernah membocorkan markup. Jumlah tayang hanya logo mata + angka,
  // tanpa kata "dilihat" — sesuai permintaan pemilik.
  // Sampul: gambar pertama di isi post (hanya http/https, di-escape).
  // Kalau tidak ada gambar, kartu tetap teks saja — tidak ada kotak kosong.
  const plain = stripTags(post.body || '');
  const views = Number(post.views) || 0;
  const imgMatch = String(post.body || '').match(/<img[^>]+src=["'](https?:[^"'\s>]+)["']/i);
  const cover = imgMatch
    ? `<a href="/post/${esc(post.slug)}"><img class="post-cover" src="${esc(imgMatch[1])}" alt="" loading="lazy"></a>`
    : '';
  const editLink = isAdmin
    ? ` · <a href="/kendali/posts/edit?id=${esc(post.id)}">Edit</a>`
    : '';
  const tags = tagLinks(post);
  return `<article class="card">${cover}<h2><a href="/post/${esc(post.slug)}">${esc(post.title)}</a></h2><p class="meta">${esc(post.category)} · ${esc(String(post.created_at || '').slice(0, 10))} · ${viewEye(views)}${meta}</p>${tags ? `<p class="meta">${tags}</p>` : ''}<p>${esc(plain.slice(0, 200))}${plain.length > 200 ? '…' : ''}</p><p><a class="read-more" href="/post/${esc(post.slug)}">Selengkapnya →</a>${editLink}</p></article>`;
}

// Pohon komentar: balasan menempel di bawah induknya, indent dibatasi
// supaya tidak bergeser terlalu jauh di layar HP.
export function renderCommentsTree(comments, votes, myVotes, csrfField, canReply, postSlug, maskDirty = false, viewer = {}) {
  const byParent = new Map();
  for (const c of comments) {
    const key = c.parent_id ? String(c.parent_id) : 'root';
    if (!byParent.has(key)) byParent.set(key, []);
    byParent.get(key).push(c);
  }
  const renderOne = (c, depth) => {
    const v = votes.get(c.id) || { like: 0, dislike: 0 };
    const mine = myVotes.get(c.id) || 0;
    const indent = Math.min(depth, 3) * 18;
    const replyForm = canReply
      ? `<form method="post" action="/post/${esc(postSlug)}/comment" class="cms-comment-form" data-commenter="${viewer.isAdmin ? 'Admin' : esc(viewer.username || '')}" data-is-admin="${viewer.isAdmin ? '1' : '0'}" style="margin-top:8px"><input type="hidden" name="csrf" value="${csrfField}"><input type="hidden" name="parent_id" value="${c.id}"><textarea name="text" maxlength="2000" placeholder="Balas ${esc(c.name)}…" required></textarea><button type="submit">Balas</button></form>`
      : '';
    // Ikon vote buatan sendiri (SVG, bukan emoji): jempol atas/bawah gaya
    // YouTube — angka Suka tampil, angka Tidak Suka DISEMBUNYIKAN (tetap
    // tercatat di database dan tombolnya tetap bisa dipakai).
    const thumbUp = '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" style="vertical-align:-3px"><path d="M1 21h4V9H1v12zM23 10c0-1.1-.9-2-2-2h-6.31l.95-4.57.03-.32c0-.41-.17-.79-.44-1.06L14.17 1 7.59 7.59C7.22 7.95 7 8.45 7 9v10c0 1.1.9 2 2 2h9c.83 0 1.54-.5 1.84-1.22l3.02-7.05c.09-.23.14-.47.14-.73v-2z"/></svg>';
    const thumbDown = '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" style="vertical-align:-3px"><g transform="translate(0,24) scale(1,-1)"><path d="M1 21h4V9H1v12zM23 10c0-1.1-.9-2-2-2h-6.31l.95-4.57.03-.32c0-.41-.17-.79-.44-1.06L14.17 1 7.59 7.59C7.22 7.95 7 8.45 7 9v10c0 1.1.9 2 2 2h9c.83 0 1.54-.5 1.84-1.22l3.02-7.05c.09-.23.14-.47.14-.73v-2z"/></g></svg>';
    const voteForms = canReply
      ? `<form method="post" action="/post/${esc(postSlug)}/comment/vote" class="vote-form" style="display:inline"><input type="hidden" name="csrf" value="${csrfField}"><input type="hidden" name="comment_id" value="${c.id}"><input type="hidden" name="vote" value="1"><button type="submit" data-vote="like" data-count="${v.like}" aria-label="Suka" aria-pressed="${mine === 1}">${thumbUp} <span>${v.like}</span></button></form> <form method="post" action="/post/${esc(postSlug)}/comment/vote" class="vote-form" style="display:inline"><input type="hidden" name="csrf" value="${csrfField}"><input type="hidden" name="comment_id" value="${c.id}"><input type="hidden" name="vote" value="-1"><button type="submit" data-vote="dislike" aria-label="Tidak suka" aria-pressed="${mine === -1}">${thumbDown}</button></form>`
      : `<span>${thumbUp} ${v.like} · ${thumbDown}</span>`;
    const kids = (byParent.get(String(c.id)) || []).map(k => renderOne(k, depth + 1)).join('');
    const displayText = maskDirty ? maskDirtyWords(c.text) : c.text;
    const pinLabel = Number(c.pinned) === 1 ? '<p><b>📌 Disematkan</b></p>' : '';
    // Edit + hapus langsung dari halaman post, sesuai peran:
    // - Admin: komentar siapa pun (peran tertinggi).
    // - Komentator: hanya komentarnya sendiri.
    // - Pengunjung / komentator lain: tidak ada tombolnya sama sekali.
    // Edit komentator kembali pending; edit admin langsung tampil.
    const canManage = Boolean(viewer.isAdmin || (viewer.username && c.name === viewer.username));
    const editForm = canManage
      ? `<details><summary>Edit komentar</summary><form method="post" action="/post/${esc(postSlug)}/comment/edit" class="cms-comment-edit" data-is-admin="${viewer.isAdmin ? '1' : '0'}"><input type="hidden" name="csrf" value="${csrfField}"><input type="hidden" name="comment_id" value="${c.id}"><textarea name="text" maxlength="2000" required>${esc(c.text)}</textarea><button type="submit">Simpan Edit</button></form>${viewer.isAdmin ? '' : '<p>Komentar yang diedit kembali menunggu persetujuan admin.</p>'}</details>`
      : '';
    const deleteForm = canManage
      ? `<details><summary>Hapus komentar</summary><form method="post" action="/post/${esc(postSlug)}/comment/delete"><input type="hidden" name="csrf" value="${csrfField}"><input type="hidden" name="comment_id" value="${c.id}"><p>Komentar ini akan dihapus permanen.</p><button type="submit">Hapus Permanen</button></form></details>`
      : '';
    // (v82) anchor stabil per komentar: id="comment-<id>" untuk teleport dari panel admin.
    return `<div class="card" id="comment-${c.id}" style="margin-left:${indent}px">${pinLabel}<p><b>${esc(c.name)}</b></p><p class="cms-comment-text">${esc(displayText)}</p><p>${voteForms}</p>${editForm}${deleteForm}${replyForm}${kids}</div>`;
  };
  // Komentar yang induknya sudah dihapus diperlakukan sebagai komentar utama,
  // supaya tidak hilang diam-diam.
  const roots = [...(byParent.get('root') || [])];
  for (const c of comments) {
    if (c.parent_id && !comments.some(p => p.id === c.parent_id) && !roots.includes(c)) roots.push(c);
  }
  // Disematkan dulu (ala YouTube: 1 per post, paling atas), lalu terlama dulu.
  roots.sort((a, b) => (Number(b.pinned || 0) - Number(a.pinned || 0)) || String(a.created_at || '').localeCompare(String(b.created_at || '')));
  // Vote TANPA reload + Optimistic UI: angka + state tombol langsung berubah
  // saat diklik (0ms), fetch jalan di belakang; angka server jadi sumber
  // kebenaran saat respons tiba. Kalau fetch gagal, state dikembalikan lalu
  // form dikirim biasa (reload) — jadi vote tidak pernah hilang gara-gara
  // script ini. Klik ganda / pindah pilihan aman: hanya respons terbaru
  // yang dipakai (penanda urutan per komentar).
  const voteScript = `<script>(function(){if(window.__cmsVoteAjax)return;window.__cmsVoteAjax=1;document.addEventListener('submit',async function(e){var f=e.target;if(!f.classList||!f.classList.contains('vote-form'))return;e.preventDefault();var btn=f.querySelector('button');if(!btn||btn.disabled)return;var wrap=f.parentElement;var likeBtn=wrap&&wrap.querySelector('button[data-vote="like"]');var disBtn=wrap&&wrap.querySelector('button[data-vote="dislike"]');var voteInput=f.querySelector('input[name="vote"]');var vote=voteInput?Number(voteInput.value):0;var likeSpan=likeBtn?likeBtn.querySelector('span'):null;var oldLike=0;if(likeBtn){oldLike=Number(likeBtn.getAttribute('data-count')||'0');if(!oldLike&&likeSpan){oldLike=Number(likeSpan.textContent)||0}}var oldMine=0;if(likeBtn&&likeBtn.getAttribute('aria-pressed')==='true'){oldMine=1}else if(disBtn&&disBtn.getAttribute('aria-pressed')==='true'){oldMine=-1}var newMine=(oldMine===vote)?0:vote;var newLike=oldLike;if(oldMine===1&&newMine!==1){newLike=oldLike-1}if(oldMine!==1&&newMine===1){newLike=oldLike+1}function apply(mine,like){if(likeBtn){if(likeSpan){likeSpan.textContent=like}likeBtn.setAttribute('data-count',like);likeBtn.setAttribute('aria-pressed',mine===1?'true':'false')}if(disBtn){disBtn.setAttribute('aria-pressed',mine===-1?'true':'false')}}var seq=wrap?((wrap.__voteSeq||0)+1):1;if(wrap){wrap.__voteSeq=seq}apply(newMine,newLike);btn.disabled=true;try{var res=await fetch(f.action,{method:'POST',headers:{'X-Requested-With':'fetch'},body:new FormData(f)});if(!res.ok){throw new Error('vote gagal')}var d=await res.json();if(!wrap||seq===wrap.__voteSeq){apply(d.mine,d.like)}}catch(err){if(!wrap||seq===wrap.__voteSeq){apply(oldMine,oldLike);f.submit()}}finally{btn.disabled=false}});})();<\/script>`;
  // Kirim + edit komentar TANPA reload (optimistic UI): komentar baru
  // langsung tampil sebagai "Mengirim…", lalu "Terkirim — menunggu
  // persetujuan admin" (komentator) atau "Terkirim" (admin) saat server
  // menjawab; edit menukar teks langsung. Kalau fetch gagal, kartu
  // optimis dihapus / teks dikembalikan dan isi form dipulihkan, lalu
  // pengguna bisa coba lagi — komentar tidak pernah hilang diam-diam.
  // Hapus komentar TIDAK dibuat optimis: server menghapus hanya komentar
  // itu (balasan naik jadi komentar utama), jadi menghilangkan seluruh
  // kartu beserta balasannya akan menyembunyikan balasan yang server
  // pertahankan — hapus tetap reload biasa + bar progres navigasi.
  const commentScript = `<script>(function(){if(window.__cmsCommentAjax)return;window.__cmsCommentAjax=1;function esc(s){return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;')}function errNote(form,msg){var old=null;if(form.parentNode){old=form.parentNode.querySelector('.cms-comment-error')}if(old){old.remove()}var p=document.createElement('p');p.className='meta cms-comment-error';p.textContent=msg;form.insertAdjacentElement('afterend',p)}document.addEventListener('submit',async function(e){var f=e.target;if(!f||!f.classList){return}if(f.classList.contains('cms-comment-form')){var ta=f.querySelector('textarea[name="text"]');var btn=f.querySelector('button[type="submit"]');if(!ta||!btn||btn.disabled){return}var text=ta.value.trim();if(!text){return}var fd=new FormData(f);var name=f.getAttribute('data-commenter')||'Kamu';var isAdmin=f.getAttribute('data-is-admin')==='1';var parentInput=f.querySelector('input[name="parent_id"]');var parentId=parentInput?Number(parentInput.value||0):0;var container=document.getElementById('cms-comments');var parentCard=null;if(parentId){parentCard=document.getElementById('comment-'+parentId)}if(!parentCard&&!container){return}e.preventDefault();var card=document.createElement('div');card.className='card cms-comment-pending';var indent=0;if(parentCard){var pm=parseInt((parentCard.style.marginLeft||'0'),10)||0;indent=Math.min(54,pm+18)}card.style.marginLeft=indent+'px';card.innerHTML='<p><b>'+esc(name)+'</b></p><p class="cms-comment-text">'+esc(text)+'</p><p class="meta cms-comment-status">Mengirim…</p>';var emptyNote=null;if(!parentCard&&container){var ch=container.children;for(var i=0;i<ch.length;i++){if(ch[i].tagName==='P'&&ch[i].textContent.indexOf('Belum ada komentar')>-1){emptyNote=ch[i];break}}}if(parentCard){parentCard.appendChild(card)}else if(container){if(emptyNote){emptyNote.remove()}container.appendChild(card)}ta.value='';btn.disabled=true;try{var res=await fetch(f.action,{method:'POST',headers:{'X-Requested-With':'fetch'},body:fd});if(!res.ok){throw new Error('kirim gagal')}card.classList.remove('cms-comment-pending');var st=card.querySelector('.cms-comment-status');if(st){st.textContent=isAdmin?'Terkirim':'Terkirim — menunggu persetujuan admin'}}catch(err){if(card.parentNode){card.parentNode.removeChild(card)}if(container&&!parentCard&&!container.querySelector('.card')){var hasNote=false;var ch2=container.children;for(var j=0;j<ch2.length;j++){if(ch2[j].tagName==='P'){hasNote=true;break}}if(!hasNote){var back=document.createElement('p');back.textContent='Belum ada komentar.';container.appendChild(back)}}ta.value=text;errNote(f,'Gagal mengirim komentar, coba lagi.')}finally{btn.disabled=false}}else if(f.classList.contains('cms-comment-edit')){var card2=f.closest('.card');var textEl=card2?card2.querySelector('.cms-comment-text'):null;var ta2=f.querySelector('textarea[name="text"]');var btn2=f.querySelector('button[type="submit"]');if(!card2||!textEl||!ta2||!btn2||btn2.disabled){return}var newText=ta2.value.trim();if(!newText){return}var fd2=new FormData(f);e.preventDefault();var oldText=textEl.textContent;var oldSt=card2.querySelector('.cms-comment-status');var st2=document.createElement('p');st2.className='meta cms-comment-status';st2.textContent='Mengirim…';if(oldSt){oldSt.replaceWith(st2)}else{textEl.insertAdjacentElement('afterend',st2)}textEl.textContent=newText;btn2.disabled=true;try{var res2=await fetch(f.action,{method:'POST',headers:{'X-Requested-With':'fetch'},body:fd2});if(!res2.ok){throw new Error('edit gagal')}var isAdmin2=f.getAttribute('data-is-admin')==='1';st2.textContent=isAdmin2?'Terkirim':'Terkirim — menunggu persetujuan admin';var det=f.closest('details');if(det){det.open=false}}catch(err2){textEl.textContent=oldText;st2.remove();errNote(f,'Gagal menyimpan edit, coba lagi.')}finally{btn2.disabled=false}}});})();<\/script>`;
  return (roots.map(c => renderOne(c, 0)).join('') || '<p>Belum ada komentar.</p>') + voteScript + commentScript;
}
