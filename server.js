#!/usr/bin/env node
/**
 * IPTV Nusantara — server kecil tanpa dependency.
 *  - serve public/ (SPA + hls.js)
 *  - GET /api/channels            -> daftar channel + sumber stream
 *  - GET /p?u=<url>&r=<referer>   -> proxy HLS/TS (bypass CORS, set UA/Referer, rewrite playlist)
 *
 * Jalankan: PORT=8080 node server.js
 * Env: ALLOW_PRIVATE=1  -> izinkan proxy ke IP privat/LAN (default: diblok, cegah SSRF)
 */
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const url = require('node:url');
const { spawn } = require('node:child_process');

const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, 'public');
const ALLOW_PRIVATE = process.env.ALLOW_PRIVATE === '1';
const DEFAULT_UA =
  'Mozilla/5.0 (Linux; Android 13; SM-A536B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Mobile Safari/537.36';
const UPSTREAM_TIMEOUT = Number(process.env.UPSTREAM_TIMEOUT || 15000);
const APP_VERSION = '6'; // naikkan setiap ganti asset, dipakai klien untuk deteksi cache lama

/* ------------------------------------------------------------------
 * Audio fix: banyak stream portal memakai audio MPEG-1 Layer II (mp2).
 * MSE di Chrome/Android TV tidak punya decoder mp2 → gambar hitam.
 * Endpoint /t/<channelId>/index.m3u8 menjalankan ffmpeg per channel:
 * video di-copy (tanpa transcode, kualitas utuh), audio diubah ke AAC.
 * ------------------------------------------------------------------ */
const HLS_ROOT = process.env.HLS_ROOT || '/tmp/iptv-hls';
const TRANSCODE_IDLE_MS = Number(process.env.TRANSCODE_IDLE_MS || 600000);
// portal sumber membatasi koneksi per IP: jangan buka terlalu banyak sesi ffmpeg
const TRANSCODE_MAX = Number(process.env.TRANSCODE_MAX || 6);
// bitrate output transcode (naikkan/turunkan sesuai bandwidth yang mau dipakai)
const BITRATE_HD = process.env.TRANSCODE_BITRATE_HD || '2200k';
const BITRATE_SD = process.env.TRANSCODE_BITRATE_SD || '1200k';
const TRANSCODE_ON = process.env.TRANSCODE !== '0';
const sessions = new Map(); // id -> { proc, dir, lastHit, killer }

function channelConf(id) {
  try {
    const list = JSON.parse(fs.readFileSync(path.join(__dirname, 'channels.json'), 'utf8'));
    const ch = list.find((c) => c.id === id);
    if (!ch || !ch.sources || !ch.sources.length) return null;
    return { url: ch.sources[0].url, mode: ch.transcodeMode || 'copy', height: ch.transcodeHeight || 0 };
  } catch {
    return null;
  }
}

function stopSession(id) {
  const s = sessions.get(id);
  if (!s) return;
  clearTimeout(s.killer);
  try { s.proc.kill('SIGKILL'); } catch {}
  sessions.delete(id);
  try { fs.rmSync(s.dir, { recursive: true, force: true }); } catch {}
}

function ensureSession(id) {
  const existing = sessions.get(id);
  if (existing && !existing.proc.killed && existing.proc.exitCode === null) {
    clearTimeout(existing.killer);
    existing.killer = setTimeout(() => stopSession(id), TRANSCODE_IDLE_MS);
    return existing;
  }
  const conf = channelConf(id);
  if (!conf) return null;
  const src = conf.url;
  // batasi jumlah sesi bersamaan (evict yang paling lama tidak diakses)
  if (sessions.size >= TRANSCODE_MAX) {
    const oldest = [...sessions.entries()].sort((a, b) => a[1].lastHit - b[1].lastHit)[0];
    if (oldest) stopSession(oldest[0]);
  }
  const dir = path.join(HLS_ROOT, id);
  fs.mkdirSync(dir, { recursive: true });
  // 'copy' = video apa adanya (murah, untuk sumber 25fps yang sudah bersih)
  // 'encode' = re-encode H.264 CFR: dipakai untuk sumber 50fps yang timestamp-nya
  //            bikin hls.js gagal append (bufferAppendError di Chrome/Android TV)
  const videoArgs = conf.mode === 'encode'
    ? ['-vf', `fps=25,scale=-2:${conf.height || 720}`, '-c:v', 'libx264', '-preset', 'ultrafast',
       '-tune', 'zerolatency', '-profile:v', 'main', '-level', '4.0', '-pix_fmt', 'yuv420p',
       '-b:v', conf.height >= 720 ? BITRATE_HD : BITRATE_SD, '-maxrate', conf.height >= 720 ? BITRATE_HD : BITRATE_SD,
       '-bufsize', '4000k', '-g', '50', '-keyint_min', '50', '-sc_threshold', '0']
    : ['-c:v', 'copy'];
  const proc = spawn('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-nostdin',
    '-rw_timeout', '15000000',
    '-user_agent', DEFAULT_UA,
    '-i', src,
    ...videoArgs,
    '-c:a', 'aac', '-b:a', '96k', '-ac', '2', '-ar', '48000',
    '-f', 'hls',
    '-hls_time', '2',
    '-hls_list_size', '6',
    '-hls_flags', 'delete_segments+omit_endlist+independent_segments',
    '-hls_segment_filename', path.join(dir, 'seg%d.ts'),
    path.join(dir, 'index.m3u8'),
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  proc.stderr.on('data', (d) => {
    const line = String(d).trim();
    if (line) console.error(`[ffmpeg:${id}] ${line.slice(0, 200)}`);
  });
  proc.on('exit', (code) => {
    console.error(`[ffmpeg:${id}] exit ${code}`);
    const s = sessions.get(id);
    if (s && s.proc === proc) sessions.delete(id);
  });
  const s = { proc, dir, lastHit: Date.now(), killer: setTimeout(() => stopSession(id), TRANSCODE_IDLE_MS) };
  sessions.set(id, s);
  return s;
}

function serveTranscode(res, rest) {
  if (!TRANSCODE_ON) return send(res, 503, 'transcode disabled', { 'Content-Type': 'text/plain' });
  const [id, ...tail] = rest.split('/');
  const file = tail.join('/');
  if (!id || !/^[a-z0-9-]+$/i.test(id)) return send(res, 400, 'bad channel id', { 'Content-Type': 'text/plain' });
  const s = ensureSession(id);
  if (!s) return send(res, 404, 'unknown channel', { 'Content-Type': 'text/plain' });
  s.lastHit = Date.now();
  const target = path.join(s.dir, file || 'index.m3u8');
  if (!target.startsWith(s.dir)) return send(res, 403, 'forbidden');

  // ffmpeg butuh ~1-2 detik untuk playlist pertama: tunggu sebentar, jangan langsung 503
  const waitRead = (attempt = 0) => {
    fs.readFile(target, (err, buf) => {
      if (err && attempt < 40) return setTimeout(() => waitRead(attempt + 1), 100);
      if (err) return send(res, 503, 'segment belum siap', { 'Content-Type': 'text/plain', 'Retry-After': '1' });
    const ext = path.extname(target);
      send(res, 200, buf, {
        'Content-Type': ext === '.m3u8' ? 'application/vnd.apple.mpegurl' : 'video/mp2t',
        'Cache-Control': 'no-store',
      });
    });
  };
  waitRead();
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.m3u': 'application/vnd.apple.mpegurl',
};

function isPrivateHost(hostname) {
  const h = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (h === 'localhost' || h.endsWith('.local') || h === '::1' || h === '0.0.0.0') return true;
  const v4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (a === 10 || a === 127 || (a === 169 && b === 254)) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  if (h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80')) return true;
  return false;
}

function wrap(u) {
  return '/p?u=' + encodeURIComponent(u);
}

function absolutize(base, ref) {
  try {
    return new URL(ref, base).toString();
  } catch {
    return ref;
  }
}

function rewritePlaylist(text, baseUrl) {
  return text
    .split('\n')
    .map((raw) => {
      const line = raw.replace(/\r$/, '');
      const t = line.trim();
      if (!t) return line;
      if (t.startsWith('#')) {
        // URI="..." pada EXT-X-KEY / EXT-X-MEDIA / EXT-X-MAP / EXT-X-I-FRAME-STREAM-INF
        return line.replace(/URI="([^"]+)"/g, (_m, uri) => `URI="${wrap(absolutize(baseUrl, uri))}"`);
      }
      return wrap(absolutize(baseUrl, t));
    })
    .join('\n');
}

function send(res, code, body, headers = {}) {
  res.writeHead(code, {
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(body);
}

async function proxy(req, res, parsed) {
  const target = parsed.searchParams.get('u');
  const referer = parsed.searchParams.get('r') || '';
  const ua = parsed.searchParams.get('ua') || DEFAULT_UA;
  if (!target) return send(res, 400, 'missing u', { 'Content-Type': 'text/plain' });

  let t;
  try {
    t = new URL(target);
  } catch {
    return send(res, 400, 'bad url', { 'Content-Type': 'text/plain' });
  }
  if (!/^https?:$/.test(t.protocol)) return send(res, 400, 'protocol not allowed');
  if (!ALLOW_PRIVATE && isPrivateHost(t.hostname)) return send(res, 403, 'private host blocked');

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), UPSTREAM_TIMEOUT);
  const headers = {
    'User-Agent': ua,
    Accept: '*/*',
    'Accept-Language': 'id-ID,id;q=0.9,en;q=0.8',
    // minta apa adanya: body TS yang dikompres bikin content-length tidak sinkron
    'Accept-Encoding': 'identity',
  };
  if (referer) headers.Referer = referer;
  if (req.headers.range) headers.Range = req.headers.range;
  // beberapa server dens.tv / MNC cek Origin
  headers.Origin = (() => {
    try { return t.origin; } catch { return ''; }
  })();

  let upstream;
  try {
    upstream = await fetch(t, { headers, redirect: 'follow', signal: ac.signal });
  } catch (e) {
    clearTimeout(timer);
    return send(res, 502, 'upstream error: ' + (e && e.message ? e.message : String(e)), {
      'Content-Type': 'text/plain',
    });
  }
  clearTimeout(timer);

  const ct = (upstream.headers.get('content-type') || '').toLowerCase();
  const looksPlaylist =
    ct.includes('mpegurl') || ct.includes('m3u') || /\.m3u8?(\?|$)/i.test(t.pathname + t.search);

  if (upstream.ok && looksPlaylist) {
    let text;
    try {
      text = await upstream.text(); // fetch() sudah auto-decompress (gzip/br/deflate)
    } catch (e) {
      return send(res, 502, 'read error');
    }
    if (text.trimStart().startsWith('#EXTM3U')) {
      return send(res, 200, rewritePlaylist(text, upstream.url || t.toString()), {
        'Content-Type': 'application/vnd.apple.mpegurl',
      });
    }
  }

  // non-playlist: stream apa adanya
  // normalisasi content-type segmen (banyak server kasih mime aneh untuk .ts)
  const ext = path.extname(new URL(upstream.url || t.toString()).pathname).toLowerCase();
  const forced = { '.ts': 'video/mp2t', '.m4s': 'video/iso.segment', '.mp4': 'video/mp4', '.aac': 'audio/aac', '.key': 'application/octet-stream', '.vtt': 'text/vtt' }[ext];
  const outHeaders = {
    'Content-Type': forced || ct || 'application/octet-stream',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-cache',
  };
  const len = upstream.headers.get('content-length');
  const enc = upstream.headers.get('content-encoding');
  if (len && !enc) outHeaders['Content-Length'] = len;
  if (upstream.headers.get('accept-ranges')) outHeaders['Accept-Ranges'] = upstream.headers.get('accept-ranges');
  const cr = upstream.headers.get('content-range');
  if (cr) outHeaders['Content-Range'] = cr;
  res.writeHead(upstream.status, outHeaders);
  if (!upstream.body) return res.end();
  const { Readable } = require('node:stream');
  Readable.fromWeb(upstream.body)
    .on('error', () => res.destroy())
    .pipe(res);
}

function serveStatic(req, res, pathname) {
  let p = decodeURIComponent(pathname);
  if (p === '/' || p === '') p = '/index.html';
  const file = path.join(PUBLIC_DIR, path.normalize(p).replace(/^(\.\.[/\\])+/, ''));
  if (!file.startsWith(PUBLIC_DIR)) return send(res, 403, 'forbidden');
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) {
      // SPA fallback
      const idx = path.join(PUBLIC_DIR, 'index.html');
      return fs.readFile(idx, (e2, buf) =>
        e2 ? send(res, 404, 'not found') : send(res, 200, buf, { 'Content-Type': MIME['.html'] })
      );
    }
    const ext = path.extname(file).toLowerCase();
    const imm = ['.svg', '.png', '.ico'].includes(ext);
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': imm ? 'public, max-age=86400' : 'no-cache, must-revalidate',
      'Access-Control-Allow-Origin': '*',
    });
    fs.createReadStream(file).pipe(res);
  });
}

const server = http.createServer(async (req, res) => {
  const parsed = url.parse(req.url, true);
  const pathname = parsed.pathname || '/';

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': '*',
      'Access-Control-Allow-Methods': 'GET,HEAD,OPTIONS',
    });
    return res.end();
  }
  if (pathname === '/p') return proxy(req, res, new url.URL('http://x' + req.url));
  if (pathname.startsWith('/t/')) return serveTranscode(res, pathname.slice(3));
  if (pathname === '/api/channels') {
    return fs.readFile(path.join(__dirname, 'channels.json'), (err, buf) =>
      err
        ? send(res, 500, 'channels.json not found', { 'Content-Type': 'text/plain' })
        : send(res, 200, buf, { 'Content-Type': MIME['.json'] })
    );
  }
  if (pathname === '/api/version') {
    return send(res, 200, JSON.stringify({ v: APP_VERSION, transcode: TRANSCODE_ON, ts: Date.now() }), {
      'Content-Type': 'application/json',
    });
  }
  if (pathname === '/api/health') {
    return send(res, 200, JSON.stringify({ ok: true, ts: Date.now() }), {
      'Content-Type': 'application/json',
    });
  }
  return serveStatic(req, res, pathname);
});

process.on('SIGTERM', () => { [...sessions.keys()].forEach(stopSession); process.exit(0); });
process.on('exit', () => [...sessions.keys()].forEach(stopSession));

server.listen(PORT, HOST, () => {
  console.log(`IPTV Nusantara jalan di http://${HOST}:${PORT} (ffmpeg audio-fix: ${TRANSCODE_ON ? 'on' : 'off'})`);
});