"use strict";

const BASES = ["http://127.0.0.1:8000", "http://localhost:8000"];

async function pickBase() {
  for (const b of BASES) {
    try { const r = await fetch(b + "/"); if (r && (r.ok || r.status)) return b; } catch (e) {}
  }
  return null;
}
async function post(base, path, body) {
  const r = await fetch(base + path, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  let d = null; try { d = await r.json(); } catch (e) {}
  return { r, d };
}
async function get(base, path) {
  try { const r = await fetch(base + path); return await r.json(); } catch (e) { return null; }
}
function notify(title, message) {
  chrome.notifications.create({ type: "basic", iconUrl: "icons/icon128.png", title, message });
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({
    id: "manifest-dl",
    title: "Download with Manifest",
    contexts: ["link", "video", "audio", "page"],
  });
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== "manifest-dl") return;
  const url = info.linkUrl || info.srcUrl || info.pageUrl || (tab && tab.url);
  if (!url) return;

  const base = await pickBase();
  if (!base) { notify("Manifest", "Open the Manifest app first, then try again."); return; }

  try {
    const { r: ir, d: idata } = await post(base, "/info", { url });
    if (!ir.ok) { notify("Manifest", (idata && idata.error) || "Couldn't read that link."); return; }
    const vids = (idata.formats || []).filter((f) => f.kind === "video" || f.kind === "video-only");
    if (!vids.length) { notify("Manifest", "No downloadable video found there."); return; }

    const f = vids[0]; // best (formats come sorted best-first)
    const { r: dr, d: ddata } = await post(base, "/download", { url, format_id: f.format_id, kind: f.kind });
    if (!dr.ok) { notify("Manifest", (ddata && ddata.error) || "Couldn't start the download."); return; }
    notify("Manifest", `Downloading “${idata.title || "video"}” — best quality…`);

    // Best-effort completion notice (the download continues even if this worker sleeps).
    const job = ddata.job_id;
    for (let i = 0; i < 150; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      const j = await get(base, `/progress/${job}`);
      if (!j) break;
      if (j.status === "done") { notify("Manifest ✓", `Saved “${j.title || idata.title || "video"}” to your Downloads.`); break; }
      if (j.status === "error") { notify("Manifest", j.error || "Download failed."); break; }
    }
  } catch (e) {
    notify("Manifest", "Couldn't reach Manifest. Is the app open?");
  }
});
