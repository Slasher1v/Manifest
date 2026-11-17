"use strict";
// Course download: scan the course outline in the source tab, then work through
// the lessons one at a time — open each in a background tab, catch the stream its
// player loads, and have Manifest save it to Downloads/<Course>/<NN - Module>/.

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const SRC_TAB = Number(params.get("tab"));
const SRC_WIN = Number(params.get("win"));

let BASE = null;
let PLAN = [];        // [{url, title, module, mi, li, status, note, el}]
let SCAN = null;      // best scan result (the frame with the most lessons)
let SCANS = [];       // every frame's scan, for "Copy scan details"
let DIAG = null;      // page-structure diagnostic when nothing was found
let STOP = false;
let RUNNING = false;
let MY_TAB = null;

/* ======================================================================= */
/* Runs INSIDE the course page (injected). Must be self-contained.          */
/* ======================================================================= */
async function scanCourse() {
  const here = new URL(location.href);
  const segsOf = (u) => u.pathname.split("/").filter(Boolean);
  const hereSegs = segsOf(here);
  const keyOf = (u) => u.origin + u.pathname.replace(/\/$/, "") + u.search;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const HEAD = "h1,h2,h3,h4,h5,h6,[role=heading],[aria-expanded],summary";
  const debug = { url: here.href, title: document.title, clicks: 0, harvests: [] };

  function anchors(root) {
    const out = [];
    for (const a of root.querySelectorAll("a[href]")) {
      let u; try { u = new URL(a.getAttribute("href"), location.href); } catch (e) { continue; }
      if (u.origin === here.origin && /^https?:$/.test(u.protocol)) out.push({ a, u });
    }
    return out;
  }
  function lca(els) {
    let node = els[0];
    while (node && !els.every((e) => node.contains(e))) node = node.parentElement;
    return node;
  }
  // Lessons are siblings of the current page: same path depth, same path except the
  // last k segments. Take the k that groups the most links inside one region
  // (a sidebar) rather than scattered across the whole page.
  function findPattern() {
    const all = anchors(document);
    let best = null;
    for (let k = 1; k <= Math.min(3, hereSegs.length - 1); k++) {
      const prefix = hereSegs.slice(0, hereSegs.length - k).join("/");
      const test = (u) => { const s = segsOf(u); return s.length === hereSegs.length && s.slice(0, s.length - k).join("/") === prefix; };
      const keys = new Set(); const els = [];
      for (const x of all) if (test(x.u) && !keys.has(keyOf(x.u))) { keys.add(keyOf(x.u)); els.push(x.a); }
      if (els.length < 2) continue;
      const box = lca(els);
      if (!box || box === document.body || box === document.documentElement) continue;
      if (!best || els.length > best.count) best = { k, test, box, count: els.length };
    }
    return best;
  }
  function sidebarOf(box) {
    let el = box;
    for (let i = 0; i < 6 && el && el !== document.body; i++) {
      if (el.matches("nav, aside, [role=navigation], [role=tree], [role=complementary]")) return el;
      el = el.parentElement;
    }
    let up = box;
    for (let i = 0; i < 3 && up.parentElement && up.parentElement !== document.body; i++) up = up.parentElement;
    return up;
  }
  const clean = (t) => (t || "")
    .split("\n").map((s) => s.trim()).filter(Boolean)
    .map((s) => s.replace(/\d{1,2}:\d{2}(:\d{2})?\s*$/, "")   // trailing duration, even if glued on
      .replace(/^\s*\d{1,2}:\d{2}(:\d{2})?/, "")                   // leading duration
      .replace(/\b\d{1,2}:\d{2}(:\d{2})?\b/g, "")
      .replace(/\b\d+\s*(lessons?|videos?|items?|modules?)\b/gi, "")
      .replace(/\b\d+\s*\/\s*\d+\b/g, "")
      .replace(/\b(completed?|done|locked|new)\b/gi, "")
      .replace(/[✓✔•·]+/g, "").replace(/\s{2,}/g, " ").trim())
    .filter((s) => /[a-z]/i.test(s));

  // One pass over the sidebar in document order: headings / toggles name the
  // module for the lesson links that follow them.
  function harvest(scope, test) {
    const lessonAnchors = anchors(scope).filter((x) => test(x.u));
    const byEl = new Map(lessonAnchors.map((x) => [x.a, x]));
    const isLessonish = (el) => lessonAnchors.some((x) => x.a.contains(el) || el.contains(x.a));
    const lessons = []; const headers = []; const seen = new Set();
    let module = "";
    const w = document.createTreeWalker(scope, NodeFilter.SHOW_ELEMENT);
    for (let el = w.currentNode; el; el = w.nextNode()) {
      const x = byEl.get(el);
      if (x) {
        const key = keyOf(x.u);
        if (seen.has(key)) continue;
        seen.add(key);
        // innerText is empty for hidden (collapsed) content — fall back to raw text.
        const title = clean(el.innerText || el.textContent).sort((p, q) => q.length - p.length)[0]
          || el.getAttribute("aria-label") || el.getAttribute("title") || "";
        lessons.push({ url: x.u.href, key, title, module });
      } else if (el !== scope && el.matches(HEAD) && !isLessonish(el)) {
        const t = clean(el.innerText || el.textContent)[0];
        if (t && t.length <= 120) { module = t; headers.push(t); }
      }
    }
    return { lessons, headers };
  }

  let pat = findPattern();
  if (!pat) {
    // Every module might be collapsed: open toggles in navigation areas and retry.
    for (const t of document.querySelectorAll('nav [aria-expanded="false"], aside [aria-expanded="false"], [role=navigation] [aria-expanded="false"]')) {
      try { t.click(); debug.clicks++; } catch (e) {}
    }
    await wait(800);
    pat = findPattern();
  }
  if (!pat) return { lessons: [], courseTitle: null, debug };
  let scope = sidebarOf(pat.box);

  const byModule = new Map();   // module name -> lessons, in order
  const moduleOrder = [];
  const seenKey = new Set();
  const absorb = (h) => {
    for (const n of h.headers) if (!moduleOrder.includes(n)) moduleOrder.push(n);
    for (const l of h.lessons) {
      if (seenKey.has(l.key)) {
        // A lesson first seen while hidden may have had no readable title yet.
        const prev = [...byModule.values()].flat().find((x) => x.key === l.key);
        if (prev && !prev.title && l.title) prev.title = l.title;
        continue;
      }
      seenKey.add(l.key);
      if (!byModule.has(l.module)) byModule.set(l.module, []);
      byModule.get(l.module).push(l);
    }
    debug.harvests.push(h.lessons.length);
  };
  absorb(harvest(scope, pat.test));

  // Open each collapsed module one at a time and collect its lessons — this also
  // works for accordions that only keep one module open.
  const isToggle = (el) => !(el.tagName === "A" && el.getAttribute("href") && !el.getAttribute("href").startsWith("#"));
  const toggles = [...scope.querySelectorAll('[aria-expanded="false"], details:not([open]) > summary')].filter(isToggle);
  for (const t of toggles.slice(0, 100)) {
    if (!t.isConnected || t.getAttribute("aria-expanded") === "true") continue;
    try { t.click(); debug.clicks++; } catch (e) { continue; }
    await wait(450);
    if (!scope.isConnected) { const p = findPattern(); if (!p) break; scope = sidebarOf(p.box); }
    absorb(harvest(scope, pat.test));
  }

  const modules = [...byModule.keys()].sort((a, b) =>
    (a === "" ? -1 : moduleOrder.indexOf(a)) - (b === "" ? -1 : moduleOrder.indexOf(b)));
  let lessons = [];
  for (const m of modules) lessons.push(...byModule.get(m));
  lessons = lessons.map(({ url, title, module }) => ({ url, title, module }));
  // Only trust module grouping if most lessons got one.
  if (lessons.filter((l) => l.module).length < lessons.length / 2) lessons.forEach((l) => (l.module = ""));

  const parts = (document.title || "").split(/\s+[|·–—-]\s+/).map((s) => s.trim())
    .filter((s) => s && !/^whop$/i.test(s));
  debug.k = pat.k;
  debug.scope = scope.tagName.toLowerCase() + (scope.id ? "#" + scope.id : "");
  debug.modules = modules;
  return { lessons, courseTitle: parts.length > 1 ? parts[parts.length - 1] : (parts[0] || null), debug };
}

/* Runs INSIDE every frame of the course tab when the scan finds nothing: a
   compact description of the page so the lesson list can be located. */
function diagnosePage() {
  const txt = (el, n = 80) => ((el.innerText || el.textContent || "").replace(/\s+/g, " ").trim()).slice(0, n);
  const pathOf = (href) => { try { const u = new URL(href, location.href); return u.host + u.pathname; } catch (e) { return href; } };
  const links = [...document.querySelectorAll("a[href]")];
  const clickables = [...document.querySelectorAll('button, [role=button], [role=link], [role=treeitem], [role=menuitem], [role=tab], li[tabindex], div[tabindex]')]
    .filter((el) => txt(el, 200).length > 2);
  const sig = (el) => el.tagName.toLowerCase() + (el.getAttribute("role") ? `[role=${el.getAttribute("role")}]` : "")
    + (el.className && typeof el.className === "string" ? "." + el.className.trim().split(/\s+/).slice(0, 3).join(".") : "");
  // Repeated, similar clickable rows are usually the lesson list.
  const groups = {};
  for (const el of clickables) { const k = sig(el); (groups[k] = groups[k] || []).push(txt(el, 70)); }
  const repeated = Object.entries(groups).filter(([, v]) => v.length >= 4)
    .sort((a, b) => b[1].length - a[1].length).slice(0, 6)
    .map(([k, v]) => ({ selector: k, count: v.length, samples: v.slice(0, 6) }));
  return {
    frame: pathOf(location.href), top: window === window.top, title: document.title,
    links: links.length,
    linkSamples: links.slice(0, 50).map((a) => `${pathOf(a.href)}  «${txt(a, 50)}»`),
    clickables: clickables.length, repeatedClickables: repeated,
    expandables: document.querySelectorAll("[aria-expanded]").length,
    regions: [...document.querySelectorAll("nav, aside, [role=navigation], [role=tree], [role=complementary]")]
      .slice(0, 6).map((el) => `${sig(el)}  «${txt(el, 120)}»`),
    iframes: [...document.querySelectorAll("iframe")].map((f) => pathOf(f.src || "about:blank")),
    videos: document.querySelectorAll("video, mux-player, mux-video").length,
  };
}

/* Runs INSIDE a lesson tab: start the player so it requests its stream. */
function nudgePlay() {
  const play = (el) => {
    try { el.muted = true; const p = el.play && el.play(); if (p && p.catch) p.catch(() => {}); } catch (e) {}
  };
  document.querySelectorAll("video, audio, mux-player, mux-video, media-player, hls-video").forEach(play);
  const btn = document.querySelector('button[aria-label*="play" i], [class*="play-button" i], [data-testid*="play" i]');
  if (btn) { try { btn.click(); } catch (e) {} }
}

/* ======================================================================= */
/* Page logic                                                              */
/* ======================================================================= */
function show(id, on = true) { $(id).classList.toggle("hidden", !on); }
function fatal(msg) { show("scanning", false); $("fatalMsg").textContent = msg; show("fatal"); }

function buildPlan(lessons) {
  const moduleIdx = new Map();
  const perModule = new Map();
  return lessons.map((l) => {
    if (!moduleIdx.has(l.module)) moduleIdx.set(l.module, moduleIdx.size + 1);
    const n = (perModule.get(l.module) || 0) + 1;
    perModule.set(l.module, n);
    return { ...l, title: l.title || `Lesson ${n}`, mi: moduleIdx.get(l.module), li: n, status: "pending", note: "" };
  });
}

function renderOutline() {
  const root = $("outline");
  root.innerHTML = "";
  let current = null, list = null;
  for (const item of PLAN) {
    if (!current || current !== item.module) {
      current = item.module;
      const box = document.createElement("div");
      box.className = "module card";
      const h = document.createElement("h3");
      h.textContent = item.module ? `${String(item.mi).padStart(2, "0")} · ${item.module}` : "Lessons";
      box.appendChild(h);
      list = document.createElement("div");
      box.appendChild(list);
      root.appendChild(box);
    }
    const row = document.createElement("div");
    row.className = "lesson";
    const n = document.createElement("span"); n.className = "n"; n.textContent = String(item.li).padStart(2, "0");
    const t = document.createElement("span"); t.className = "t"; t.textContent = item.title; t.title = item.url;
    const s = document.createElement("span"); s.className = "s";
    row.append(n, t, s);
    list.appendChild(row);
    item.el = row;
    item.sEl = s;
    paint(item);
  }
  const modules = new Set(PLAN.map((p) => p.module)).size;
  $("counts").textContent = PLAN.some((p) => p.module)
    ? `${modules} modules · ${PLAN.length} lessons`
    : `${PLAN.length} lessons`;
}

const LABEL = { pending: "", busy: "", done: "✓ saved", skipped: "✓ already saved",
  error: "✕ failed", drm: "🔒 DRM-protected", novideo: "— no video" };
function paint(item) {
  item.el.classList.toggle("busy", item.status === "busy");
  item.sEl.className = "s " + item.status;
  item.sEl.textContent = item.status === "busy" ? item.note : (LABEL[item.status] || "");
  if (item.note && item.status !== "busy") item.sEl.title = item.note;
}
function mark(item, status, note = "") { item.status = status; item.note = note; paint(item); updateOverall(); }

function updateOverall() {
  const finished = PLAN.filter((p) => !["pending", "busy"].includes(p.status)).length;
  $("pFill").style.width = (PLAN.length ? (finished / PLAN.length) * 100 : 0) + "%";
  $("pCount").textContent = `${finished} / ${PLAN.length}`;
}

/** Open a lesson in a background tab and catch the stream its player loads. */
async function captureStream(url) {
  const found = [];
  let lastAt = 0;
  const tab = await chrome.tabs.create({
    url: "about:blank", active: false, ...(Number.isFinite(SRC_WIN) && SRC_WIN > 0 ? { windowId: SRC_WIN } : {}),
  });
  const onReq = (d) => {
    if (/^https?:/.test(d.url) && STREAM_RE.test(d.url) && !found.includes(d.url)) { found.push(d.url); lastAt = Date.now(); }
  };
  chrome.webRequest.onBeforeRequest.addListener(onReq, { urls: ["<all_urls>"], tabId: tab.id });
  let focused = false;
  try {
    await chrome.tabs.update(tab.id, { url });
    const t0 = Date.now();
    let nudged = false;
    while (Date.now() - t0 < 35000) {
      await sleep(500);
      if (found.length && Date.now() - lastAt > 1500) break; // master + renditions have settled
      const el = Date.now() - t0;
      if (!found.length && !nudged && el > 7000) {
        nudged = true;
        try { await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: nudgePlay }); } catch (e) {}
      }
      // Some players won't start in a never-shown tab: show it briefly as a last resort.
      if (!found.length && !focused && el > 14000) {
        focused = true;
        try {
          await chrome.tabs.update(tab.id, { active: true });
          await sleep(800);
          await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: nudgePlay });
        } catch (e) {}
      }
    }
    return pickStream(found);
  } finally {
    chrome.webRequest.onBeforeRequest.removeListener(onReq);
    try { await chrome.tabs.remove(tab.id); } catch (e) {}
    if (focused && MY_TAB) { try { await chrome.tabs.update(MY_TAB.id, { active: true }); } catch (e) {} }
  }
}

/** Follow a Manifest job until it finishes. */
async function waitJob(jobId, item) {
  for (;;) {
    await sleep(1500);
    const j = await mGet(BASE, `/progress/${jobId}`);
    if (!j) return { ok: false, error: "Lost connection to Manifest." };
    if (!j.status) return { ok: false, error: j.error || "Manifest lost track of this download (was it restarted?)." };
    if (j.status === "downloading" || j.status === "processing") {
      const pct = j.progress || 0;
      $("cFill").style.width = pct + "%";
      const bits = [`${pct}%`];
      if (j.speed) bits.push(j.speed);
      if (j.eta != null) bits.push(`ETA ${j.eta}s`);
      if (j.status === "processing") bits.push("finishing…");
      item.note = bits.join(" · ");
      paint(item);
      $("curText").textContent = `${item.title} — ${bits.join(" · ")}`;
    }
    if (j.status === "done") return { ok: true };
    if (j.status === "error") return { ok: false, error: j.error || "Download failed." };
  }
}

async function run() {
  if (RUNNING) return;
  RUNNING = true;
  STOP = false;
  show("startBtn", false); show("retryBtn", false); show("stopBtn"); show("progress"); show("summary", false);
  $("stopBtn").disabled = false;
  $("stopBtn").textContent = "Stop after this lesson";
  $("course").disabled = true; $("quality").disabled = true;
  const course = $("course").value.trim() || "Course";
  const quality = $("quality").value;
  updateOverall();

  for (const item of PLAN) {
    if (STOP) break;
    if (["done", "skipped"].includes(item.status)) continue;
    $("pText").textContent = item.module ? `${item.module} · lesson ${item.li}` : `Lesson ${item.li}`;
    $("cFill").style.width = "0%";
    const body = { course, module: item.module, module_index: item.mi, lesson_index: item.li, title: item.title, quality };
    try {
      const ex = await mPost(BASE, "/course/exists", body);
      if (ex.d && ex.d.exists) { mark(item, "skipped"); continue; }

      mark(item, "busy", "opening lesson…");
      $("curText").textContent = `${item.title} — opening lesson…`;
      const stream = await captureStream(item.url);
      if (!stream) { mark(item, "novideo", "No video stream found on this lesson."); continue; }

      mark(item, "busy", "starting download…");
      const { r, d } = await mPost(BASE, "/course/item", { ...body, url: stream, referer: item.url });
      if (!r.ok) { mark(item, /DRM/.test((d && d.error) || "") ? "drm" : "error", (d && d.error) || "Couldn't start."); continue; }
      if (d.skipped) { mark(item, "skipped"); continue; }
      const res = await waitJob(d.job_id, item);
      if (res.ok) mark(item, "done");
      else mark(item, /DRM/.test(res.error) ? "drm" : "error", res.error);
    } catch (e) {
      // Manifest probably closed: stop cleanly so a re-run can resume.
      mark(item, "error", "Couldn't reach Manifest — is it still open?");
      if (!(await manifestBase())) { STOP = true; break; }
    }
    await sleep(1500 + Math.random() * 2000); // a human-ish pause between lessons
  }
  finish();
}

function finish() {
  RUNNING = false;
  show("stopBtn", false);
  $("course").disabled = false; $("quality").disabled = false;
  const c = (s) => PLAN.filter((p) => p.status === s).length;
  const failed = c("error") + c("novideo");
  const pending = c("pending");
  const lines = [];
  if (c("done")) lines.push(`✅ ${c("done")} downloaded`);
  if (c("skipped")) lines.push(`✓ ${c("skipped")} were already saved`);
  if (c("error")) lines.push(`✕ ${c("error")} failed`);
  if (c("novideo")) lines.push(`— ${c("novideo")} had no video (text or file lessons)`);
  if (c("drm")) lines.push(`🔒 ${c("drm")} are DRM-protected and can't be downloaded`);
  if (pending) lines.push(`⏸ ${pending} not started — press Start to continue`);
  $("summary").innerHTML = "";
  lines.forEach((l) => { const d = document.createElement("div"); d.textContent = l; $("summary").appendChild(d); });
  show("summary");
  $("pText").textContent = STOP && pending ? "Stopped" : "Finished";
  $("curText").textContent = "";
  $("cFill").style.width = "0%";
  if (pending) { $("startBtn").textContent = "⬇ Continue"; show("startBtn"); }
  if (c("error") || c("novideo")) show("retryBtn");
  if (c("done") || c("skipped")) show("openBtn");
}

async function init() {
  MY_TAB = await chrome.tabs.getCurrent();
  BASE = await manifestBase();
  if (!BASE) { show("scanning", false); show("offline"); return; }
  if (!Number.isFinite(SRC_TAB)) { fatal("Open a lesson in the course, then start this from the Manifest button."); return; }
  try {
    const src = await chrome.tabs.get(SRC_TAB);
    $("scanMsg").textContent = `Scanning the course outline on ${new URL(src.url).hostname}…`;
  } catch (e) { fatal("The course tab was closed. Open a lesson and try again."); return; }

  try {
    // The lesson list may live in an embedded frame (Whop runs apps in iframes),
    // so scan every frame and keep the one that found the most lessons.
    const results = await chrome.scripting.executeScript({ target: { tabId: SRC_TAB, allFrames: true }, func: scanCourse });
    SCANS = results.map((r) => r.result).filter(Boolean);
    SCAN = [...SCANS].sort((a, b) => b.lessons.length - a.lessons.length)[0] || null;
  } catch (e) { fatal("Couldn't read the course page: " + e.message); return; }
  if (!SCAN || !SCAN.lessons.length) {
    try {
      const d = await chrome.scripting.executeScript({ target: { tabId: SRC_TAB, allFrames: true }, func: diagnosePage });
      DIAG = d.map((r) => r.result).filter(Boolean);
    } catch (e) { DIAG = [{ error: e.message }]; }
    fatal("Couldn't find the lesson list on this page.");
    return;
  }

  PLAN = buildPlan(SCAN.lessons);
  $("course").value = cleanTitle(SCAN.courseTitle) || "Course";
  show("scanning", false);
  show("setup");
  renderOutline();
}

function copyScan() {
  const report = JSON.stringify({
    scans: SCANS.map((x) => ({ debug: x.debug, found: x.lessons.length })),
    lessons: SCAN ? SCAN.lessons.slice(0, 40) : [],
    page: DIAG,
  }, null, 2);
  navigator.clipboard.writeText(report).then(() => {
    for (const id of ["copyScan", "copyScan2"]) $(id).textContent = "Copied ✓";
  });
}

$("startBtn").onclick = () => run();
$("stopBtn").onclick = () => { STOP = true; $("stopBtn").disabled = true; $("stopBtn").textContent = "Stopping after this lesson…"; };
$("retryBtn").onclick = () => {
  PLAN.forEach((p) => { if (p.status === "error" || p.status === "novideo") mark(p, "pending"); });
  run();
};
$("openBtn").onclick = () => mPost(BASE, "/course/reveal", { course: $("course").value.trim() || "Course" }).catch(() => {});
$("copyScan").onclick = copyScan;
$("copyScan2").onclick = copyScan;
window.addEventListener("beforeunload", (e) => { if (RUNNING) { e.preventDefault(); e.returnValue = ""; } });

init();
