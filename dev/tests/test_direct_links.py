"""Pasted direct download links, end to end: a real local HTTP server that acts
like a signed-link file host, real yt-dlp and real ffmpeg. Needs ffmpeg on PATH.
Run: <engine venv>/bin/python dev/tests/test_direct_links.py
"""
import http.server
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

OUT = Path(tempfile.mkdtemp(prefix="manifest-out-"))
os.environ["MANIFEST_DOWNLOAD_DIR"] = str(OUT)
os.environ["MANIFEST_BROWSER"] = "none"
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "DESIGN"))
import app  # noqa: E402

# Small real media files, made fresh for each run.
M = Path(tempfile.mkdtemp(prefix="manifest-media-"))
for args in (["-f", "lavfi", "-i", "sine=frequency=440:duration=1", "a.wav"],
             ["-i", "a.wav", "a.mp3"], ["-i", "a.wav", "a.m4a"],
             ["-f", "lavfi", "-i", "testsrc=size=160x90:rate=10:duration=1", "-i", "a.wav",
              "-shortest", "-pix_fmt", "yuv420p", "v.mp4"]):
    subprocess.run(["ffmpeg", "-v", "error", "-y", *args], cwd=M, check=True)

SIG = "X-Amz-Signature=ab%2Fcd%2Bef%3D%3D&name=My%20Show"
OCT = "binary/octet-stream"
# path -> (file or bytes, Content-Type, Content-Disposition)
R = {
    "/a.wav": ("a.wav", "audio/wav", None), "/a.mp3": ("a.mp3", "audio/mpeg", None),
    "/v.mp4": ("v.mp4", "video/mp4", None),
    "/named/0f3c": ("a.wav", OCT, 'attachment; filename="My Episode.wav"'),
    "/utf8/0f3c": ("v.mp4", OCT, "attachment; filename*=UTF-8''Caf%C3%A9%20Clip.mp4"),
    "/bare/wav": ("a.wav", OCT, None), "/bare/mp4": ("v.mp4", OCT, None), "/bare/m4a": ("a.m4a", OCT, None),
    "/typed/0f3c": ("a.wav", "audio/wav", 'attachment; filename="Typed Name.wav"'),
    "/download.php": ("a.wav", "audio/wav", None),
    "/evil/1": ("v.mp4", OCT, 'attachment; filename="../../evil.sh"'),
    "/doc/1": (b"PK\x03\x04" + b"\0" * 900, OCT, 'attachment; filename="notes.zip"'),
}


class H(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *a):
        pass

    def deny(self, code):
        self.send_response(code)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_HEAD(self):
        self.deny(403)  # presigned GET links reject HEAD

    def do_GET(self):
        path, _, q = self.path.partition("?")
        if path == "/hop":
            self.send_response(302)
            self.send_header("Location", "/named/0f3c?" + SIG)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        if path not in R or q != SIG:  # the signature must arrive byte for byte
            return self.deny(403)
        src, ct, cd = R[path]
        data = src if isinstance(src, bytes) else (M / src).read_bytes()
        rng = self.headers.get("Range")
        a, b = 0, len(data) - 1
        if rng:
            x, _, y = rng.split("=")[1].partition("-")
            a, b = int(x), (min(int(y), b) if y else b)
        self.send_response(206 if rng else 200)
        if rng:
            self.send_header("Content-Range", f"bytes {a}-{b}/{len(data)}")
        self.send_header("Content-Type", ct)
        self.send_header("Content-Length", str(b - a + 1))
        if cd:
            self.send_header("Content-Disposition", cd)
        self.end_headers()
        try:
            self.wfile.write(data[a:b + 1])
        except (BrokenPipeError, ConnectionResetError):
            pass


srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
threading.Thread(target=srv.serve_forever, daemon=True).start()
B = f"http://127.0.0.1:{srv.server_port}"
c = app.app.test_client()


def url(p):
    return f"{B}{p}?{SIG}"


def codecs(p):
    out = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "stream=codec_type",
                          "-of", "csv=p=0", str(p)], capture_output=True, text=True).stdout
    return out.split()


class Direct(unittest.TestCase):
    def setUp(self):
        for p in OUT.iterdir():
            shutil.rmtree(p) if p.is_dir() else p.unlink()

    def info(self, u):
        r = c.post("/info", json={"url": u})
        return r.status_code, r.get_json()

    def wait(self, jid):
        for _ in range(150):
            p = c.get(f"/progress/{jid}").get_json()
            if p["status"] in ("done", "error"):
                return p
            time.sleep(.1)
        self.fail("timed out")

    def grab(self, u, kind):
        code, d = self.info(u)
        self.assertEqual(code, 200, d)
        self.assertEqual([f["kind"] for f in d["formats"]], [kind], d)
        f = d["formats"][0]  # the same body the Manifest page sends
        j = c.post("/download", json={"url": d["webpage_url"], "format_id": f["format_id"],
                                      "kind": f["kind"]}).get_json()
        p = self.wait(j["job_id"])
        self.assertEqual(p["status"], "done", p)
        files = [x.name for x in OUT.iterdir()]
        self.assertEqual(len(files), 1)
        return d, files[0]

    def test_mp3(self):
        self.assertEqual(self.grab(url("/a.mp3"), "audio")[1], "a.mp3")

    def test_wav(self):
        _, n = self.grab(url("/a.wav"), "audio")
        self.assertEqual(n, "a.mp3")
        self.assertEqual(codecs(OUT / n), ["audio"])

    def test_mp4(self):
        _, n = self.grab(url("/v.mp4"), "video")
        self.assertEqual(n, "v.mp4")
        self.assertEqual(sorted(codecs(OUT / n)), ["audio", "video"])

    def test_generic_type_uses_server_filename(self):
        d, n = self.grab(url("/named/0f3c"), "audio")
        self.assertEqual((d["title"], d["formats"][0]["ext"], n), ("My Episode", "wav", "My Episode.mp3"))

    def test_audio_type_uses_server_filename(self):
        d, n = self.grab(url("/typed/0f3c"), "audio")
        self.assertEqual((d["title"], n), ("Typed Name", "Typed Name.mp3"))

    def test_utf8_filename_video(self):
        self.assertEqual(self.grab(url("/utf8/0f3c"), "video")[1], "Café Clip.mp4")

    def test_redirect_to_signed_link(self):
        self.assertEqual(self.grab(B + "/hop", "audio")[1], "My Episode.mp3")

    def test_no_hints_wav(self):
        self.assertTrue(self.grab(url("/bare/wav"), "audio")[1].endswith(".mp3"))

    def test_no_hints_m4a(self):
        self.assertTrue(self.grab(url("/bare/m4a"), "audio")[1].endswith(".mp3"))

    def test_no_hints_mp4(self):
        self.assertTrue(self.grab(url("/bare/mp4"), "video")[1].endswith(".mp4"))

    def test_script_extension_in_link(self):
        self.assertEqual(self.grab(url("/download.php"), "audio")[1], "download.mp3")

    def test_unsafe_server_filename(self):
        _, n = self.grab(url("/evil/1"), "video")
        self.assertTrue(n.endswith(".mp4"), n)
        self.assertNotIn("/", n)
        self.assertNotIn("..", n)

    def test_not_media_is_explained(self):
        code, d = self.info(url("/doc/1"))
        self.assertEqual(code, 400)
        self.assertIn("isn't an audio or video file", d["error"])

    def test_blob_is_explained(self):
        u = "blob:https://podcast.adobe.com/1234"
        code, d = self.info(u)
        self.assertEqual(code, 400)
        self.assertIn("only works inside the browser", d["error"])
        j = c.post("/download", json={"url": u, "format_id": "0", "kind": "audio"}).get_json()
        self.assertIn("only works inside the browser", self.wait(j["job_id"])["error"])

    def test_expired_is_explained(self):
        code, d = self.info(B + "/a.wav?X-Amz-Signature=old")
        self.assertEqual(code, 400)
        self.assertIn("expired", d["error"])

    def test_multi_keeps_name_and_type(self):
        j = c.post("/download_multi", json={"urls": [url("/utf8/0f3c"), url("/bare/mp4")],
                                            "folder": "Batch"}).get_json()
        self.wait(j["job_id"])
        names = sorted(p.name for p in OUT.rglob("*") if p.is_file())
        self.assertEqual(len(names), 2, names)
        self.assertTrue(all(n.endswith(".mp4") for n in names), names)
        self.assertTrue(any("Café Clip" in n for n in names), names)

    def test_multi_explains_bad_links(self):
        j = c.post("/download_multi", json={"urls": ["blob:https://podcast.adobe.com/1", B + "/a.wav?old=1"],
                                            "folder": "Bad"}).get_json()
        errs = [f["error"] for f in self.wait(j["job_id"])["failed"]]
        self.assertIn("only works inside the browser", errs[0])
        self.assertIn("expired", errs[1])


if __name__ == "__main__":
    unittest.main(verbosity=1)
