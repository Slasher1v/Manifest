"""
Manifest MCP server.

Exposes Manifest's downloader to Claude as MCP tools, so you can download
videos, clips, batches, and transcripts straight from a Claude conversation.

It talks to your **running** Manifest app over its local HTTP API
(http://127.0.0.1:8000 by default — override with MANIFEST_URL), so it reuses
Manifest's whole working stack: browser cookies, the YouTube token server, and
the Deno solver. Manifest must be open for these tools to work.

Run it with uv (no venv needed):
    uv run --with fastmcp python mcp_server.py
"""

import json
import os
import time
import urllib.error
import urllib.request
from typing import Optional

from fastmcp import FastMCP

BASE = os.environ.get("MANIFEST_URL", "http://127.0.0.1:8000").rstrip("/")
mcp = FastMCP("Manifest")


class ManifestError(Exception):
    pass


def _req(path, payload=None, timeout=900):
    """POST (if payload) or GET the Manifest API and return parsed JSON."""
    headers = {"Content-Type": "application/json"}
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(
        BASE + path, data=data, headers=headers,
        method="POST" if payload is not None else "GET",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.loads(r.read().decode())
    except urllib.error.HTTPError as e:
        try:
            msg = json.loads(e.read().decode()).get("error", str(e))
        except Exception:
            msg = str(e)
        raise ManifestError(msg)
    except urllib.error.URLError as e:
        raise ManifestError(
            f"Can't reach Manifest at {BASE}. Open the Manifest app first — it "
            f"must be running for downloads to work. ({e.reason})"
        )


def _info(url):
    d = _req("/info", {"url": url})
    if isinstance(d, dict) and d.get("error"):
        raise ManifestError(d["error"])
    return d


def _parse_time(s):
    if isinstance(s, (int, float)):
        return float(s)
    s = str(s).strip()
    if not s:
        return None
    if ":" in s:
        sec = 0.0
        for part in s.split(":"):
            sec = sec * 60 + float(part)
        return sec
    return float(s)


def _pick_format(info, quality, audio_only):
    fmts = info.get("formats", [])
    if audio_only:
        auds = [f for f in fmts if f["kind"] == "audio"]
        if not auds:
            raise ManifestError("No audio-only format available for this link.")
        return auds[0]
    vids = [f for f in fmts if f["kind"] in ("video", "video-only")]
    if not vids:
        raise ManifestError("No video format available for this link.")
    q = (quality or "best").lower().strip()
    if q not in ("best", "highest", "max", ""):
        digits = "".join(c for c in q if c.isdigit())
        if digits:
            match = [f for f in vids
                     if str(f.get("height")) == digits or f["label"].startswith(digits)]
            if match:
                return match[0]
    return vids[0]  # formats are already sorted best-first


def _run_job(payload):
    """Start a /download job and block until it finishes; return the final state."""
    job = _req("/download", payload)["job_id"]
    while True:
        time.sleep(1)
        p = _req(f"/progress/{job}")
        if p.get("status") == "done":
            return p
        if p.get("status") == "error":
            raise ManifestError(p.get("error", "download failed"))


# --------------------------------------------------------------------------- #
# Tools
# --------------------------------------------------------------------------- #
@mcp.tool()
def list_formats(url: str) -> dict:
    """List the available qualities/formats for a video link (YouTube, TikTok,
    Instagram, X, Reddit, and more). Also reports whether a transcript exists."""
    d = _info(url)
    return {
        "title": d.get("title"),
        "uploader": d.get("uploader"),
        "duration": d.get("duration_string"),
        "has_transcript": d.get("has_transcript"),
        "formats": [
            {"label": f["label"], "ext": f["ext"], "kind": f["kind"], "size": f.get("filesize_h")}
            for f in d.get("formats", [])
        ],
    }


@mcp.tool()
def download_video(url: str, quality: str = "best", audio_only: bool = False) -> dict:
    """Download a video to the user's Downloads folder. `quality` is 'best' or a
    height like '1080p' / '720p'. Set `audio_only=True` to save an mp3 instead."""
    info = _info(url)
    f = _pick_format(info, quality, audio_only)
    p = _run_job({"url": url, "format_id": f["format_id"], "kind": f["kind"]})
    return {"saved": p.get("filename"), "folder": p.get("saved_dir"), "title": p.get("title")}


@mcp.tool()
def download_clip(url: str, start: str, end: str, quality: str = "best") -> dict:
    """Download only a section of a video. `start` and `end` accept '1:30',
    '1:05:20', or plain seconds. Saved to the user's Downloads folder."""
    s, e = _parse_time(start), _parse_time(end)
    if s is None or e is None or e <= s:
        raise ManifestError("Invalid times — end must be after start (e.g. 1:30 to 2:00).")
    info = _info(url)
    f = _pick_format(info, quality, False)
    p = _run_job({"url": url, "format_id": f["format_id"], "kind": f["kind"], "start": s, "end": e})
    return {"saved": p.get("filename"), "folder": p.get("saved_dir")}


@mcp.tool()
def download_batch(urls: list[str], folder: str) -> dict:
    """Download several video links (best quality) into a NEW folder of the given
    name inside the user's Downloads."""
    job = _req("/download_multi", {"urls": urls, "folder": folder})["job_id"]
    while True:
        time.sleep(1)
        p = _req(f"/progress/{job}")
        if p.get("status") == "done":
            return {
                "folder": p.get("saved_dir"),
                "completed": p.get("completed"),
                "failed": [x.get("url") for x in (p.get("failed") or [])],
            }
        if p.get("status") == "error":
            raise ManifestError(p.get("error", "batch failed"))


@mcp.tool()
def get_transcript(url: str, lang: Optional[str] = None) -> dict:
    """Get a video's transcript as plain text — great for summarizing or quoting.
    Prefers real captions, falls back to auto-generated ones. `lang` is optional
    (e.g. 'en', 'es'); defaults to English or the first available."""
    d = _req("/api/transcript", {"url": url, "lang": lang})
    if d.get("error"):
        raise ManifestError(d["error"])
    return {"title": d.get("title"), "lang": d.get("lang"), "auto": d.get("auto"), "text": d.get("text")}


if __name__ == "__main__":
    # HTTP mode powers the Claude Desktop "custom connector" (paste-a-URL) flow;
    # stdio mode is for a classic local mcpServers/`claude mcp add` registration.
    if os.environ.get("MANIFEST_MCP_TRANSPORT", "stdio").lower() == "http":
        mcp.run(
            transport="http",
            host="127.0.0.1",
            port=int(os.environ.get("MANIFEST_MCP_PORT", "4417")),
        )
    else:
        mcp.run()
