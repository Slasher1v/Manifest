"""macOS 27 blocks reading Chrome's data: Manifest must carry on without cookies.

yt-dlp is stubbed at YoutubeDL, so this runs offline.
Run: <engine venv>/bin/python dev/tests/test_cookie_block.py
"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "DESIGN"))
import app  # noqa: E402
from yt_dlp.utils import DownloadError  # noqa: E402

BLOCKED = 'ERROR: could not find chrome cookies database in "/Users/x/Library/Application Support/Google/Chrome"'
calls = []
retry_error = None


class FakeYDL:
    def __init__(self, opts):
        self.opts = opts

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def extract_info(self, url, download=False):
        calls.append((download, "cookiesfrombrowser" in self.opts))
        if "cookiesfrombrowser" in self.opts:
            raise DownloadError(BLOCKED)
        if retry_error:
            raise DownloadError(retry_error)
        return {"id": "1", "title": "t", "formats": [
            {"format_id": "a", "ext": "mp4", "vcodec": "h264", "acodec": "aac", "height": 720}]}


class CookieBlock(unittest.TestCase):
    def setUp(self):
        global retry_error
        retry_error = None
        calls.clear()
        self._orig = app.YoutubeDL
        app.YoutubeDL = FakeYDL
        app.COOKIES_FROM_BROWSER, app.COOKIES_FILE = "chrome", None

    def tearDown(self):
        app.YoutubeDL = self._orig

    def test_info_falls_back(self):
        r = app.extract_info("https://example.com/v")
        self.assertEqual(len(r["formats"]), 1)
        self.assertEqual(calls, [(False, True), (False, False)])
        self.assertIn("warning", r)
        if sys.platform == "darwin":
            self.assertIn("macOS", r["warning"])
            self.assertNotIn("Windows", r["warning"])

    def test_download_falls_back(self):
        self.assertEqual(app._ydl_download(app._base_ydl_opts(), "https://example.com/v")["id"], "1")
        self.assertEqual(calls, [(True, True), (True, False)])

    def test_failed_retry_mentions_signin(self):
        global retry_error
        retry_error = "ERROR: Unsupported URL: https://example.com/v"
        for fn in (lambda: app.extract_info("https://example.com/v"),
                   lambda: app._ydl_download(app._base_ydl_opts(), "https://example.com/v")):
            with self.assertRaises(DownloadError) as c:
                fn()
            self.assertIn("Unsupported URL", str(c.exception))
            self.assertIn("sign-in", str(c.exception))

    def test_drm_still_reported_as_drm(self):
        global retry_error
        retry_error = "ERROR: This video is DRM protected"
        with self.assertRaises(DownloadError) as c:
            app.extract_info("https://example.com/v")
        self.assertIn("DRM-protected", app._friendly_error(str(c.exception)))

    def test_unrelated_error_not_retried(self):
        self.assertFalse(app._looks_like_cookie_failure("ERROR: Unsupported URL: https://x.com/cookies"))
        self.assertFalse(app._looks_like_cookie_failure("ERROR: could not find video"))


if __name__ == "__main__":
    unittest.main(verbosity=1)
