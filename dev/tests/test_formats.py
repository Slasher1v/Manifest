"""Real yt-dlp format selection over a YouTube-like format list (offline)."""
import os, sys, tempfile, unittest
from pathlib import Path
os.environ["MANIFEST_BROWSER"] = "none"
os.environ["MANIFEST_DOWNLOAD_DIR"] = tempfile.mkdtemp(prefix="manifest-test-")
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "DESIGN"))
import app, yt_dlp

def F(fid, ext, h, v, a, tbr):
    return {"format_id": fid, "ext": ext, "height": h, "width": h and h * 16 // 9, "vcodec": v, "acodec": a,
            "tbr": tbr, "url": f"https://example.com/{fid}", "protocol": "https"}
YT = [F("18", "mp4", 360, "avc1.42001E", "mp4a.40.2", 500),
      F("136", "mp4", 720, "avc1.4d401f", "none", 1500), F("137", "mp4", 1080, "avc1.640028", "none", 3000),
      F("398", "mp4", 720, "av01.0.05M.08", "none", 1000), F("399", "mp4", 1080, "av01.0.08M.08", "none", 2000),
      F("401", "mp4", 2160, "av01.0.12M.08", "none", 9000), F("313", "webm", 2160, "vp9", "none", 12000),
      F("140", "m4a", None, "none", "mp4a.40.2", 129), F("251", "webm", None, "none", "opus", 135)]
NOT_YT = [F("hls-720", "mp4", 720, None, None, 2000), F("hls-1080", "mp4", 1080, None, None, 4000)]  # codecs unknown

def pick(selector, formats=YT):
    with yt_dlp.YoutubeDL({"quiet": True, "no_warnings": True, "format": selector}) as y:
        info = {"id": "x", "title": "t", "formats": [dict(f) for f in formats], "webpage_url": "https://e/x",
                "extractor": "test", "extractor_key": "Test"}
        return y.process_ie_result(info, download=False)["format_id"]

class Selectors(unittest.TestCase):
    def test_best_plays_everywhere(self): self.assertEqual(pick(app._quality_selector("best")), "137+140")
    def test_default_is_compatible(self): self.assertEqual(pick(app._quality_selector(None)), "137+140")
    def test_height_cap_stays_compatible(self): self.assertEqual(pick(app._quality_selector("720")), "136+140")
    def test_max_takes_highest_any_codec(self): self.assertIn(pick(app._quality_selector("max")).split("+")[0], ("401", "313"))
    def test_unknown_codecs_still_download(self):
        self.assertEqual(pick(app._quality_selector("best"), NOT_YT), "hls-1080")
        self.assertEqual(pick(app._quality_selector("720"), NOT_YT), "hls-720")
    def test_single_video_only_pairs_aac(self): self.assertEqual(pick(app._video_only_selector("399")), "399+140")
    def test_single_video_only_without_aac(self):
        self.assertEqual(pick(app._video_only_selector("399"), [f for f in YT if f["format_id"] != "140"]), "399+251")

class MultiRoute(unittest.TestCase):
    def run_multi(self, **extra):
        seen = []
        orig = app._ydl_download
        app._ydl_download = lambda opts, url: seen.append(opts) or {"title": "t"}
        try:
            c = app.app.test_client()
            jid = c.post("/download_multi", json={"urls": ["https://e/1"], "folder": "T", **extra}).get_json()["job_id"]
            for _ in range(100):
                if c.get(f"/progress/{jid}").get_json()["status"] == "done": break
                import time; time.sleep(.02)
        finally:
            app._ydl_download = orig
        return seen[0]
    def test_default(self):
        o = self.run_multi(); self.assertEqual(o["format"], app._quality_selector("best")); self.assertNotIn("postprocessors", o)
    def test_quality(self): self.assertEqual(self.run_multi(quality="720")["format"], app._quality_selector("720"))
    def test_audio(self):
        o = self.run_multi(quality="audio"); self.assertEqual(o["format"], "ba/b")
        self.assertEqual(o["postprocessors"][0]["key"], "FFmpegExtractAudio"); self.assertNotIn("merge_output_format", o)
    def tearDown(self):
        import shutil
        for p in app.SAVE_DIR.glob("T*"): shutil.rmtree(p, ignore_errors=True)
unittest.main(verbosity=1)
