"use strict";
// Course download: scan the course outline in the source tab, then work through
// the lessons one at a time — open each in a background tab, catch the stream its
// player loads, and have Manifest save it to Downloads/<Course>/<NN - Module>/.

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const SRC_TAB = Number(params.get("tab"));
const SRC_WIN = Number(params.get("win"));
const IS_PANEL = params.has("panel"); // docked in the side panel (vs. its own window)

let BASE = null;
let PLAN = [];        // [{url, title, module, mi, li, status, note, el}]
let SCAN = null;      // best scan result (the frame with the most lessons)
let SCANS = [];       // every frame's scan, for "Copy scan details"
let DIAG = null;      // page-structure diagnostic when nothing was found
let STOP = false;
let RUNNING = false;
const USED = new Set(); // streams already downloaded this run (path only) — never reuse one
const streamKey = (u) => u.split("?")[0];

/* ======================================================================= */
/* Runs INSIDE the course page (injected). Must be self-contained.          */
/* ======================================================================= */
async function scanCourse() {
  const here = new URL(location.href);
  const segsOf = (u) => u.pathname.split("/").filter(Boolean);
  const hereSegs = segsOf(here);
  const keyOf = (u) => u.origin + u.pathname.replace(/\/$/, "") + u.search;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const REGION = "nav, aside, [role=navigation], [role=tree], [role=complementary]";
  const CLICKABLE = "button, [role=button], [role=link], [role=treeitem], li[tabindex], div[tabindex]";
  const HEAD = "h1,h2,h3,h4,h5,h6,[role=heading],[aria-expanded],summary";
  const debug = { url: here.href, title: document.title, clicks: 0, harvests: [] };

  // Lines that are pure metadata (type labels, status) — never a title.
  const META = /^(multimedia|video|text|quiz|pdf|file|assignment|audio|completed?|done|locked|new|in progress|start|resume)$/i;
  // header=true for module names: also strip "5 lessons", "1h 20m", "Completed".
  const clean = (t, header = false) => (t || "")
    .split("\n").map((s) => s.trim()).filter(Boolean)
    .map((s) => {
      s = s.replace(/\d{1,2}:\d{2}(:\d{2})?\s*$/, "")        // trailing duration, even if glued on
        .replace(/^\s*\d{1,2}:\d{2}(:\d{2})?/, "")             // leading duration
        .replace(/\b\d{1,2}:\d{2}(:\d{2})?\b/g, "")
        .replace(/\b\d+\s*\/\s*\d+\b/g, "")                    // "3/8"
        .replace(/[✓✔•·]+/g, " ");
      if (header) {
        s = s.replace(/\d+\s*(lessons?|videos?|items?|modules?|chapters?)\b/gi, "")
          .replace(/\b\d+\s*(h|hrs?|hours?|m|mins?|minutes?|s|secs?|seconds?)\b/gi, "")
          .replace(/\b(completed?|locked)\b/gi, "");
      }
      s = s.replace(/\s+(multimedia|completed)\s*$/i, "");      // label glued after a title
      return s.replace(/\s{2,}/g, " ").trim();
    })
    .filter((s) => /[a-z]/i.test(s) && !META.test(s));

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
  function sidebarOf(box) {
    let el = box;
    for (let i = 0; i < 6 && el && el !== document.body; i++) {
      if (el.matches(REGION)) return el;
      el = el.parentElement;
    }
    let up = box;
    for (let i = 0; i < 3 && up.parentElement && up.parentElement !== document.body; i++) up = up.parentElement;
    return up;
  }

  // Walk a sidebar in document order. Each lesson takes the module name from the
  // last heading/toggle — or plain label text — before it. Text inside a lesson's
  // own row (durations, "Mark complete"…) never counts as a module name.
  function walkOutline(scope, lessonEls, headers = []) {
    const set = new Set(lessonEls);
    const rowOf = (el) => {
      let r = el;
      while (r.parentElement && r.parentElement !== scope
        && lessonEls.filter((x) => r.parentElement.contains(x)).length === 1) r = r.parentElement;
      return r;
    };
    const rows = lessonEls.map(rowOf);
    const out = [];
    let module = "";
    const w = document.createTreeWalker(scope, NodeFilter.SHOW_ELEMENT);
    for (let el = w.currentNode; el; el = w.nextNode()) {
      if (set.has(el)) {
        // innerText is empty for hidden (collapsed) content — fall back to raw text.
        const title = clean(el.innerText || el.textContent).sort((p, q) => q.length - p.length)[0]
          || el.getAttribute("aria-label") || el.getAttribute("title") || "";
        out.push({ el, title, module });
        continue;
      }
      if (el === scope || rows.some((r) => r.contains(el)) || lessonEls.some((x) => el.contains(x))) continue;
      const t = el.matches(HEAD)
        ? clean(el.innerText || el.textContent, true)[0]
        : clean([...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.nodeValue).join(" "), true)[0];
      if (t && t.length <= 120) { module = t; if (!headers.includes(t)) headers.push(t); }
    }
    return out;
  }
  const finish = (mode, lessons, extra = {}) => {
    // Only trust module grouping if most lessons got one.
    if (lessons.filter((l) => l.module).length < lessons.length / 2) lessons.forEach((l) => (l.module = ""));
    // Tab titles here read "Course | Community | Site" — the course comes first.
    const parts = (document.title || "").split(/\s+[|·–—]\s+/).map((s) => s.trim()).filter((s) => s && !/^whop$/i.test(s));
    debug.modules = [...new Set(lessons.map((l) => l.module))];
    return { mode, lessons, courseTitle: parts[0] || null, debug, ...extra };
  };

  /* ---- A) lessons are links: same-depth siblings of the current URL ---- */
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
  function harvest(scope, test, headers) {
    const seen = new Set(); const els = []; const byEl = new Map();
    for (const x of anchors(scope)) {
      if (!test(x.u)) continue;
      const key = keyOf(x.u);
      if (seen.has(key)) continue;
      seen.add(key); els.push(x.a); byEl.set(x.a, x);
    }
    return walkOutline(scope, els, headers).map((it) => {
      const x = byEl.get(it.el);
      return { url: x.u.href, key: keyOf(x.u), title: it.title, module: it.module };
    });
  }

  const pat = findPattern();
  if (pat) {
    let scope = sidebarOf(pat.box);
    const byModule = new Map(); const headers = []; const seenKey = new Map();
    const absorb = (list) => {
      for (const l of list) {
        if (seenKey.has(l.key)) {
          const prev = seenKey.get(l.key);
          if (!prev.title && l.title) prev.title = l.title; // first seen while hidden
          continue;
        }
        seenKey.set(l.key, l);
        if (!byModule.has(l.module)) byModule.set(l.module, []);
        byModule.get(l.module).push(l);
      }
      debug.harvests.push(list.length);
    };
    absorb(harvest(scope, pat.test, headers));
    // Open each collapsed module one at a time (works with one-open-at-a-time accordions).
    const isToggle = (el) => !(el.tagName === "A" && el.getAttribute("href") && !el.getAttribute("href").startsWith("#"));
    const toggles = [...scope.querySelectorAll('[aria-expanded="false"], details:not([open]) > summary')].filter(isToggle);
    for (const t of toggles.slice(0, 100)) {
      if (!t.isConnected || t.getAttribute("aria-expanded") === "true") continue;
      try { t.click(); debug.clicks++; } catch (e) { continue; }
      await wait(450);
      if (!scope.isConnected) { const p = findPattern(); if (!p) break; scope = sidebarOf(p.box); }
      absorb(harvest(scope, pat.test, headers));
    }
    // Modules in sidebar order (headings stay visible even when collapsed);
    // lessons that appear before any module name come first.
    const rank = (m) => (m === "" ? -1 : headers.indexOf(m));
    const mods = [...byModule.keys()].sort((a, b) => rank(a) - rank(b));
    const lessons = [];
    for (const m of mods) for (const l of byModule.get(m)) lessons.push({ url: l.url, title: l.title, module: l.module });
    debug.k = pat.k;
    debug.scope = scope.tagName.toLowerCase();
    if (lessons.length >= 2) return finish("link", lessons);
  }

  /* ---- B) lessons are buttons that switch the video in place (e.g. Whop) ---- */
  // The lesson list = the biggest group of look-alike clickable rows inside a
  // sidebar. "Look-alike" tolerates the current lesson having extra classes.
  const classesOf = (el) => new Set((typeof el.className === "string" ? el.className : "").split(/\s+/).filter(Boolean));
  const jaccard = (a, b) => { let i = 0; for (const x of a) if (b.has(x)) i++; const u = a.size + b.size - i; return u ? i / u : 1; };
  let best = null;
  for (const region of document.querySelectorAll(REGION)) {
    const els = [...region.querySelectorAll(CLICKABLE)]
      .filter((el) => !el.hasAttribute("aria-expanded") && /[a-z]/i.test(el.innerText || el.textContent || ""));
    const byTag = new Map();
    for (const el of els) {
      const k = el.tagName + "|" + (el.getAttribute("role") || "");
      if (!byTag.has(k)) byTag.set(k, []);
      byTag.get(k).push(el);
    }
    for (const group of byTag.values()) {
      if (group.length < 3) continue;
      const counts = new Map();
      for (const el of group) { const c = [...classesOf(el)].sort().join(" "); counts.set(c, (counts.get(c) || 0) + 1); }
      // Try the most common class sets as the "typical" row; score by size times
      // text length (lesson titles are long; icon/"Save" buttons are short).
      for (const [c] of [...counts.entries()].sort((p, q) => q[1] - p[1]).slice(0, 5)) {
        const typical = new Set(c.split(" ").filter(Boolean));
        // 0.5 still admits the current lesson's extra "active" styling.
        const members = group.filter((el) => jaccard(classesOf(el), typical) >= 0.5);
        if (members.length < 3) continue;
        const avgText = members.reduce((n, el) => n + (el.innerText || el.textContent || "").trim().length, 0) / members.length;
        const score = members.length * Math.min(avgText, 120); // many rows AND real titles
        if (!best || score > best.score) best = { region, els: members, score };
      }
    }
  }
  if (!best) return { lessons: [], courseTitle: null, debug };
  const items = walkOutline(best.region, best.els);
  // Tag each lesson so it can be clicked later, one by one.
  items.forEach((it, i) => it.el.setAttribute("data-manifest-lesson", String(i)));
  debug.scope = best.region.tagName.toLowerCase();
  return finish("click", items.map((it, i) => ({ idx: i, title: it.title, module: it.module })), { frameUrl: here.href });
}

/* Runs INSIDE the course tab (click-through mode): open lesson #i. */
function clickLesson(i, title) {
  document.querySelectorAll("video").forEach((v) => { try { v.pause(); } catch (e) {} }); // stop the previous lesson
  let el = document.querySelector(`[data-manifest-lesson="${i}"]`);
  if (!el && title) {
    // The list was re-rendered and lost our tags: find the lesson by its title.
    const norm = (s) => (s || "").replace(/\s+/g, " ").trim().toLowerCase();
    const want = norm(title);
    el = [...document.querySelectorAll("button, [role=button], [role=link], [role=treeitem], li[tabindex], div[tabindex]")]
      .find((b) => norm(b.innerText).includes(want));
  }
  if (!el) return false;
  el.scrollIntoView({ block: "center" });
  el.click();
  return true;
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
  const btn = [...document.querySelectorAll('button[aria-label], [class*="play-button" i], [data-testid*="play" i]')]
    .find((b) => /\bplay\b/i.test(b.getAttribute("aria-label") || "") || !b.hasAttribute("aria-label"));
  if (btn) { try { btn.click(); } catch (e) {} }
}

/* ======================================================================= */
/* Page logic                                                              */
/* ======================================================================= */
function show(id, on = true) { $(id).classList.toggle("hidden", !on); }
function showError(msg) { $("runError").textContent = msg; show("runError"); }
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
    const t = document.createElement("span"); t.className = "t"; t.title = item.title;
    const tt = document.createElement("span"); tt.textContent = item.title;
    const why = document.createElement("small"); why.className = "hidden";
    t.append(tt, why);
    const s = document.createElement("span"); s.className = "s";
    row.append(n, t, s);
    list.appendChild(row);
    item.el = row;
    item.sEl = s;
    item.whyEl = why;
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
  // Say why a lesson didn't download, right under its title.
  const why = ["error", "novideo", "drm"].includes(item.status) && item.note;
  item.whyEl.textContent = why || "";
  item.whyEl.className = why ? (item.status === "novideo" ? "novideo" : "") : "hidden";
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
  let wasActive = null;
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
          [wasActive] = await chrome.tabs.query({ active: true, windowId: tab.windowId });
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
    if (focused && wasActive && wasActive.id !== tab.id) { try { await chrome.tabs.update(wasActive.id, { active: true }); } catch (e) {} }
  }
}

/** Click-through mode: open lesson #idx in the course tab itself and catch the
 *  stream its player loads. Returns { stream, referer, clicked }. */
async function captureByClick(item) {
  const found = [];
  let lastAt = 0;
  const onReq = (d) => {
    if (/^https?:/.test(d.url) && STREAM_RE.test(d.url) && !USED.has(streamKey(d.url)) && !found.includes(d.url)) {
      found.push(d.url); lastAt = Date.now();
    }
  };
  chrome.webRequest.onBeforeRequest.addListener(onReq, { urls: ["<all_urls>"], tabId: SRC_TAB });
  try {
    const target = { tabId: SRC_TAB, ...(SCAN.frameId ? { frameIds: [SCAN.frameId] } : {}) };
    const [{ result: clicked }] = await chrome.scripting.executeScript({ target, func: clickLesson, args: [item.idx, item.title] });
    if (!clicked) return { stream: null, clicked: false };
    const t0 = Date.now();
    let nudged = false;
    while (Date.now() - t0 < 30000) {
      await sleep(500);
      if (found.length && Date.now() - lastAt > 1500) break; // master + renditions have settled
      if (!found.length && !nudged && Date.now() - t0 > 6000) {
        nudged = true; // some players only load the stream once playback starts
        try { await chrome.scripting.executeScript({ target: { tabId: SRC_TAB, allFrames: true }, func: nudgePlay }); } catch (e) {}
      }
    }
    const tab = await chrome.tabs.get(SRC_TAB);
    return { stream: pickStream(found), referer: tab.url, clicked: true };
  } finally {
    chrome.webRequest.onBeforeRequest.removeListener(onReq);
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
  $("backBtn").disabled = true;
  show("startBtn", false); show("retryBtn", false); show("stopBtn"); show("progress"); show("summary", false); show("runError", false);
  $("stopBtn").disabled = false;
  $("stopBtn").textContent = "Stop after this lesson";
  $("course").disabled = true; $("quality").disabled = true;
  const course = $("course").value.trim() || "Course";
  const quality = $("quality").value;
  let missedClicks = 0;
  let sameErr = { msg: "", n: 0 }; // the same failure over and over = something global is wrong
  const failed = (item, status, msg) => {
    mark(item, status, msg);
    sameErr = sameErr.msg === msg ? { msg, n: sameErr.n + 1 } : { msg, n: 1 };
    if (status === "error" && sameErr.n >= 3) {
      STOP = true;
      showError(`Stopped: the last 3 lessons all failed with “${msg}” — fix that, then press Continue.`);
    }
  };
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
      let stream, referer = item.url;
      if (SCAN.mode === "click") {
        const c = await captureByClick(item);
        if (!c.clicked) {
          mark(item, "error", "Couldn't find this lesson in the course tab.");
          // Twice in a row = the course tab was navigated away or closed: stop cleanly.
          if (++missedClicks >= 2) { STOP = true; showError("Lost the lesson list — go back to the course in that tab, then press Continue."); break; }
          continue;
        }
        missedClicks = 0;
        stream = c.stream; referer = c.referer;
      } else {
        stream = await captureStream(item.url);
      }
      if (!stream) { mark(item, "novideo", "No video stream found on this lesson."); continue; }
      USED.add(streamKey(stream));

      mark(item, "busy", "starting download…");
      const { r, d } = await mPost(BASE, "/course/item", { ...body, url: stream, referer });
      if (r.status === 404) { mark(item, "pending"); STOP = true; outdated(); break; }
      if (!r.ok) {
        const msg = (d && d.error) || `Manifest couldn't start it (HTTP ${r.status}).`;
        if (/DRM/.test(msg)) mark(item, "drm", msg); else failed(item, "error", msg);
        continue;
      }
      if (d.skipped) { mark(item, "skipped"); continue; }
      const res = await waitJob(d.job_id, item);
      if (res.ok) { mark(item, "done"); sameErr = { msg: "", n: 0 }; }
      else if (/DRM/.test(res.error)) mark(item, "drm", res.error);
      else failed(item, "error", res.error);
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
  $("backBtn").disabled = false;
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
  if (pending) lines.push(`⏸ ${pending} not started — press Continue to pick up from here`);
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

/** The open Manifest app is older than this extension (no course routes yet). */
function outdated() {
  for (const id of ["scanning", "setup", "progress", "fatal", "offline"]) show(id, false);
  show("outdated");
}
async function courseApiReady() {
  try { const { r } = await mPost(BASE, "/course/exists", {}); return r.status !== 404; } catch (e) { return false; }
}

async function init() {
  BASE = await manifestBase();
  if (!BASE) { show("scanning", false); show("offline"); return; }
  if (!(await courseApiReady())) { outdated(); return; }
  if (!Number.isFinite(SRC_TAB)) { fatal("Open a lesson in the course, then start this from the Manifest button."); return; }
  try {
    const src = await chrome.tabs.get(SRC_TAB);
    $("scanMsg").textContent = `Scanning the course outline on ${new URL(src.url).hostname}…`;
  } catch (e) { fatal("The course tab was closed. Open a lesson and try again."); return; }

  try {
    // The lesson list may live in an embedded frame (Whop runs apps in iframes),
    // so scan every frame and keep the one that found the most lessons.
    const results = await chrome.scripting.executeScript({ target: { tabId: SRC_TAB, allFrames: true }, func: scanCourse });
    SCANS = results.filter((r) => r.result).map((r) => ({ ...r.result, frameId: r.frameId }));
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
  if (SCAN.mode === "click") show("clickNote");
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

if (IS_PANEL) {
  document.body.classList.add("in-panel");
  $("keepWhat").textContent = "this panel";
  show("backBtn");
}
$("backBtn").onclick = () => { if (!RUNNING) location.href = chrome.runtime.getURL("popup.html?panel=1"); };
$("recheckBtn").onclick = async () => {
  $("recheckBtn").disabled = true;
  BASE = await manifestBase();
  const ok = BASE && (await courseApiReady());
  $("recheckBtn").disabled = false;
  if (!ok) { $("recheckBtn").textContent = BASE ? "Still the old version — quit it fully (⌘Q)" : "Manifest isn't open"; return; }
  show("outdated", false);
  if (PLAN.length) { show("setup"); show("progress"); finish(); } // was mid-run: resume from here
  else { show("scanning"); init(); }
};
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
