"""
Manifest — local video downloader.

A small Flask app that wraps yt-dlp to fetch quality/format options for any
supported social-media link, then downloads the chosen one locally (merging
with ffmpeg). Runs entirely on your machine — no cloud, no queue, no lag.
"""

import json
import os
import re
import shutil
import subprocess
import sys
import threading
import uuid
from email.message import Message
from pathlib import Path
from urllib.parse import urlparse

from flask import (
    Flask,
    jsonify,
    render_template,
    request,
    send_file,
)
import yt_dlp
from yt_dlp.networking import Request
from yt_dlp.utils import DownloadError, download_range_func

BASE_DIR = Path(__file__).resolve().parent
DOWNLOAD_DIR = BASE_DIR / "downloads"  # internal staging area (yt-dlp works here)
DOWNLOAD_DIR.mkdir(exist_ok=True)

# Finished files are moved here. Defaults to the OS "Downloads" folder; override
# with the MANIFEST_DOWNLOAD_DIR env var.
_sd = os.environ.get("MANIFEST_DOWNLOAD_DIR", "").strip()
SAVE_DIR = Path(_sd).expanduser() if _sd else (Path.home() / "Downloads")

# Which browser yt-dlp pulls cookies from, so it can use your logged-in session.
# Required to unlock YouTube HD format *listings* and age-gated/private content.
# (Note: cookies + a PO token are necessary but NOT sufficient if your network's
# path to YouTube's googlevideo CDN is itself blocked — that needs MANIFEST_PROXY.)
# Override with the env var:
#   MANIFEST_BROWSER=safari ./run.sh      (or chrome / firefox / brave / edge)
#   MANIFEST_BROWSER=none   ./run.sh      to disable cookies entirely
#
# Windows note: Chrome 127+ uses "AppBound" cookie encryption that blocks all
# external cookie readers (yt-dlp, password managers, etc) — see yt-dlp #10927
# / #15401. On Windows the launcher auto-prefers Firefox when it's installed.
# Fallback: export Chrome cookies via a "Get cookies.txt" extension and set
#   MANIFEST_COOKIES_FILE=C:\path\to\cookies.txt
# That bypasses browser-cookie extraction entirely and works with any browser.
_b = os.environ.get("MANIFEST_BROWSER", "chrome").strip().lower()
COOKIES_FROM_BROWSER = None if _b in ("", "none", "off", "false", "disable") else _b

_cf = os.environ.get("MANIFEST_COOKIES_FILE", "").strip()
COOKIES_FILE = _cf if _cf and os.path.isfile(_cf) else None

# Optional proxy for all yt-dlp traffic. Use this when your ISP/region blocks the
# YouTube media CDN (symptom: format list loads fine, but downloads 403). Accepts
# http/https/socks5, e.g.:
#   MANIFEST_PROXY=socks5://127.0.0.1:1080 ./run.sh
#   MANIFEST_PROXY=http://user:pass@host:port ./run.sh
PROXY = os.environ.get("MANIFEST_PROXY", "").strip() or None

# JavaScript runtime for YouTube's "n-challenge" (nsig) solver. Modern yt-dlp
# offloads this to an external runtime — Deno is the supported default. Without
# it YouTube returns only images / "Requested format is not available". We locate
# Deno and hand yt-dlp its explicit path so it works regardless of launch PATH.
if os.name == "nt":
    _deno_candidates = [
        os.path.join(os.environ.get("LOCALAPPDATA", ""), "Programs", "deno", "deno.exe"),
        os.path.join(os.environ.get("USERPROFILE", ""), ".deno", "bin", "deno.exe"),
        r"C:\Program Files\deno\deno.exe",
    ]
else:
    _deno_candidates = ["/opt/homebrew/bin/deno", "/usr/local/bin/deno"]
_deno = (
    shutil.which("deno")
    or next((p for p in _deno_candidates if p and os.path.exists(p)), None)
)
DENO_PATH = os.environ.get("MANIFEST_DENO", _deno) or None

PORT = int(os.environ.get("MANIFEST_PORT", "8000"))

app = Flask(__name__)


# --------------------------------------------------------------------------- #
# Claude connector — register Manifest as a LOCAL MCP server in Claude Desktop's
# config so it shows up under Settings → Connectors. Claude launches the MCP
# server (mcp_server.py) on demand over stdio, using this same venv Python, and
# it talks back to this app — reusing its cookies / token server / Deno. The UI
# "Connect to Claude" button drives the routes below (no URL, no https needed).
# --------------------------------------------------------------------------- #
def _claude_config_path():
    override = os.environ.get("MANIFEST_CLAUDE_CONFIG", "").strip()
    if override:
        return Path(override).expanduser()
    if sys.platform == "darwin":
        return Path.home() / "Library" / "Application Support" / "Claude" / "claude_desktop_config.json"
    if os.name == "nt":
        return Path(os.environ.get("APPDATA", "")) / "Claude" / "claude_desktop_config.json"
    return Path.home() / ".config" / "Claude" / "claude_desktop_config.json"


def _mcp_command():
    # The interpreter currently running Manifest IS the venv Python (has fastmcp),
    # so Claude can launch the MCP server with it directly — paths auto-detected.
    return sys.executable, [str(BASE_DIR / "mcp_server.py")]


@app.after_request
def _extension_cors(resp):
    """Allow the Manifest browser extension to call this local API. Only browser
    extension origins are permitted (not ordinary web pages), so a random site
    you visit can't drive your downloader."""
    origin = request.headers.get("Origin", "")
    if origin.startswith("chrome-extension://") or origin.startswith("moz-extension://"):
        resp.headers["Access-Control-Allow-Origin"] = origin
        resp.headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS"
        resp.headers["Access-Control-Allow-Headers"] = "Content-Type"
    return resp


# In-memory registry of running/finished download jobs.
# job_id -> {status, progress, speed, eta, title, filepath, error}
JOBS = {}
JOBS_LOCK = threading.Lock()


# --------------------------------------------------------------------------- #
# Helpers
# --------------------------------------------------------------------------- #
def _human_size(num):
    if not num:
        return None
    for unit in ("B", "KB", "MB", "GB", "TB"):
        if abs(num) < 1024.0:
            return f"{num:3.1f} {unit}"
        num /= 1024.0
    return f"{num:.1f} PB"


# yt-dlp colors its error messages with ANSI escape codes; those leak into the
# browser UI as garbled "[]​[0;31m..." text when we surface them via JSON.
_ANSI_RE = re.compile(r"\x1b\[[0-9;]*[a-zA-Z]")


def _clean(msg):
    return _ANSI_RE.sub("", msg or "").strip()


def _friendly_error(msg):
    """Turn yt-dlp's raw error into something a normal user can act on."""
    clean = _clean(msg)
    if "DPAPI" in clean or "Failed to decrypt" in clean:
        return (
            "Couldn't read your browser cookies on Windows. Chromium-based "
            "browsers (Chrome, Brave, Edge, Opera, Vivaldi…) since Chrome 127 "
            "encrypt cookies in a way no external app can read — this is "
            "yt-dlp issue #10927, and there's no workaround at that layer.\n"
            "\n"
            "Two fixes — pick whichever is easier:\n"
            "  A) Install Firefox, sign in to YouTube there once, then "
            "restart Manifest. The launcher auto-detects Firefox and you're "
            "done.\n"
            "  B) In your current browser, install the 'Get cookies.txt "
            "LOCALLY' extension, go to youtube.com (signed in), export "
            "cookies.txt, then start Manifest from PowerShell with:\n"
            "       $env:MANIFEST_COOKIES_FILE = 'C:\\path\\to\\cookies.txt'\n"
            "       .\\Manifest.bat"
        )
    if "drm" in clean.lower():
        return (
            "This video is DRM-protected — the platform encrypts it specifically "
            "to prevent downloading, so Manifest can't save it. Ask the creator "
            "for a downloadable copy, or check if the platform offers offline viewing."
        )
    if "blob url" in clean.lower():
        return (
            "Links starting with \"blob:\" point to something in your browser's "
            "memory, so that link only works inside the browser. Use the site's "
            "own Download button to save the file instead."
        )
    m = re.search(r"\[generic\].*Unable to download webpage: HTTP Error (401|403|410)", clean)
    if m:
        return (
            f"The site refused that link (error {m.group(1)}). It may have expired "
            "or need you to be signed in. Copy a fresh download link and paste it "
            "straight away. If it still fails, use the site's own Download button."
        )
    return f"Couldn't read that link: {clean}"


def _looks_like_cookie_failure(msg):
    m = _clean(msg).lower()
    return (
        "dpapi" in m
        or "failed to decrypt" in m
        or "could not copy" in m
        # macOS 27+ silently refuses other apps access to the browser's folder.
        # yt-dlp skips folders it can't read, so it reports the cookies as missing.
        # (Also what you get when the chosen browser just isn't installed.)
        or ("could not find" in m and "cookies database" in m)
    )


def _cookie_warning():
    """What to tell the user when we had to carry on without browser cookies."""
    if sys.platform == "darwin":
        return (
            "Manifest couldn't use your browser sign-in, so it's only showing "
            "what's publicly available. Private, members-only and age-gated "
            "videos (and some HD) may be missing. macOS 27 and later block "
            "apps from reading other apps' browser data."
        )
    return (
        "Couldn't read your browser cookies (Chromium-based browsers on "
        "Windows — Chrome, Brave, Edge, Opera, Vivaldi — encrypt cookies "
        "since Chrome 127). Showing what's publicly available; HD on "
        "YouTube and age-gated content may be missing.\n"
        "For full access: install Firefox + sign in there, OR export a "
        "cookies.txt from your browser and set MANIFEST_COOKIES_FILE."
    )


def _base_ydl_opts(referer=None):
    """Options shared by info-extraction and downloading. `referer` is the page
    a raw stream was found on (sent by the browser extension); many players'
    CDNs only serve the stream when the request says where it came from."""
    opts = {
        "quiet": True,
        "no_warnings": True,
        "noplaylist": True,  # one video at a time keeps the UX predictable
    }
    if referer:
        p = urlparse(referer)
        opts["http_headers"] = {"Referer": referer, "Origin": f"{p.scheme}://{p.netloc}"}
    if COOKIES_FILE:
        # Explicit file beats browser extraction; needed on Windows with Chrome 127+
        # where the encrypted cookie store can't be read by external programs.
        opts["cookiefile"] = COOKIES_FILE
    elif COOKIES_FROM_BROWSER:
        # (browser, profile, keyring, container) — only the browser is required.
        opts["cookiesfrombrowser"] = (COOKIES_FROM_BROWSER,)
    if PROXY:
        opts["proxy"] = PROXY
    if DENO_PATH:
        # Equivalent of CLI `--js-runtimes deno:<path>`.
        opts["js_runtimes"] = {"deno": {"path": DENO_PATH}}
    return opts


# --------------------------------------------------------------------------- #
# Direct file links (e.g. "Copy link address" on a site's Download button).
# These often have no extension, a generic type like application/octet-stream,
# and the real filename only in the Content-Disposition header, which yt-dlp
# doesn't use for generic types (it saves them as ".unknown_video").
# --------------------------------------------------------------------------- #
AUDIO_EXTS = {"mp3", "wav", "m4a", "aac", "flac", "ogg", "oga", "opus", "aiff", "aif", "wma", "weba", "mka"}
VIDEO_EXTS = {"mp4", "m4v", "mov", "webm", "mkv", "avi", "flv", "wmv", "mpg", "mpeg", "ts", "3gp", "ogv"}
MEDIA_EXTS = AUDIO_EXTS | VIDEO_EXTS


def _header_filename(headers):
    """(name, ext) the server suggests via Content-Disposition, or (None, None)."""
    value = headers.get("Content-Disposition")
    if not value:
        return None, None
    msg = Message()
    msg["Content-Disposition"] = value
    # Servers control this, so keep only the last path component.
    filename = re.split(r"[\\/]", msg.get_filename() or "")[-1]
    name, ext = os.path.splitext(filename)
    return name.strip() or None, ext.lstrip(".").lower() or None


def _sniff_ext(head):
    """Recognise a media file from its first bytes; None if it isn't one we know."""
    if head[:4] == b"RIFF":
        return {b"WAVE": "wav", b"AVI ": "avi"}.get(head[8:12])
    if head[4:8] == b"ftyp":
        return {b"M4A ": "m4a", b"M4B ": "m4a", b"qt  ": "mov"}.get(head[8:12], "mp4")
    if head[:3] == b"ID3":
        return "mp3"
    if len(head) > 1 and head[0] == 0xFF and head[1] & 0xE0 == 0xE0:
        return "aac" if head[1] & 0x06 == 0 else "mp3"
    return {b"fLaC": "flac", b"OggS": "ogg", b"\x1aE\xdf\xa3": "webm"}.get(head[:4])


class YoutubeDL(yt_dlp.YoutubeDL):
    """yt-dlp, plus the real name and type of direct file links."""

    _last_filename = (None, None)

    def urlopen(self, req):
        resp = super().urlopen(req)
        self._last_filename = _header_filename(resp.headers)
        return resp

    def process_video_result(self, info_dict, download=True):
        if info_dict.get("direct") and info_dict.get("extractor_key") == "Generic":
            self._describe_direct_file(info_dict)
        return super().process_video_result(info_dict, download=download)

    def _describe_direct_file(self, info):
        formats = info.get("formats") or [info]
        if len(formats) != 1:
            return
        fmt = formats[0]
        name, ext = self._last_filename
        if name:
            info["title"] = name
        if fmt.get("ext") in MEDIA_EXTS:
            return
        if ext not in MEDIA_EXTS:
            ext = self._sniff_link(fmt["url"], info.get("http_headers"))
        if ext:
            fmt["ext"] = info["ext"] = ext

    def _sniff_link(self, url, headers):
        try:
            req = Request(url, headers={**(headers or {}), "Range": "bytes=0-63"})
            with self.urlopen(req) as resp:
                return _sniff_ext(resp.read(64))
        except Exception:  # noqa: BLE001 — only a hint; the download reports real errors
            return None


def _extract_with_fallback(url, opts, download=False):
    """Run ydl.extract_info; if it fails because we can't read browser cookies,
    retry once with cookies disabled so public videos still work.
    Returns (info, cookie_fallback_used: bool)."""
    try:
        with YoutubeDL(opts) as ydl:
            return ydl.extract_info(url, download=download), False
    except DownloadError as e:
        if not _looks_like_cookie_failure(str(e)):
            raise
        if not ("cookiesfrombrowser" in opts or "cookiefile" in opts):
            raise
    # Strip cookies and retry once.
    retry_opts = {k: v for k, v in opts.items() if k not in ("cookiesfrombrowser", "cookiefile")}
    try:
        with YoutubeDL(retry_opts) as ydl:
            return ydl.extract_info(url, download=download), True
    except DownloadError as e:
        # Report the real problem, plus the fact that we weren't signed in.
        raise DownloadError(
            f"{e}\n\nNote: Manifest couldn't use your browser sign-in, so "
            "anything that needs a login won't work."
        ) from e


def extract_info(url, referer=None, title=None):
    """Probe a URL and return a normalized dict of formats — no download.
    `title` overrides the name for raw streams (which have no real title)."""
    opts = _base_ydl_opts(referer)
    info, cookie_fallback = _extract_with_fallback(url, opts)

    # Some extractors return a playlist even with noplaylist; take first entry.
    if info.get("_type") == "playlist" and info.get("entries"):
        info = info["entries"][0]

    formats = []
    seen = set()
    drm_seen = False
    # A direct file with a generic type has no format list: it *is* the format.
    for f in info.get("formats") or ([info] if info.get("direct") else []):
        if f.get("has_drm"):
            drm_seen = True  # encrypted by the platform — never offered
            continue
        # Skip storyboards / images / formats with no real media.
        if f.get("vcodec") == "none" and f.get("acodec") == "none":
            continue
        if f.get("ext") in ("mhtml",):
            continue

        has_video = f.get("vcodec") not in (None, "none")
        has_audio = f.get("acodec") not in (None, "none")

        if has_video:
            height = f.get("height")
            label = f"{height}p" if height else (f.get("format_note") or "video")
            fps = f.get("fps")
            if fps and fps >= 50:
                label += f"{int(fps)}"
            kind = "video" if has_audio else "video-only"
        elif has_audio:
            abr = f.get("abr")
            label = f"audio {int(abr)}kbps" if abr else "audio"
            kind = "audio"
        elif info.get("direct") and f.get("ext") in MEDIA_EXTS:
            # A plain file link: yt-dlp doesn't know its codecs, so go by type.
            is_audio = f.get("vcodec") == "none" or f["ext"] in AUDIO_EXTS
            label = kind = "audio" if is_audio else "video"
        else:
            continue

        filesize = f.get("filesize") or f.get("filesize_approx")
        key = (label, f.get("ext"), kind)
        if key in seen:
            continue
        seen.add(key)

        formats.append(
            {
                "format_id": f.get("format_id"),
                "label": label,
                "ext": f.get("ext"),
                "kind": kind,
                "height": f.get("height") or 0,
                "fps": f.get("fps") or 0,
                "abr": f.get("abr") or 0,
                "filesize": filesize,
                "filesize_h": _human_size(filesize),
                "vcodec": f.get("vcodec"),
                "acodec": f.get("acodec"),
            }
        )

    # Sort: video by height desc, then audio by bitrate desc, audio-only last.
    def sort_key(f):
        kind_rank = {"video": 0, "video-only": 1, "audio": 2}.get(f["kind"], 3)
        return (kind_rank, -f["height"], -f["abr"])

    formats.sort(key=sort_key)
    if not formats and drm_seen:
        raise DownloadError("This video is DRM protected")
    if not formats and info.get("direct"):
        raise DownloadError("That link isn't an audio or video file.")

    result = {
        "id": info.get("id"),
        "title": title or info.get("title"),
        "uploader": info.get("uploader") or info.get("channel"),
        "thumbnail": info.get("thumbnail"),
        "duration": info.get("duration"),
        "duration_string": info.get("duration_string"),
        "webpage_url": info.get("webpage_url") or url,
        "extractor": info.get("extractor_key"),
        "formats": formats,
        "has_transcript": _has_transcript(info),
    }
    if cookie_fallback:
        result["warning"] = _cookie_warning()
    return result


def _progress_hook(job_id):
    def hook(d):
        with JOBS_LOCK:
            job = JOBS.get(job_id)
            if not job:
                return
            status = d.get("status")
            if status == "downloading":
                total = d.get("total_bytes") or d.get("total_bytes_estimate")
                downloaded = d.get("downloaded_bytes", 0)
                job["status"] = "downloading"
                job["progress"] = round(downloaded / total * 100, 1) if total else 0
                job["speed"] = _human_size(d.get("speed")) and (
                    _human_size(d.get("speed")) + "/s"
                )
                job["eta"] = d.get("eta")
            elif status == "finished":
                # File finished downloading; ffmpeg merge/convert may follow.
                job["status"] = "processing"
                job["progress"] = 100

    return hook


def _unique_path(directory, filename):
    """Return a non-clobbering path in `directory` for `filename` (adds ' (2)' …)."""
    base, ext = os.path.splitext(filename)
    candidate = directory / filename
    n = 2
    while candidate.exists():
        candidate = directory / f"{base} ({n}){ext}"
        n += 1
    return candidate


def _unique_dir(directory, name):
    """Return a non-clobbering folder path in `directory` (adds ' (2)' …)."""
    candidate = directory / name
    n = 2
    while candidate.exists():
        candidate = directory / f"{name} ({n})"
        n += 1
    return candidate


def _sanitize_name(name, fallback="video", limit=150):
    """Strip characters illegal in filenames on macOS/Windows; cap length."""
    safe = re.sub(r'[\\/:*?"<>|]+', "_", name or "").strip()
    return safe[:limit] or fallback


def _clip_tag(start, end):
    """Filename-safe label for a trimmed section, e.g. '1m30s-2m05s'."""
    def fmt(t):
        t = int(round(t))
        return f"{t // 60}m{t % 60:02d}s"
    return f"{fmt(start)}-{fmt(end)}"


def _ydl_download(opts, url):
    """Download one URL, retrying once without cookies if the browser's cookie
    store can't be read. Returns the info dict."""
    return _extract_with_fallback(url, opts, download=True)[0]


# --------------------------------------------------------------------------- #
# Transcript / captions
# --------------------------------------------------------------------------- #
def _has_transcript(info):
    return bool(info.get("subtitles")) or bool(info.get("automatic_captions"))


def _pick_sub_lang(info, preferred=None):
    """Choose a subtitle track. Prefers manual over auto-captions, and English
    unless a language is requested. Returns (lang, is_auto) or (None, None)."""
    manual = list((info.get("subtitles") or {}).keys())
    auto = list((info.get("automatic_captions") or {}).keys())

    def match(langs):
        if not langs:
            return None
        if preferred:
            for l in langs:
                if l == preferred or l.split("-")[0] == preferred.split("-")[0]:
                    return l
            return None
        for l in langs:  # default: prefer English
            if l.startswith("en"):
                return l
        return langs[0]

    l = match(manual)
    if l:
        return l, False
    l = match(auto)
    if l:
        return l, True
    return None, None


def _subs_to_text(raw):
    """Flatten an .srt/.vtt caption file into a plain-text transcript."""
    out = []
    for ln in raw.splitlines():
        s = ln.strip()
        if not s or s.isdigit() or "-->" in s:
            continue
        if s.upper().startswith("WEBVTT") or s.startswith(("Kind:", "Language:", "NOTE ")):
            continue
        s = re.sub(r"<[^>]+>", "", s)      # inline timing / style tags
        s = re.sub(r"\{[^}]+\}", "", s)    # {\an8}-style tags
        s = s.strip()
        if s and (not out or out[-1] != s):  # drop consecutive duplicate lines
            out.append(s)
    return "\n".join(out).strip()


def fetch_transcript(url, preferred_lang=None):
    """Download just the captions for a URL and return them as plain text.
    Returns (title, lang, is_auto, text). Raises with a friendly message if
    the video has no transcript."""
    info, _ = _extract_with_fallback(url, _base_ydl_opts())
    if info.get("_type") == "playlist" and info.get("entries"):
        info = info["entries"][0]

    lang, is_auto = _pick_sub_lang(info, preferred_lang)
    if not lang:
        raise RuntimeError("This video has no transcript or captions available.")

    token = uuid.uuid4().hex[:12]
    opts = _base_ydl_opts()
    opts.update(
        {
            "skip_download": True,          # captions only — never the media
            "writesubtitles": True,
            "writeautomaticsub": True,
            "subtitleslangs": [lang],
            "subtitlesformat": "srt/vtt/best",
            "outtmpl": str(DOWNLOAD_DIR / f"{token}.%(ext)s"),
            "postprocessors": [{"key": "FFmpegSubtitlesConvertor", "format": "srt"}],
        }
    )
    _ydl_download(opts, url)

    subs = sorted(DOWNLOAD_DIR.glob(f"{token}*"), key=lambda p: p.stat().st_mtime, reverse=True)
    subs = [p for p in subs if p.suffix.lower() in (".srt", ".vtt")]
    if not subs:
        raise RuntimeError("Couldn't retrieve the captions for this video.")
    text = _subs_to_text(subs[0].read_text(encoding="utf-8", errors="replace"))
    for p in subs:  # clean up staging
        p.unlink(missing_ok=True)
    if not text:
        raise RuntimeError("The captions came back empty.")
    return (info.get("title") or "video"), lang, is_auto, text


def _run_transcript(job_id, url, lang=None):
    try:
        title, used_lang, is_auto, text = fetch_transcript(url, lang)
        safe = _sanitize_name(title)
        SAVE_DIR.mkdir(parents=True, exist_ok=True)
        dest = _unique_path(SAVE_DIR, f"{safe} (transcript).txt")
        dest.write_text(text, encoding="utf-8")
        with JOBS_LOCK:
            JOBS[job_id].update(
                {
                    "status": "done",
                    "progress": 100,
                    "filepath": str(dest),
                    "filename": dest.name,
                    "title": title,
                    "saved_dir": str(SAVE_DIR),
                    "transcript_lang": used_lang,
                    "transcript_auto": is_auto,
                }
            )
    except Exception as e:  # noqa: BLE001
        with JOBS_LOCK:
            JOBS[job_id].update({"status": "error", "error": _clean(str(e))})


def _run_download(job_id, url, format_selector, audio_only, clip=None, referer=None, title_override=None):
    outtmpl = str(DOWNLOAD_DIR / f"{job_id}.%(ext)s")
    opts = _base_ydl_opts(referer)
    opts.update(
        {
            "outtmpl": outtmpl,
            "format": format_selector,
            "progress_hooks": [_progress_hook(job_id)],
            "merge_output_format": "mp4",
        }
    )
    if clip:
        # Download only the requested time window. force_keyframes_at_cuts makes
        # the cut frame-accurate (re-encodes the boundary) instead of snapping to
        # the nearest keyframe. For range-capable sites (YouTube etc.) yt-dlp
        # fetches only the bytes for that window, so it's fast and small.
        start, end = clip
        opts["download_ranges"] = download_range_func(None, [(start, end)])
        opts["force_keyframes_at_cuts"] = True
    if audio_only:
        # Extract/convert the audio stream to mp3.
        opts["postprocessors"] = [
            {
                "key": "FFmpegExtractAudio",
                "preferredcodec": "mp3",
                "preferredquality": "0",
            }
        ]
        opts.pop("merge_output_format", None)

    try:
        info = _ydl_download(opts, url)
        if info.get("_type") == "playlist" and info.get("entries"):
            info = info["entries"][0]

        # Find the produced file (extension is decided by yt-dlp/ffmpeg).
        produced = sorted(
            DOWNLOAD_DIR.glob(f"{job_id}.*"),
            key=lambda p: p.stat().st_mtime,
            reverse=True,
        )
        if not produced:
            raise RuntimeError("Download finished but no output file was found.")

        filepath = produced[0]
        # Build a friendly filename from the title (cap length for the filesystem).
        title = title_override or info.get("title") or "video"
        safe = _sanitize_name(title)
        if clip:
            safe = f"{safe} [{_clip_tag(*clip)}]"
        nice_name = f"{safe}{filepath.suffix}"

        # Move the finished file out of staging into the user's Downloads folder.
        try:
            SAVE_DIR.mkdir(parents=True, exist_ok=True)
            dest = _unique_path(SAVE_DIR, nice_name)
            shutil.move(str(filepath), str(dest))
            filepath = dest
        except Exception:
            pass  # if the move fails, keep the staged file; /file can still serve it

        with JOBS_LOCK:
            JOBS[job_id].update(
                {
                    "status": "done",
                    "progress": 100,
                    "filepath": str(filepath),
                    "filename": filepath.name,
                    "title": title,
                    "saved_dir": str(SAVE_DIR),
                }
            )
    except DownloadError as e:
        with JOBS_LOCK:
            JOBS[job_id].update({"status": "error", "error": _friendly_error(str(e))})
    except Exception as e:  # noqa: BLE001 — surface anything to the UI
        with JOBS_LOCK:
            JOBS[job_id].update({"status": "error", "error": _clean(str(e))})


# --------------------------------------------------------------------------- #
# Course download — the browser extension walks a course lesson by lesson and
# sends each lesson's stream here. Files land in a stable structure so a re-run
# skips what's already saved (resumable):
#   Downloads/<Course>/<NN - Module>/<NN - Lesson>.mp4
# --------------------------------------------------------------------------- #
def _course_dest(b):
    course = _sanitize_name(b.get("course"), fallback="Course", limit=100)
    folder = SAVE_DIR / course
    module = (b.get("module") or "").strip()
    if module:
        mi = int(b.get("module_index") or 0)
        folder = folder / f"{mi:02d} - {_sanitize_name(module, fallback='Module', limit=100)}"
    li = int(b.get("lesson_index") or 0)
    title = _sanitize_name(b.get("title"), fallback=f"Lesson {li}", limit=120)
    return folder / f"{li:02d} - {title}.mp4"


# Video that plays everywhere (QuickTime, Premiere, After Effects, phones):
# H.264 video + AAC audio. Sites like YouTube rank AV1/VP9 + Opus higher, and
# those land in an .mp4 that many Macs and editors can't play.
_H264 = "[vcodec^=avc1]"
_AAC = "[acodec^=mp4a]"


def _quality_selector(quality):
    """'best' (default) → best H.264/AAC, else best available; '720' / '720p' →
    the same at or below that height; 'max' → highest quality in any codec."""
    q = str(quality or "").lower()
    if q == "max":
        return "bv*+ba/b"
    digits = "".join(c for c in q if c.isdigit())
    cap = f"[height<={int(digits)}]" if digits else ""
    return (
        f"bv*{_H264}{cap}+ba{_AAC}/b{_H264}{cap}"  # plays everywhere
        f"/bv*{cap}+ba/b{cap}"                    # site has no H.264 at that size
        "/bv*+ba/b"
    )


def _video_only_selector(format_id):
    """A video-only stream the user picked, plus audio — AAC where possible."""
    return f"{format_id}+ba{_AAC}/{format_id}+ba/{format_id}"


def _run_course_item(job_id, url, referer, selector, dest):
    opts = _base_ydl_opts(referer)
    opts.update(
        {
            "outtmpl": str(DOWNLOAD_DIR / f"{job_id}.%(ext)s"),
            "format": selector,
            "progress_hooks": [_progress_hook(job_id)],
            "merge_output_format": "mp4",
        }
    )
    try:
        _ydl_download(opts, url)
        produced = sorted(
            DOWNLOAD_DIR.glob(f"{job_id}.*"), key=lambda p: p.stat().st_mtime, reverse=True
        )
        if not produced:
            raise RuntimeError("Download finished but no output file was found.")
        dest.parent.mkdir(parents=True, exist_ok=True)
        final = dest.with_suffix(produced[0].suffix)
        shutil.move(str(produced[0]), str(final))
        with JOBS_LOCK:
            JOBS[job_id].update(
                {"status": "done", "progress": 100, "filepath": str(final),
                 "filename": final.name, "title": dest.stem, "saved_dir": str(final.parent)}
            )
    except DownloadError as e:
        with JOBS_LOCK:
            JOBS[job_id].update({"status": "error", "error": _friendly_error(str(e))})
    except Exception as e:  # noqa: BLE001
        with JOBS_LOCK:
            JOBS[job_id].update({"status": "error", "error": _clean(str(e))})


def _multi_hook(job_id):
    """Progress hook for batch downloads — tracks the CURRENT item's progress."""
    def hook(d):
        with JOBS_LOCK:
            job = JOBS.get(job_id)
            if not job:
                return
            status = d.get("status")
            if status == "downloading":
                total = d.get("total_bytes") or d.get("total_bytes_estimate")
                downloaded = d.get("downloaded_bytes", 0)
                job["progress"] = round(downloaded / total * 100, 1) if total else 0
                job["speed"] = _human_size(d.get("speed")) and (_human_size(d.get("speed")) + "/s")
                job["eta"] = d.get("eta")
                info = d.get("info_dict") or {}
                if info.get("title"):
                    job["current_title"] = info["title"]
            elif status == "finished":
                job["progress"] = 100
    return hook


def _run_multi_download(job_id, urls, folder_name, quality=None):
    """Download several URLs into one user-named folder. `quality` is one of
    'best' (default), '1080' / '720' / '480', 'max' or 'audio' (MP3)."""
    safe_folder = _sanitize_name(folder_name, fallback="Manifest Batch", limit=100)
    try:
        SAVE_DIR.mkdir(parents=True, exist_ok=True)
        target = _unique_dir(SAVE_DIR, safe_folder)
        target.mkdir(parents=True, exist_ok=True)
    except Exception as e:  # noqa: BLE001
        with JOBS_LOCK:
            JOBS[job_id].update({"status": "error", "error": _clean(str(e))})
        return

    completed, failed = [], []
    for i, url in enumerate(urls, 1):
        with JOBS_LOCK:
            JOBS[job_id].update(
                {"status": "downloading", "index": i, "progress": 0,
                 "current_title": None, "speed": None, "eta": None}
            )
        opts = _base_ydl_opts()
        opts.update(
            {
                "outtmpl": str(target / "%(title).150B.%(ext)s"),
                "format": _quality_selector(quality),
                "merge_output_format": "mp4",
                "progress_hooks": [_multi_hook(job_id)],
            }
        )
        if quality == "audio":
            opts["format"] = "ba/b"
            opts.pop("merge_output_format")
            opts["postprocessors"] = [
                {"key": "FFmpegExtractAudio", "preferredcodec": "mp3", "preferredquality": "0"}
            ]
        try:
            info = _ydl_download(opts, url)
            if info.get("_type") == "playlist" and info.get("entries"):
                info = info["entries"][0]
            completed.append(info.get("title") or url)
        except Exception as e:  # noqa: BLE001 — one bad link shouldn't kill the batch
            error = _friendly_error(str(e)) if isinstance(e, DownloadError) else _clean(str(e))
            failed.append({"url": url, "error": error})
        with JOBS_LOCK:
            JOBS[job_id].update({"completed": list(completed), "failed": list(failed)})

    with JOBS_LOCK:
        JOBS[job_id].update(
            {
                "status": "done",
                "progress": 100,
                "filepath": str(target),
                "filename": target.name,
                "saved_dir": str(target),
                "folder": target.name,
                "completed": completed,
                "failed": failed,
            }
        )


# --------------------------------------------------------------------------- #
# Routes
# --------------------------------------------------------------------------- #
@app.route("/")
def index():
    return render_template("index.html")


@app.route("/mcp/status")
def mcp_status():
    """Is Manifest currently registered in Claude Desktop's config?"""
    cfg = _claude_config_path()
    connected = False
    if cfg.exists():
        try:
            data = json.loads(cfg.read_text(encoding="utf-8"))
            connected = "manifest" in ((data or {}).get("mcpServers") or {})
        except Exception:  # noqa: BLE001
            connected = False
    return jsonify({"connected": connected, "claude_installed": cfg.parent.exists()})


@app.route("/mcp/connect", methods=["POST"])
def mcp_connect():
    """Add Manifest to Claude Desktop's local MCP servers (one-click setup)."""
    cfg = _claude_config_path()
    if not cfg.parent.exists():
        return jsonify({"error": "Claude Desktop wasn't found on this computer."}), 400
    data = {}
    if cfg.exists():
        try:
            data = json.loads(cfg.read_text(encoding="utf-8"))
        except Exception:  # noqa: BLE001 — malformed/empty; we'll start fresh but keep a backup
            data = {}
        try:
            cfg.with_name(cfg.name + ".manifest-bak").write_text(
                cfg.read_text(encoding="utf-8"), encoding="utf-8"
            )
        except Exception:  # noqa: BLE001
            pass
    if not isinstance(data, dict):
        data = {}
    cmd, args = _mcp_command()
    data.setdefault("mcpServers", {})
    data["mcpServers"]["manifest"] = {"command": cmd, "args": args}
    try:
        cfg.write_text(json.dumps(data, indent=2), encoding="utf-8")
    except Exception as e:  # noqa: BLE001
        return jsonify({"error": _clean(str(e))}), 500
    return jsonify({"ok": True})


@app.route("/mcp/disconnect", methods=["POST"])
def mcp_disconnect():
    """Remove Manifest from Claude Desktop's config."""
    cfg = _claude_config_path()
    if cfg.exists():
        try:
            data = json.loads(cfg.read_text(encoding="utf-8"))
            if isinstance(data, dict) and "mcpServers" in data:
                data["mcpServers"].pop("manifest", None)
                if not data["mcpServers"]:
                    del data["mcpServers"]
                cfg.write_text(json.dumps(data, indent=2), encoding="utf-8")
        except Exception:  # noqa: BLE001
            pass
    return jsonify({"ok": True})


@app.route("/bg.jpg")
def background():
    """Serve the app background (lives in templates/ so it rides the updater)."""
    return send_file(BASE_DIR / "templates" / "bg.jpg")


@app.route("/api/transcript", methods=["GET", "POST"])
def api_transcript():
    """Synchronous transcript fetch — returns the text inline. Used by the
    Manifest MCP server so Claude can read a video's transcript directly."""
    body = request.json if request.is_json else {}
    url = (request.values.get("url") or body.get("url") or "").strip()
    lang = request.values.get("lang") or body.get("lang")
    if not url:
        return jsonify({"error": "Missing url."}), 400
    try:
        title, used_lang, is_auto, text = fetch_transcript(url, lang)
        return jsonify({"title": title, "lang": used_lang, "auto": is_auto,
                        "chars": len(text), "text": text})
    except DownloadError as e:
        return jsonify({"error": _friendly_error(str(e))}), 400
    except Exception as e:  # noqa: BLE001
        return jsonify({"error": _clean(str(e))}), 400


@app.route("/info", methods=["POST"])
def info():
    body = request.json or {}
    url = (body.get("url") or "").strip()
    if not url:
        return jsonify({"error": "Please paste a link."}), 400
    try:
        data = extract_info(url, referer=body.get("referer"), title=body.get("title"))
        return jsonify(data)
    except DownloadError as e:
        return jsonify({"error": _friendly_error(str(e))}), 400
    except Exception as e:  # noqa: BLE001
        return jsonify({"error": _clean(str(e))}), 500


@app.route("/download", methods=["POST"])
def download():
    body = request.json or {}
    url = (body.get("url") or "").strip()
    format_id = (body.get("format_id") or "").strip()
    kind = body.get("kind", "video")

    # Transcript-only: no format needed, runs its own job.
    if kind == "transcript":
        if not url:
            return jsonify({"error": "Missing url."}), 400
        job_id = uuid.uuid4().hex[:12]
        with JOBS_LOCK:
            JOBS[job_id] = {"status": "queued", "progress": 0, "error": None, "filepath": None}
        threading.Thread(
            target=_run_transcript, args=(job_id, url, body.get("lang")), daemon=True
        ).start()
        return jsonify({"job_id": job_id})

    if not url or not format_id:
        return jsonify({"error": "Missing url or format."}), 400

    audio_only = kind == "audio"
    if audio_only:
        selector = format_id
    elif kind == "video-only":
        # Pair the chosen video-only stream with the best available audio.
        selector = _video_only_selector(format_id)
    else:
        # Progressive stream already has audio.
        selector = format_id

    # Optional trim: download only the section between start & end (seconds).
    clip = None
    try:
        start = body.get("start")
        end = body.get("end")
        if start is not None and end is not None:
            start, end = float(start), float(end)
            if end > start >= 0:
                clip = (start, end)
    except (TypeError, ValueError):
        clip = None

    job_id = uuid.uuid4().hex[:12]
    with JOBS_LOCK:
        JOBS[job_id] = {
            "status": "queued",
            "progress": 0,
            "speed": None,
            "eta": None,
            "error": None,
            "filepath": None,
        }

    t = threading.Thread(
        target=_run_download,
        args=(job_id, url, selector, audio_only, clip, body.get("referer"), body.get("title")),
        daemon=True,
    )
    t.start()
    return jsonify({"job_id": job_id})


@app.route("/course/exists", methods=["POST"])
def course_exists():
    """Already saved? Lets a re-run skip a lesson without even opening it."""
    dest = _course_dest(request.json or {})
    found = [p for p in dest.parent.glob(f"{dest.stem}.*") if not p.name.endswith(".part")] if dest.parent.exists() else []
    return jsonify({"exists": bool(found)})


@app.route("/course/item", methods=["POST"])
def course_item():
    """Download one lesson's stream into the course folder structure."""
    b = request.json or {}
    url = (b.get("url") or "").strip()
    if not url:
        return jsonify({"error": "Missing url."}), 400
    dest = _course_dest(b)
    if dest.parent.exists() and any(
        not p.name.endswith(".part") for p in dest.parent.glob(f"{dest.stem}.*")
    ):
        return jsonify({"skipped": True})
    job_id = uuid.uuid4().hex[:12]
    with JOBS_LOCK:
        JOBS[job_id] = {"status": "queued", "progress": 0, "speed": None, "eta": None,
                        "error": None, "filepath": None}
    threading.Thread(
        target=_run_course_item,
        args=(job_id, url, b.get("referer"), _quality_selector(b.get("quality")), dest),
        daemon=True,
    ).start()
    return jsonify({"job_id": job_id})


@app.route("/course/reveal", methods=["POST"])
def course_reveal():
    """Open a course's folder (always resolved inside the Downloads folder)."""
    folder = SAVE_DIR / _sanitize_name((request.json or {}).get("course"), fallback="Course", limit=100)
    if not folder.is_dir():
        return jsonify({"error": "Folder not found."}), 404
    if sys.platform == "darwin":
        subprocess.run(["open", str(folder)], check=False)
    elif os.name == "nt":
        subprocess.run(["explorer", os.path.normpath(str(folder))], check=False)
    else:
        subprocess.run(["xdg-open", str(folder)], check=False)
    return jsonify({"ok": True})


@app.route("/download_multi", methods=["POST"])
def download_multi():
    body = request.json or {}
    raw = body.get("urls")
    if isinstance(raw, str):
        raw = raw.splitlines()
    urls = [u.strip() for u in (raw or []) if u and u.strip()]
    folder = (body.get("folder") or "").strip()
    if not urls:
        return jsonify({"error": "Paste at least one link."}), 400
    if not folder:
        return jsonify({"error": "Please name the folder for these videos."}), 400

    job_id = uuid.uuid4().hex[:12]
    with JOBS_LOCK:
        JOBS[job_id] = {
            "status": "queued",
            "multi": True,
            "total": len(urls),
            "index": 0,
            "progress": 0,
            "speed": None,
            "eta": None,
            "current_title": None,
            "completed": [],
            "failed": [],
            "folder": folder,
            "error": None,
            "filepath": None,
        }

    t = threading.Thread(
        target=_run_multi_download,
        args=(job_id, urls, folder, body.get("quality")),
        daemon=True,
    )
    t.start()
    return jsonify({"job_id": job_id})


@app.route("/progress/<job_id>")
def progress(job_id):
    with JOBS_LOCK:
        job = JOBS.get(job_id)
        if not job:
            return jsonify({"error": "Unknown job."}), 404
        # Don't leak filesystem path to the client.
        public = {k: v for k, v in job.items() if k != "filepath"}
    return jsonify(public)


@app.route("/file/<job_id>")
def file(job_id):
    with JOBS_LOCK:
        job = JOBS.get(job_id)
    if not job or job.get("status") != "done" or not job.get("filepath"):
        return jsonify({"error": "File not ready."}), 404
    return send_file(
        job["filepath"],
        as_attachment=True,
        download_name=job.get("filename", "download"),
    )


@app.route("/reveal/<job_id>")
def reveal(job_id):
    """Reveal the saved file in Finder / Explorer / file manager."""
    with JOBS_LOCK:
        job = JOBS.get(job_id)
    p = job.get("filepath") if job else None
    if not p or not os.path.exists(p):
        return jsonify({"error": "File not found."}), 404
    try:
        is_dir = os.path.isdir(p)
        if sys.platform == "darwin":
            # Open the folder itself (multi), or reveal the file in its folder.
            subprocess.run(["open", p] if is_dir else ["open", "-R", p], check=False)
        elif os.name == "nt":
            if is_dir:
                subprocess.run(["explorer", os.path.normpath(p)], check=False)
            else:
                subprocess.run(["explorer", "/select,", os.path.normpath(p)], check=False)
        else:
            subprocess.run(["xdg-open", p if is_dir else os.path.dirname(p)], check=False)
        return jsonify({"ok": True})
    except Exception as e:  # noqa: BLE001
        return jsonify({"error": str(e)}), 500


if __name__ == "__main__":
    # PORT is configurable so the sandbox build can run alongside the release
    # build (e.g. release on 8000, sandbox on 8001).
    print(f"\n  Manifest running →  http://127.0.0.1:{PORT}\n")
    app.run(host="127.0.0.1", port=PORT, debug=False, threaded=True)
