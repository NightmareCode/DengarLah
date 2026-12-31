# DengarLah 🎧

A sleek, mobile-first **Progressive Web App (PWA)** music player built for the **Rap Baru** playlist (388 unique tracks) with **background & lock-screen playback** on iOS, Android, and Desktop.

**Live App:** https://nightmarecode.github.io/DengarLah/

## Features
- **True Mobile Background & Lock-Screen Playback:** Built on a persistent HTML5 `<audio>` engine with synchronous track pre-resolution and full **Media Session API** integration (album art, title, artist, play/pause, next/previous, and scrubbing right on your lock screen & Bluetooth controls).
- **Installable Mobile PWA:** Tap **Add to Home Screen** on iOS Safari or Android Chrome for a native full-screen app experience.
- **Flexible Private Audio Sources:**
  1. **Private Stream URL (Play Anywhere):** Connect a free **Cloudflare R2** bucket (10 GB free storage, zero egress fees) or stream straight from your laptop with the included HTTP 206 byte-range server (`server/start-server.ps1`) + Cloudflare Tunnel.
  2. **Local MP3 / Folder Import + Offline Browser Cache:** Select your `MusicsMuhd` folder or MP3 files directly on your device—automatically matches all 388 playlist entries and optionally caches them offline in IndexedDB.
- **Playlist Controls:** Real-time search, Favorites (`♥`), Offline filter, A–Z / Artist / Duration sorting, true Fisher-Yates Shuffle, Repeat (Playlist / One / Off), Up Next Queue, and Sleep Timer.

---

## How to Play Your Songs on Any Device

### Option A: Stream Directly from Google Drive (Great with Google One / Pro!)
1. Upload your `MusicsMuhd` folder to Google Drive and share the folder as **Anyone with the link → Viewer**.
2. Create a free Google Drive API Key at [Google Cloud Console](https://console.cloud.google.com/apis/library/drive.googleapis.com) (enable **Google Drive API**, create an API key, and optionally restrict it to `https://nightmarecode.github.io/*`).
3. Open **DengarLah** → **Connect Audio → Google Drive**, paste your Folder Link + API Key, and click **Connect Drive**.
4. Copy the generated **1-Tap Mobile Link** and open it on your phone!

### Option B: Stream from Cloudflare R2 (10 GB free)
1. Create a free [Cloudflare R2](https://dash.cloudflare.com/) bucket (10 GB free).
2. Upload your `MusicsMuhd` MP3 files to the bucket root and enable public/custom domain access (e.g., `https://pub-xxxx.r2.dev`).
3. Open **DengarLah** → **Connect Audio** → paste your bucket URL → **Save & Connect**.
4. Copy the generated **1-Tap Mobile Link** and open it on your phone!

### Option B: Stream Directly from Your Laptop (`MusicsMuhd`)
1. Start the included HTTP 206 byte-range music server:
   ```powershell
   .\server\start-server.ps1
   ```
2. Expose it over HTTPS using a free Cloudflare Quick Tunnel (`winget install Cloudflare.cloudflared`):
   ```powershell
   cloudflared tunnel --url http://localhost:8787
   ```
3. Open `https://nightmarecode.github.io/DengarLah/?src=https://<your-tunnel>.trycloudflare.com` on your phone!

### Option C: Local Files / Offline on Your Phone or Laptop
1. Open **DengarLah** → **Connect Audio** → **Local MP3s / Offline**.
2. Tap **Select Folder** (Desktop/Android) or **Select MP3 Files** (iOS/All) and choose your MP3s.
3. Optionally check **Save selected files offline inside browser** to listen without internet.
