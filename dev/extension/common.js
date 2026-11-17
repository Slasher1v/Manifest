"use strict";
// Shared by the background worker (importScripts), the popup and the course page.

const MANIFEST_BASES = ["http://127.0.0.1:8000", "http://localhost:8000"];
// Streaming playlists (HLS / DASH). Players like Whop's load these, then feed the
// video to a blob: URL — so the page never exposes a real file address.
const STREAM_RE = /\.(m3u8|mpd)(\?|#|$)/i;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The local Manifest address that answers, or null if Manifest isn't running. */
async function manifestBase() {
  for (const b of MANIFEST_BASES) {
    try { const r = await fetch(b + "/"); if (r && (r.ok || r.status)) return b; } catch (e) {}
  }
  return null;
}
async function mPost(base, path, body) {
  const r = await fetch(base + path, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  let d = null; try { d = await r.json(); } catch (e) {}
  return { r, d };
}
async function mGet(base, path) {
  try { const r = await fetch(base + path); return await r.json(); } catch (e) { return null; }
}

/** Prefer the master playlist (all qualities) over per-quality "rendition" lists. */
function pickStream(list) {
  if (!list || !list.length) return null;
  const masters = list.filter((u) => !/rendition|chunklist|media_\d|\/index_\d|_\d{3,4}p\.m3u8/i.test(u));
  const pool = masters.length ? masters : list;
  return pool[pool.length - 1]; // most recently loaded = the video being watched
}

/** Tab titles look like "Lesson | Course | Whop" — drop the site suffix. */
function cleanTitle(t) {
  return (t || "").replace(/\s*[|\-–—]\s*Whop\s*$/i, "").trim() || null;
}
