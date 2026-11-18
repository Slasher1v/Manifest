# Manifest — Browser Extension

Download the video on your current tab with your local **Manifest** app — no
copy‑paste, no app window. Click the toolbar button and Manifest opens as a
**side panel** that stays docked while you switch tabs or apps and follows
whichever tab you're on. Pick a quality (or "Best quality" / "Audio" /
"Transcript") and Manifest saves it to your Downloads folder. There's also a right‑click **"Download with Manifest"** on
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

## Download a whole course

On a course platform (e.g. Whop), open any lesson and click the Manifest button →
**📚 Download the whole course…**. The panel switches to Course Download (← goes back):

1. It scans the course's lesson list (opening collapsed modules as it goes) and
   shows you every module and lesson — check it matches before starting.
2. Pick a quality cap (1080p / 720p / 480p / best) and the folder name.
3. **Download all lessons**: each lesson is opened (clicked through in the course
   tab on sites like Whop, or in a background tab where lessons are links) just
   long enough to catch its video stream, then Manifest saves it to
   `Downloads/<Course>/<NN - Module>/<NN - Lesson>.mp4`. One lesson at a time.

Keep the panel, Chrome and Manifest open while it runs. If the same error hits
3 lessons in a row it stops and shows why, and each failed lesson shows its reason.
If it says **Manifest needs a restart**, the open app is older than the extension —
quit it fully (⌘Q) and reopen it. It's **resumable** — stop
it, close it, lose Wi‑Fi: start again and lessons already saved are skipped.
Text/file lessons are marked "no video"; DRM‑protected lessons are marked 🔒 and
skipped (Manifest won't decrypt protected video). If the lesson list looks wrong,
use **Copy scan details** and send it over.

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
