"use strict";

const BASES = ["http://127.0.0.1:8000", "http://localhost:8000"];
let BASE = BASES[0];
let TAB_URL = "";
let pollTimer = null;
let currentJob = null;
let bestFmt = null;
let bestAudio = null;

const $ = (id) => document.getElementById(id);
const PANELS = ["offline", "loading", "novideo", "info", "progress"];
function show(id) { PANELS.forEach((p) => $(p).classList.toggle("hidden", p !== id)); }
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

function getActiveTabUrl() {
  return new Promise((resolve) => {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      resolve(tabs && tabs[0] ? tabs[0].url || "" : "");
    });
  });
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
  clearError();
  $("dot").className = "dot";
  show("loading");
  TAB_URL = await getActiveTabUrl();

  if (!(await pickBase())) { $("dot").className = "dot off"; show("offline"); return; }
  $("dot").className = "dot ok";

  if (!TAB_URL || !/^https?:/i.test(TAB_URL)) { show("novideo"); return; }

  const { res, data } = await api("/info", { url: TAB_URL });
  if (!res.ok) {
    show("novideo");
    if (data && data.error) $("novideo").querySelector("p").textContent = data.error;
    return;
  }
  renderInfo(data);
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
  clearError();
  show("progress");
  $("pTitle").textContent = `Downloading — ${label}`;
  $("pFill").style.width = "0%";
  $("pStatus").textContent = "Starting…";
  $("openBtn").classList.add("hidden");
  $("againBtn").classList.add("hidden");
  const { res, data } = await api("/download", { url: TAB_URL, format_id: sel.format_id, kind: sel.kind });
  if (!res.ok) { showError((data && data.error) || "Couldn't start the download."); show("info"); return; }
  poll(data.job_id);
}

async function startTranscript() {
  clearError();
  show("progress");
  $("pTitle").textContent = "Fetching transcript…";
  $("pFill").style.width = "0%";
  $("pStatus").textContent = "Reading captions…";
  $("openBtn").classList.add("hidden");
  $("againBtn").classList.add("hidden");
  const { res, data } = await api("/download", { url: TAB_URL, kind: "transcript" });
  if (!res.ok) { showError((data && data.error) || "Couldn't fetch the transcript."); show("info"); return; }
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
    } catch (e) { clearInterval(pollTimer); showError("Lost connection to Manifest."); return; }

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
      $("pFill").style.width = "100%";
      $("pTitle").textContent = j.title || "Finished";
      $("pStatus").textContent = "✅ Saved to your Downloads folder.";
      $("openBtn").classList.remove("hidden");
      $("againBtn").classList.remove("hidden");
    } else if (j.status === "error") {
      clearInterval(pollTimer);
      showError(j.error || "Download failed.");
      show("info");
    }
  }, 700);
}

$("bestBtn").onclick = () => { if (bestFmt) startDownload({ format_id: bestFmt.format_id, kind: bestFmt.kind }, "Best quality"); };
$("audioBtn").onclick = () => { if (bestAudio) startDownload({ format_id: bestAudio.format_id, kind: "audio" }, "Audio (mp3)"); };
$("transcriptBtn").onclick = () => startTranscript();
$("openBtn").onclick = () => { if (currentJob) fetch(BASE + `/reveal/${currentJob}`).catch(() => {}); };
$("againBtn").onclick = () => show("info");
$("retryBtn").onclick = () => init();

init();
