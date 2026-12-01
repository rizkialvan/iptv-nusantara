# IPTV Nusantara

Web app (PWA) pemutar IPTV untuk 10 channel TV nasional Indonesia — ringan, tanpa dependency npm, siap dibungkus jadi APK.

Dibuat untuk dijalankan di server sendiri (VPS/LXC/Raspberry) supaya HP, tablet, dan Android TV di jaringan yang sama bisa nonton tanpa aplikasi tambahan.

## Channel

| # | Channel | Sumber | Status uji |
|---|---------|--------|------------|
| 1 | Trans TV | live.cnbcindonesia.com | ✅ 1280×720 H.264 |
| 2 | Trans7 | live.cnbcindonesia.com | ✅ 1280×720 H.264 |
| 3 | ANTV | portal astra | ✅ 720×576 H.264 |
| 4 | tvOne | dens.tv | ✅ 1280×720 H.264 |
| 5 | Metro TV | portal astra (backup: medcom) | ✅ 1920×1080 H.264 |
| 6 | RCTI | portal astra | ✅ 1920×1080 H.264 |
| 7 | iNews | portal astra (a00i) | ✅ 720×576 H.264 (re-encode 25 fps) |
| 8 | GTV | portal astra | ✅ 1280×720 H.264 |
| 9 | MNCTV | portal astra | ✅ 1280×720 H.264 |
| 10 | Indosiar | portal astra | ✅ 720×576 H.264 |

Semua stream di atas diverifikasi dengan ffprobe (codec + resolusi) lewat proxy aplikasi, dan identitas channel dicek dari tangkapan frame siaran.

## Kenapa ada tombol "audio-fix" / kenapa sebagian channel dulu hitam

Dua masalah nyata yang bikin channel "hitam padahal stream sehat":

1. **Audio `mp2`.** MSE di Chrome/Android TV tidak punya decoder MPEG-1 Layer II.
2. **Timestamp A/V berantakan pada sumber 50 fps.** Dengan `-c:v copy`, segmen yang
   dipotong di keyframe tetap membawa offset audio berbeda → hls.js gagal
   `bufferAppendError`, atau gambar berhenti di `readyState 1`.

Solusinya satu endpoint per channel dengan dua mode (`transcodeMode` di `channels.json`):

```
/t/<channelId>/index.m3u8
  mode "copy"   → -c:v copy  -c:a aac              (murah, untuk sumber 25 fps yang bersih)
  mode "encode" → -vf fps=25,scale=-2:<h> -c:v libx264 -preset ultrafast -g 50 + aac
```

Mode `encode` menormalkan fps (50 → 25), me-reset timestamp, dan memaksa keyframe tiap
2 detik. Semua channel portal (ANTV, Metro, RCTI, iNews, GTV, MNCTV, Indosiar) memakai
mode ini; 1080p diturunkan ke 720p supaya CPU tetap wajar. Hasil uji: 10/10 channel
benar-benar PLAY di Chrome asli (currentTime jalan, `readyState 4`, ada bit audio+video
yang ter-decode).
Sesi ffmpeg hidup saat dipakai dan mati otomatis setelah 180 detik idle
(`TRANSCODE_IDLE_MS`). Channel yang butuh ini ditandai `"transcode": true` di
`channels.json`, dan di UI sumber pertamanya berlabel `audio-fix`.

Biaya CPU terukur di 2 vCPU: mode `copy` ±5–15% core, mode `encode` 576p ±0.7 core,
720p ±0.9 core. Karena itu `TRANSCODE_MAX=2` (dua channel bersamaan) dan sesi mati
setelah 10 menit idle. Matikan semuanya dengan `TRANSCODE=0` — konsekuensinya channel
portal kembali hitam di perangkat tanpa decoder mp2.

## Fitur

- Daftar channel + auto-failover: kalau sumber 1 mati, pindah ke sumber 2, lalu retry berkala.
- Proxy internal `/p` → mengatasi CORS, menyetel User-Agent/Referer, menulis ulang playlist HLS (master → varian → segmen), menormalkan `Content-Type` segmen.
- Remote/TV friendly: panah atas/bawah pilih, `Enter` putar, kiri/kanan ganti channel, `F` fullscreen, `M` mute, `I` import.
- **Fullscreen video-only**: tombol ⛶ / tombol `F` / dobel-klik area video → sidebar dan
  header hilang, yang tampil hanya video + kontrol yang auto-hide.
- PWA: bisa "Add to Home screen" di Android/Android TV, ada service worker untuk shell offline.
- Import playlist M3U sendiri: channel yang namanya cocok (RCTI, Trans7, dst) otomatis mengganti sumber lama; sisanya ditambah sebagai channel baru.
- Tanpa dependency: Node.js stdlib saja. hls.js di-vendor lokal (tidak butuh CDN).

## Jalankan

```bash
node -v            # butuh Node 18+ (diuji Node 26)
PORT=8080 node server.js
# buka http://IP-SERVER:8080
```

Env opsional:

| Env | Default | Keterangan |
|-----|---------|-----------|
| `PORT` | 8080 | port HTTP |
| `HOST` | 0.0.0.0 | bind address |
| `UPSTREAM_TIMEOUT` | 15000 | timeout ambil upstream (ms) |
| `ALLOW_PRIVATE` | 0 | `1` = izinkan proxy ke IP LAN (mis. udpxy/IndiHome sendiri). Default diblok untuk cegah SSRF |

## Docker

```bash
docker compose up -d --build
# http://IP-SERVER:8080
```

## Struktur

```
server.js          # HTTP server + proxy HLS
channels.json      # daftar channel & sumber (edit di sini untuk menambah channel permanen)
public/index.html  # UI
public/app.js      # logika player, failover, import
public/style.css   # tema gelap, responsif (desktop & TV)
public/hls.min.js  # hls.js (vendored)
public/sw.js       # service worker PWA
```

Menambah channel permanen: tambahkan objek di `channels.json` (`id`, `num`, `name`, `short`, `color`, `aliases`, `sources[]`), lalu restart/refresh.

## Bungkus jadi APK

**Opsi A — PWA (paling cepat, tanpa build)**
Buka di Chrome Android / browser Android TV → menu → *Add to Home screen*. Ikon muncul di launcher, jalan standalone tanpa address bar.

**Opsi B — TWA (Trusted Web Activity, butuh Play/APK signing)**
```bash
npm i -g @bubblewrap/cli
bubblewrap init --manifest https://domain-kamu/manifest.webmanifest
bubblewrap build      # menghasilkan app-release-signed.apk
```
Wajib HTTPS + `assetlinks.json` di domain (Bubblewrap menyediakan panduannya).

**Opsi C — Capacitor WebView (kalau mau APK yang menunjuk ke server lokal)**
```bash
npm create @capacitor/app iptv-nusantara
# set server.url = http://10.243.255.x:8080 di capacitor.config.json
npx cap add android && npx cap sync && npx cap open android
```
Karena beberapa sumber memakai `http://` (cleartext), tambahkan di `AndroidManifest.xml`:
`android:usesCleartextTraffic="true"` pada `<application>`.

## Catatan penting

- Stream diambil dari sumber publik pihak ketiga (bukan layanan resmi). Ketersediaan, resolusi, dan isi bisa berubah/putus kapan saja — karena itu ada failover dan fitur Import.
- Kanal premium ber-DRM (Vidio/RCTI+) tidak bisa diputar lewat player HLS biasa; gunakan sumber resmi/langganan.
- Proxy hanya untuk stream yang kamu punya hak aksesnya. `ALLOW_PRIVATE` sengaja default mati supaya instance publik tidak bisa dipakai memindai jaringan internal.
- Untuk dipakai di banyak TV sekaligus, batasi jumlah stream bersamaan (satu instance per TV) agar bandwidth dan kuota server aman.