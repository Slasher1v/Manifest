"use strict";

const BASES = ["http://127.0.0.1:8000", "http://localhost:8000"];
// Streaming playlists (HLS / DASH). Players like Whop's load these, then feed the
// video to a blob: URL — so the page itself never exposes a real file address.
const STREAM_RE = /\.(m3u8|mpd)(\?|#|$)/i;

/* ---------- local Manifest API ---------- */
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------- feedback: toolbar badge (always visible) + notification (if allowed) ---------- */
const BADGE = { busy: ["…", "#3a97ff"], dl: ["↓", "#3a97ff"], ok: ["✓", "#2ebe6e"], err: ["!", "#e5484d"] };
function badge(tabId, state, title) {
  if (tabId == null || tabId < 0) return;
  const [text, color] = BADGE[state];
  chrome.action.setBadgeText({ tabId, text });
  chrome.action.setBadgeBackgroundColor({ tabId, color });
  chrome.action.setTitle({ tabId, title: title ? `Manifest — ${title}` : "Download this with Manifest" });
  if (state === "ok") setTimeout(() => chrome.action.setBadgeText({ tabId, text: "" }), 10000);
}
function notify(title, message) {
  chrome.notifications.create({ type: "basic", iconUrl: "icons/icon128.png", title, message });
}
function fail(tabId, msg) {
  badge(tabId, "err", msg);
  notify("Manifest", msg);
  chrome.storage.session.set({ [`status_${tabId}`]: msg }); // popup shows it next time it opens
}

/* ---------- capture the stream each tab's player loads ---------- */
const key = (tabId) => `streams_${tabId}`;
let queue = Promise.resolve(); // serialize storage writes so no capture is lost
function enqueue(fn) { queue = queue.then(fn).catch(() => {}); return queue; }

chrome.webRequest.onBeforeRequest.addListener((d) => {
  if (d.tabId < 0 || !/^https?:/.test(d.url) || !STREAM_RE.test(d.url)) return;
  enqueue(async () => {
    const o = await chrome.storage.session.get(key(d.tabId));
    const list = o[key(d.tabId)] || [];
    if (!list.includes(d.url)) {
      list.push(d.url);
      await chrome.storage.session.set({ [key(d.tabId)]: list.slice(-20) });
    }
  });
}, { urls: ["<all_urls>"] });

// A new page (including in-app navigation to another lesson) gets a fresh list.
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.url) enqueue(() => chrome.storage.session.remove(key(tabId)));
});
chrome.tabs.onRemoved.addListener((tabId) => {
  enqueue(() => chrome.storage.session.remove([key(tabId), `status_${tabId}`]));
});

// Prefer the master playlist (all qualities) over per-quality "rendition" lists.
function pickStream(list) {
  if (!list || !list.length) return null;
  const masters = list.filter((u) => !/rendition|chunklist|media_\d|\/index_\d|_\d{3,4}p\.m3u8/i.test(u));
  const pool = masters.length ? masters : list;
  return pool[pool.length - 1]; // most recently loaded = the video being watched
}
async function bestStream(tabId) {
  await queue;
  const o = await chrome.storage.session.get(key(tabId));
  return pickStream(o[key(tabId)]);
}
function cleanTitle(t) {
  return (t || "").replace(/\s*[|\-–—]\s*Whop\s*$/i, "").trim() || null;
}

chrome.runtime.onMessage.addListener((msg, _sender, send) => {
  if (msg && msg.type === "stream") {
    bestStream(msg.tabId).then((url) => send({ url }));
    return true; // async response
  }
});

/* ---------- right-click "Download with Manifest" ---------- */
chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({
    id: "manifest-dl",
    title: "Download with Manifest",
    contexts: ["link", "video", "audio", "page"],
  });
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== "manifest-dl") return;
  const tabId = tab ? tab.id : -1;
  const pageUrl = info.pageUrl || (tab && tab.url) || "";
  badge(tabId, "busy", "finding the video…");

  const base = await pickBase();
  if (!base) { fail(tabId, "Open the Manifest app first, then try again."); return; }

  // Try, in order: a real link → a real media URL → the page itself → the stream
  // the page's player loaded (sent with the page as referer + its title).
  const candidates = [];
  if (info.linkUrl) candidates.push({ url: info.linkUrl });
  if (info.srcUrl && /^https?:/.test(info.srcUrl)) candidates.push({ url: info.srcUrl, referer: pageUrl });
  if (!info.linkUrl && pageUrl) candidates.push({ url: pageUrl });
  const stream = info.linkUrl ? null : await bestStream(tabId);
  if (stream) candidates.push({ url: stream, referer: pageUrl, title: cleanTitle(tab && tab.title) });

  let lastErr = null;
  for (const c of candidates) {
    let r, d;
    try { ({ r, d } = await post(base, "/info", c)); }
    catch (e) { fail(tabId, "Couldn't reach Manifest. Is the app open?"); return; }
    if (!r.ok) {
      lastErr = d && d.error;
      if (lastErr && /DRM/.test(lastErr)) break; // encrypted — stop, don't keep trying
      continue;
    }
    const vids = (d.formats || []).filter((f) => f.kind === "video" || f.kind === "video-only");
    if (!vids.length) continue;
    await runJob(base, tabId, c, vids[0], d.title); // formats come sorted best-first
    return;
  }

  if (lastErr && /DRM/.test(lastErr)) fail(tabId, lastErr);
  else if (!stream && !info.linkUrl) fail(tabId, "Couldn't find the video. Press play on it (or reload the page), then try again.");
  else fail(tabId, lastErr || "Couldn't download this video.");
});

async function runJob(base, tabId, c, fmt, title) {
  const { r, d } = await post(base, "/download", { ...c, format_id: fmt.format_id, kind: fmt.kind });
  if (!r.ok) { fail(tabId, (d && d.error) || "Couldn't start the download."); return; }
  const name = title || "video";
  badge(tabId, "dl", `downloading “${name}”`);
  notify("Manifest", `Downloading “${name}”…`);
  // Polling keeps this worker awake; the download itself runs in Manifest regardless.
  for (let i = 0; i < 1800; i++) {
    await sleep(2000);
    const j = await get(base, `/progress/${d.job_id}`);
    if (!j) break;
    if (j.status === "downloading") badge(tabId, "dl", `downloading “${name}” — ${j.progress || 0}%`);
    if (j.status === "done") {
      badge(tabId, "ok", `saved “${j.title || name}” to Downloads`);
      notify("Manifest ✓", `Saved “${j.title || name}” to your Downloads.`);
      return;
    }
    if (j.status === "error") { fail(tabId, j.error || "Download failed."); return; }
  }
}
