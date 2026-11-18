"use strict";

const BASES = ["http://127.0.0.1:8000", "http://localhost:8000"];
let BASE = BASES[0];
let TAB_URL = "";
let TAB_ID = -1;
let TAB_TITLE = "";
// What we're downloading: the page itself, or a stream its player loaded
// (then sent with the page as referer + a title, since raw streams have none).
let CTX = { url: "" };
let pollTimer = null;
let currentJob = null;
let bestFmt = null;
let bestAudio = null;
// Opened as the docked side panel (stays open across tabs) or the classic popup.
const IS_PANEL = new URLSearchParams(location.search).has("panel");
let GEN = 0;          // bumps on every init(); a stale init stops itself
let CURRENT = "";     // which panel is showing
let BUSY = false;     // a download is running — don't swap the view under it
let STALE = false;    // the tab changed while busy: refresh once it's done

const $ = (id) => document.getElementById(id);
const PANELS = ["offline", "loading", "novideo", "info", "progress"];
function show(id) { CURRENT = id; PANELS.forEach((p) => $(p).classList.toggle("hidden", p !== id)); }
function showError(m) { $("error").textContent = m; $("error").classList.remove("hidden"); }
function clearError() { $("error").classList.add("hidden"); }

async function api(path, body) {
  const opt = body
    ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }
    : {};
  const res = await fetch(BASE + path, opt);
  let data = null;
  try { data = await res.json(); } catch (e) { /* non-JSON */ }
  return { res, data };
}

function getActiveTab() {
  return new Promise((resolve) => {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => resolve((tabs && tabs[0]) || {}));
  });
}
function capturedStream(tabId) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ type: "stream", tabId }, (resp) => resolve((resp && resp.url) || null));
  });
}
function noVideo(msg) {
  show("novideo");
  if (msg) $("novideo").querySelector("p").textContent = msg;
}

async function pickBase() {
  for (const b of BASES) {
    try {
      const r = await fetch(b + "/", { method: "GET" });
      if (r && (r.ok || r.status)) { BASE = b; return true; }
    } catch (e) { /* try next */ }
  }
  return false;
}

async function init() {
  const gen = ++GEN;
  const stale = () => gen !== GEN; // the user moved to another tab meanwhile
  STALE = false;
  clearError();
  $("dot").className = "dot";
  show("loading");
  const tab = await getActiveTab();
  if (stale()) return;
  TAB_URL = tab.url || "";
  TAB_ID = tab.id == null ? -1 : tab.id;
  TAB_TITLE = tab.title || "";

  // If a right-click download failed on this tab, say why.
  const sk = `status_${TAB_ID}`;
  const last = (await chrome.storage.session.get(sk))[sk];
  if (last) { showError(last); chrome.storage.session.remove(sk); chrome.action.setBadgeText({ tabId: TAB_ID, text: "" }); }

  const up = await pickBase();
  if (stale()) return;
  if (!up) { $("dot").className = "dot off"; show("offline"); return; }
  $("dot").className = "dot ok";

  if (!/^https?:/i.test(TAB_URL)) { noVideo(); return; }
  $("courseBtn").classList.remove("hidden");

  // 1) The page itself (YouTube, TikTok, …).
  let { res, data } = await api("/info", { url: TAB_URL });
  if (stale()) return;
  if (res.ok) { CTX = { url: TAB_URL }; renderInfo(data); return; }

  // 2) Players that stream into a blob: (Whop, course sites…): use the stream
  //    playlist this tab's player loaded, with the page as referer.
  const stream = await capturedStream(TAB_ID);
  if (stale()) return;
  if (stream) {
    const title = cleanTitle(TAB_TITLE);
    ({ res, data } = await api("/info", { url: stream, referer: TAB_URL, title }));
    if (stale()) return;
    if (res.ok) { CTX = { url: stream, referer: TAB_URL, title }; renderInfo(data); return; }
    noVideo((data && data.error) || "Couldn't read this video's stream.");
    return;
  }
  noVideo("Couldn't find a video on this page. If there is one, press play on it (or reload the page), then click Manifest again.");
}

function renderInfo(d) {
  clearError();
  $("thumb").src = d.thumbnail || "";
  $("title").textContent = d.title || "(untitled)";
  const bits = [];
  if (d.uploader) bits.push(d.uploader);
  if (d.duration_string) bits.push(d.duration_string);
  $("sub").textContent = bits.join("  •  ");

  const vids = (d.formats || []).filter((f) => f.kind === "video" || f.kind === "video-only");
  const auds = (d.formats || []).filter((f) => f.kind === "audio");
  bestFmt = vids[0] || null;
  bestAudio = auds[0] || null;

  const fdiv = $("formats");
  fdiv.innerHTML = "";
  vids.forEach((f) => {
    const el = document.createElement("div");
    el.className = "fmt";
    const size = f.filesize_h || "size unknown";
    const extra = f.kind === "video-only" ? " +audio" : "";
    const l = document.createElement("div"); l.className = "l"; l.textContent = f.label;
    const dd = document.createElement("div"); dd.className = "d"; dd.textContent = `${f.ext}${extra} • ${size}`;
    el.appendChild(l); el.appendChild(dd);
    el.onclick = () => startDownload({ format_id: f.format_id, kind: f.kind }, `${f.label} (${f.ext})`);
    fdiv.appendChild(el);
  });

  $("bestBtn").disabled = !bestFmt;
  $("audioBtn").disabled = !bestAudio;
  $("transcriptBtn").classList.toggle("hidden", !d.has_transcript);
  show("info");
}

async function startDownload(sel, label) {
  BUSY = true;
  clearError();
  show("progress");
  $("pTitle").textContent = `Downloading — ${label}`;
  $("pFill").style.width = "0%";
  $("pStatus").textContent = "Starting…";
  $("openBtn").classList.add("hidden");
  $("againBtn").classList.add("hidden");
  const { res, data } = await api("/download", { ...CTX, format_id: sel.format_id, kind: sel.kind });
  if (!res.ok) { BUSY = false; showError((data && data.error) || "Couldn't start the download."); show("info"); return; }
  poll(data.job_id);
}

async function startTranscript() {
  BUSY = true;
  clearError();
  show("progress");
  $("pTitle").textContent = "Fetching transcript…";
  $("pFill").style.width = "0%";
  $("pStatus").textContent = "Reading captions…";
  $("openBtn").classList.add("hidden");
  $("againBtn").classList.add("hidden");
  const { res, data } = await api("/download", { ...CTX, kind: "transcript" });
  if (!res.ok) { BUSY = false; showError((data && data.error) || "Couldn't fetch the transcript."); show("info"); return; }
  poll(data.job_id);
}

function poll(jobId) {
  if (pollTimer) clearInterval(pollTimer);
  currentJob = jobId;
  pollTimer = setInterval(async () => {
    let j;
    try {
      const r = await fetch(BASE + `/progress/${jobId}`);
      j = await r.json();
    } catch (e) { clearInterval(pollTimer); BUSY = false; showError("Lost connection to Manifest."); return; }

    $("pFill").style.width = (j.progress || 0) + "%";
    if (j.status === "downloading") {
      const b = [`${j.progress || 0}%`];
      if (j.speed) b.push(j.speed);
      if (j.eta != null) b.push(`ETA ${j.eta}s`);
      $("pStatus").textContent = b.join("  •  ");
    } else if (j.status === "processing") {
      $("pStatus").textContent = "Merging / converting…";
    } else if (j.status === "done") {
      clearInterval(pollTimer);
      BUSY = false;
      $("pFill").style.width = "100%";
      $("pTitle").textContent = j.title || "Finished";
      $("pStatus").textContent = "✅ Saved to your Downloads folder.";
      $("openBtn").classList.remove("hidden");
      $("againBtn").classList.remove("hidden");
    } else if (j.status === "error") {
      clearInterval(pollTimer);
      BUSY = false;
      showError(j.error || "Download failed.");
      show("info");
    }
  }, 700);
}

$("bestBtn").onclick = () => { if (bestFmt) startDownload({ format_id: bestFmt.format_id, kind: bestFmt.kind }, "Best quality"); };
$("audioBtn").onclick = () => { if (bestAudio) startDownload({ format_id: bestAudio.format_id, kind: "audio" }, "Audio (mp3)"); };
$("transcriptBtn").onclick = () => startTranscript();
$("openBtn").onclick = () => { if (currentJob) fetch(BASE + `/reveal/${currentJob}`).catch(() => {}); };
$("againBtn").onclick = () => (STALE ? init() : show("info"));
$("retryBtn").onclick = () => init();
$("courseBtn").onclick = async () => {
  const tab = await getActiveTab();
  if (IS_PANEL) {
    // Course downloads run right here in the docked panel.
    location.href = chrome.runtime.getURL(`course.html?tab=${tab.id}&win=${tab.windowId}&panel=1`);
    return;
  }
  // Its own small window, so the course tab stays visible (and playable) behind it.
  chrome.windows.create({
    url: chrome.runtime.getURL(`course.html?tab=${tab.id}&win=${tab.windowId}`),
    type: "popup", width: 560, height: 820,
  });
  window.close();
};

/* ---------- side panel: follow the tab you're looking at ---------- */
if (IS_PANEL) {
  document.body.classList.add("in-panel");
  let myWin = null;
  chrome.windows.getCurrent().then((w) => { myWin = w.id; });
  const refresh = () => { if (BUSY) STALE = true; else init(); };
  chrome.tabs.onActivated.addListener((a) => { if (myWin == null || a.windowId === myWin) refresh(); });
  chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
    if (!tab.active || (myWin != null && tab.windowId !== myWin)) return;
    if (tabId !== TAB_ID || info.url || (info.status === "complete" && CURRENT !== "info")) refresh();
  });
  // A player on this tab just loaded its stream (you pressed play): try again.
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg && msg.type === "stream-captured" && msg.tabId === TAB_ID && CURRENT === "novideo" && !BUSY) init();
  });
}

init();
