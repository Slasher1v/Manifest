# Manifest — Browser Extension

Download the video on your current tab with your local **Manifest** app — no
copy‑paste, no app window. Click the toolbar button on any video page, pick a
quality (or "Best quality" / "Audio" / "Transcript"), and Manifest saves it to
your Downloads folder. There's also a right‑click **"Download with Manifest"** on
links and videos.

> **Manifest must be running** (it does the actual downloading, with your cookies
> + YouTube token server). It can stay minimized in the background — you just don't
> have to open its window anymore.

## Install (Chrome / Brave / Edge — any Chromium browser)

1. Open **`chrome://extensions`** (or `brave://extensions`, `edge://extensions`).
2. Turn on **Developer mode** (top‑right).
3. Click **Load unpacked** and select this `extension` folder.
4. Pin the Manifest icon to your toolbar (puzzle‑piece menu → pin).

That's it. Open a video page, click the Manifest icon, and download.

## How it works

The extension is a thin client to Manifest's local API on
`http://127.0.0.1:8000`. It only talks to that local address, and Manifest only
accepts these calls from browser‑extension origins — a random website can't drive
your downloader.

## Notes / limits

- **Chromium (MV3)** for now. Firefox needs small tweaks (`browser.*` namespace,
  background `scripts`) — easy to add later.
- Assumes Manifest's default port **8000**.
- Firefox/Chrome private windows need the extension explicitly allowed there.
