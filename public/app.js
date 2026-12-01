'use strict';
/* IPTV Nusantara — frontend player */

const $ = (s, r = document) => r.querySelector(s);
const el = (t, c, h) => { const n = document.createElement(t); if (c) n.className = c; if (h != null) n.innerHTML = h; return n; };

const video = $('#video');
const listEl = $('#list');
const hud = $('#hud');
const toastEl = $('#toast');
const spinner = $('#spinner');
const emptyEl = $('#empty');

video.addEventListener('play', () => document.body.classList.add('is-playing'));
video.addEventListener('pause', () => document.body.classList.remove('is-playing'));

const CLIENT_VERSION = '6'; // harus sama dengan APP_VERSION di server.js
const LS_OVERRIDE = 'iptv.override.v1';
const LS_EXTRA = 'iptv.extra.v1';
const LS_LAST = 'iptv.last.v1';

let channels = [];
let sel = 0;
let current = null;      // {ch, si, attempts}
let hls = null;
let hudTimer = null;
let statsTimer = null;
let retryTimer = null;

/* ---------------- helpers ---------------- */
function proxied(src) {
  // sumber lokal (ffmpeg /t/...) tidak perlu lewat proxy
  if (src.url.startsWith('/')) return src.url;
  let u = '/p?u=' + encodeURIComponent(src.url);
  if (src.ref) u += '&r=' + encodeURIComponent(src.ref);
  if (src.ua) u += '&ua=' + encodeURIComponent(src.ua);
  return u;
}
function sourcesOf(ch) {
  const ov = readJSON(LS_OVERRIDE, {});
  const base = (ov[ch.id] && ov[ch.id].length) ? ov[ch.id] : ch.sources;
  // sumber terakhir: ffmpeg di server yang menukar audio mp2 → AAC (fix layar hitam)
  if (ch.transcode === false || !base.length) return base;
  // audio-fix di depan: audio mp2 tidak didukung MSE di Chrome/Android TV
  return [{ label: 'audio-fix', url: `/t/${ch.id}/index.m3u8` }].concat(base);
}
function readJSON(k, d) { try { return JSON.parse(localStorage.getItem(k)) || d; } catch { return d; } }
function toast(msg, ms = 2600) {
  toastEl.textContent = msg;
  toastEl.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => toastEl.classList.remove('show'), ms);
}
function showSpinner(on) { spinner.classList.toggle('hidden', !on); }
function fmtBitrate(bps) { return bps ? Math.round(bps / 1000) + ' kbps' : '—'; }

/* ---------------- render ---------------- */
function render() {
  listEl.innerHTML = '';
  channels.forEach((ch, i) => {
    const b = el('button', 'ch');
    b.dataset.i = i;
    b.style.color = '';
    const num = el('div', 'ch-num', ch.short);
    num.style.background = `linear-gradient(140deg, ${ch.color}, ${shade(ch.color, -28)})`;
    num.style.color = '#fff';
    const meta = el('div', 'ch-meta');
    meta.append(el('div', 'ch-name', ch.name));
    const nSrc = sourcesOf(ch).length;
    const sub = nSrc ? `${ch.num} · ${nSrc} sumber` : (ch.note || 'belum ada sumber');
    meta.append(el('div', 'ch-sub', sub));
    b.append(num, meta, el('span', 'ch-live'));
    if (i === sel) b.classList.add('sel');
    b.addEventListener('click', () => { sel = i; render(); play(i); });
    listEl.append(b);
  });
  $('#chCount').textContent = channels.length;
  const foot = document.querySelector('.side-foot');
  if (foot) foot.innerHTML = `<kbd>↑</kbd><kbd>↓</kbd> pilih · <kbd>Enter</kbd> putar · v${CLIENT_VERSION}`;
  markPlaying();
}
function markPlaying() {
  [...listEl.children].forEach((n, i) => {
    n.classList.toggle('sel', i === sel);
    n.classList.toggle('playing', current && current.ch.id === channels[i].id);
  });
}
function shade(hex, amt) {
  const n = parseInt(hex.slice(1), 16);
  const cl = (v) => Math.max(0, Math.min(255, v + amt));
  return '#' + [cl(n >> 16), cl((n >> 8) & 255), cl(n & 255)].map((v) => v.toString(16).padStart(2, '0')).join('');
}
function scrollSel() {
  const n = listEl.children[sel];
  if (n) n.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'smooth' });
}

/* ---------------- playback ---------------- */
function destroyHls() {
  clearTimeout(retryTimer);
  if (hls) { try { hls.destroy(); } catch {} hls = null; }
  video.removeAttribute('src');
  try { video.load(); } catch {}
}

function play(index, srcIdx = 0, opts = {}) {
  const ch = channels[index];
  if (!ch) return;
  const srcs = sourcesOf(ch);
  if (!srcs.length) { toast(ch.note || ('Tidak ada sumber stream untuk ' + ch.name), 4200); return; }
  if (srcIdx >= srcs.length) {
    // semua sumber gagal → tunggu lalu ulang dari awal
    const rounds = (opts.rounds || 0) + 1;
    if (rounds > 6) { toast('Semua sumber gagal. Coba lagi nanti.'); showSpinner(false); return; }
    toast(`Stream ${ch.name} putus — mencoba ulang (${rounds}/6)…`, 3200);
    showSpinner(true);
    retryTimer = setTimeout(() => play(index, 0, { rounds }), 3500);
    return;
  }
  const src = srcs[srcIdx];
  sel = index;
  current = { ch, si: srcIdx, rounds: opts.rounds || 0 };

  destroyHls();
  emptyEl.style.display = 'none';
  $('#hudName').textContent = ch.name;
  $('#hudSrc').textContent = '· ' + (src.label || 'sumber ' + (srcIdx + 1));
  markPlaying();
  showSpinner(true);
  hud.classList.add('show');
  scheduleHudHide();

  const url = proxied(src);
  const onFatal = (why) => {
    console.warn('[iptv] gagal', ch.name, src.label, why);
    showSpinner(false);
    const last = srcIdx + 1 >= srcs.length;
    if (last) toast(`${ch.name} gagal (${why}) — mencoba ulang…`, 3000);
    if (current && current.ch.id === ch.id) play(index, srcIdx + 1, { rounds: current.rounds });
  };

  if (window.Hls && Hls.isSupported()) {
    hls = new Hls({
      enableWorker: true,
      lowLatencyMode: false,
      liveSyncDurationCount: 3,
      liveMaxLatencyDurationCount: 10,
      maxBufferLength: 30,
      backBufferLength: 30,
      manifestLoadingTimeOut: 12000,
      manifestLoadingMaxRetry: 2,
      levelLoadingTimeOut: 12000,
      fragLoadingTimeOut: 20000,
      fragLoadingMaxRetry: 3,
    });
    // ring buffer diagnostik (dipakai halaman /?debug=1)
    window.__hls = [];
    const dbg = (n) => hls.on(Hls.Events[n], (_e, d) => {
      const extra = d && d.response ? `:http${d.response.code}` : '';
      window.__hls.push(n + (d && d.details ? ':' + d.details : '') + extra + (d && d.fatal ? ':FATAL' : ''));
      if (window.__hls.length > 40) window.__hls.shift();
    });
    ['MEDIA_ATTACHED', 'MANIFEST_LOADED', 'MANIFEST_PARSED', 'LEVEL_LOADED', 'FRAG_LOADED', 'FRAG_PARSED', 'BUFFER_APPENDED', 'ERROR'].forEach(dbg);
    hls.on(Hls.Events.MANIFEST_PARSED, () => {
      showSpinner(false);
      video.play().catch(() => {});
    });
    hls.on(Hls.Events.FRAG_BUFFERED, () => showSpinner(false));
    hls.on(Hls.Events.LEVEL_SWITCHED, () => updateStats());
    hls.on(Hls.Events.ERROR, (_e, data) => {
      if (!data.fatal) return;
      switch (data.type) {
        case Hls.ErrorTypes.MEDIA_ERROR:
          console.warn('[iptv] media error → recoverMediaError');
          try { hls.recoverMediaError(); return; } catch {}
          onFatal('media');
          break;
        case Hls.ErrorTypes.NETWORK_ERROR:
          onFatal('network');
          break;
        default:
          onFatal(data.details || 'other');
      }
    });
    hls.loadSource(url);
    hls.attachMedia(video);
  } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
    video.src = url;
    video.addEventListener('loadedmetadata', () => {
      showSpinner(false);
      video.play().catch(() => {});
    }, { once: true });
    video.addEventListener('error', () => onFatal('native'), { once: true });
  } else {
    showSpinner(false);
    toast('Browser ini tidak mendukung HLS');
  }
  localStorage.setItem(LS_LAST, ch.id);
  startStats();
}

function updateStats() {
  if (!current) return;
  const lvl = hls && hls.levels && hls.levels[hls.currentLevel];
  const buf = video.buffered.length ? video.buffered.end(video.buffered.length - 1) - video.currentTime : 0;
  const res = lvl && lvl.height ? `${lvl.width}×${lvl.height}` : (video.videoHeight ? `${video.videoWidth}×${video.videoHeight}` : '—');
  const br = lvl ? lvl.bitrate : 0;
  $('#hudStats').innerHTML = `${res} · ${fmtBitrate(br)}<br>buffer ${buf.toFixed(1)}s · ${current.ch.name}`;
  $('#progress').style.width = Math.min(100, (buf / 20) * 100) + '%';
}
function startStats() {
  clearInterval(statsTimer);
  statsTimer = setInterval(updateStats, 1000);
}

/* ---------------- HUD ---------------- */
function scheduleHudHide() {
  clearTimeout(hudTimer);
  hudTimer = setTimeout(() => hud.classList.remove('show'), 4200);
}
function bumpHud() {
  hud.classList.add('show');
  scheduleHudHide();
}
['mousemove', 'touchstart', 'keydown'].forEach((ev) => document.addEventListener(ev, bumpHud, { passive: true }));
$('#stage').addEventListener('click', (e) => {
  if (e.target.closest('button')) return;
  bumpHud();
});

/* ---------------- controls ---------------- */
function togglePlay() {
  if (video.paused) video.play().catch(() => {}); else video.pause();
  bumpHud();
}
function toggleMute() {
  video.muted = !video.muted;
  document.body.classList.toggle('is-muted', video.muted);
  bumpHud();
}
const stageEl = $('#stage');
function toggleFull() {
  if (document.fullscreenElement) {
    document.exitFullscreen?.().catch(() => {});
    document.body.classList.remove('pseudo-fs');
  } else if (document.body.classList.contains('pseudo-fs')) {
    document.body.classList.remove('pseudo-fs');
  } else {
    const p = stageEl.requestFullscreen ? stageEl.requestFullscreen({ navigationUI: 'hide' }) : Promise.reject();
    p.catch(() => document.body.classList.add('pseudo-fs'));
  }
  bumpHud();
}
document.addEventListener('fullscreenchange', () => {
  if (!document.fullscreenElement) document.body.classList.remove('pseudo-fs');
});
stageEl.addEventListener('dblclick', toggleFull);
function step(dir) {
  sel = (sel + dir + channels.length) % channels.length;
  render();
  scrollSel();
  play(sel);
}
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-act]');
  if (!b) return;
  const a = b.dataset.act;
  if (a === 'playpause') togglePlay();
  if (a === 'mute') toggleMute();
  if (a === 'prev') step(-1);
  if (a === 'next') step(1);
  if (a === 'retry') play(sel, 0);
});

document.addEventListener('keydown', (e) => {
  const k = e.key;
  if (document.activeElement && ['INPUT', 'TEXTAREA'].includes(document.activeElement.tagName)) return;
  if (k === 'ArrowDown') { sel = Math.min(channels.length - 1, sel + 1); render(); scrollSel(); e.preventDefault(); }
  else if (k === 'ArrowUp') { sel = Math.max(0, sel - 1); render(); scrollSel(); e.preventDefault(); }
  else if (k === 'Enter') { play(sel); e.preventDefault(); }
  else if (k === 'ArrowRight' || k === 'PageDown') { step(1); e.preventDefault(); }
  else if (k === 'ArrowLeft' || k === 'PageUp') { step(-1); e.preventDefault(); }
  else if (k === 'f' || k === 'F') toggleFull();
  else if (k === 'm' || k === 'M') toggleMute();
  else if (k === 'r' || k === 'R') play(sel, 0);
  else if (k === 'i' || k === 'I') openImport();
  else if (k === 'Escape' && document.body.classList.contains('pseudo-fs')) toggleFull();
});

$('#btnFull').addEventListener('click', toggleFull);
$('#btnImport').addEventListener('click', openImport);

/* ---------------- import M3U ---------------- */
const dlg = $('#dlgImport');
function openImport() { dlg.showModal(); setTimeout(() => $('#m3uUrl').focus(), 50); }

$('#btnDoImport').addEventListener('click', async (e) => {
  e.preventDefault();
  const url = $('#m3uUrl').value.trim();
  const text = $('#m3uText').value.trim();
  let body = text;
  if (!body && url) {
    try {
      const r = await fetch('/p?u=' + encodeURIComponent(url));
      body = await r.text();
    } catch (err) { toast('Gagal ambil playlist: ' + err.message); return; }
  }
  if (!body || !body.includes('#EXTINF')) { toast('Playlist tidak valid (tidak ada #EXTINF)'); return; }
  const found = parseM3U(body);
  const ov = readJSON(LS_OVERRIDE, {});
  const extra = readJSON(LS_EXTRA, []);
  let replaced = 0, added = 0;
  found.forEach((f) => {
    const ch = channels.find((c) => (c.aliases || [c.id, c.name.toLowerCase()]).some((a) => f.name.toLowerCase().includes(a)));
    if (ch) { ov[ch.id] = [{ label: 'import', url: f.url, ref: f.ref }]; replaced++; }
    else if (!extra.some((x) => x.id === 'x-' + slug(f.name))) {
      extra.push({
        id: 'x-' + slug(f.name), num: 100 + extra.length, name: f.name, short: f.name.slice(0, 5).toUpperCase(),
        color: '#3b82f6', aliases: [f.name.toLowerCase()], sources: [{ label: 'import', url: f.url, ref: f.ref }],
      });
      added++;
    }
  });
  localStorage.setItem(LS_OVERRIDE, JSON.stringify(ov));
  localStorage.setItem(LS_EXTRA, JSON.stringify(extra));
  channels = channels.filter((c) => !String(c.id).startsWith('x-')).concat(extra);
  render();
  dlg.close();
  toast(`Import selesai: ${replaced} channel diperbarui, ${added} ditambahkan`, 3600);
});
function slug(s) { return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, ''); }
function parseM3U(text) {
  const out = []; let name = null; let ref = null;
  text.split(/\r?\n/).forEach((line) => {
    const s = line.trim();
    if (s.startsWith('#EXTINF')) {
      name = s.includes(',') ? s.slice(s.lastIndexOf(',') + 1).trim() : 'Channel';
      const m = s.match(/http-referrer="([^"]+)"/i) || s.match(/referrer="([^"]+)"/i);
      ref = m ? m[1] : null;
    } else if (s && !s.startsWith('#') && name) {
      out.push({ name, url: s, ref }); name = null; ref = null;
    }
  });
  return out;
}

/* ---------------- clock ---------------- */
setInterval(() => {
  $('#clock').textContent = new Date().toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}, 1000);

/* ---------------- boot ---------------- */
(async function boot() {
  // deteksi aset lama (service worker / cache browser) lalu paksa muat versi baru
  try {
    const vr = await fetch('/api/version', { cache: 'no-store' }).then((r) => r.json());
    if (vr && vr.v && vr.v !== CLIENT_VERSION && !sessionStorage.getItem('vfix')) {
      sessionStorage.setItem('vfix', '1');
      const regs = (navigator.serviceWorker && navigator.serviceWorker.getRegistrations) ? await navigator.serviceWorker.getRegistrations() : [];
      for (const reg of regs) { try { await reg.unregister(); } catch {} }
      if (window.caches) { for (const k of await caches.keys()) { try { await caches.delete(k); } catch {} } }
      location.replace(location.pathname + '?v=' + vr.v + '&r=' + Date.now());
      return;
    }
  } catch {}
  try {
    const r = await fetch('/api/channels');
    channels = await r.json();
  } catch (e) {
    toast('Gagal memuat daftar channel');
    return;
  }
  const extra = readJSON(LS_EXTRA, []);
  channels = channels.concat(extra);
  render();
  const last = localStorage.getItem(LS_LAST);
  const idx = Math.max(0, channels.findIndex((c) => c.id === last));
  sel = idx >= 0 ? idx : 0;
  render();
  window.IPTV = { play, get hls() { return hls; }, get current() { return current; }, get channels() { return channels; }, get sel() { return sel; } };
  if (new URLSearchParams(location.search).get('autoplay') === '1' || last) play(sel);
})();

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => {}));
}