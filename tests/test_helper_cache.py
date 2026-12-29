import io
import json
import os
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import patch
from urllib.request import Request, urlopen
from uuid import uuid4

from helper import server


class HelperCacheTests(unittest.TestCase):
    def test_local_playlist_boundaries_and_new_segments(self):
        with tempfile.TemporaryDirectory() as root:
            stream = server.Stream(root)
            stream.offset = 91
            playlist = stream.folder / "index.m3u8"
            header = "#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-PLAYLIST-TYPE:EVENT\n"
            parts = [f"#EXTINF:2.5,\npart{i:08}.ts\n" for i in range(3)]
            playlist.write_text(header + "".join(parts[:2]))
            self.assertNotIn("window", stream.status("http://fixture", 90))
            self.assertNotIn("window", stream.status("http://fixture", 96))
            window = stream.status("http://fixture", 93.5)["window"]
            self.assertEqual(window["offset"], 93.5)
            self.assertTrue(window["url"].endswith("/from1.m3u8"))
            playlist.write_text(header + "".join(parts) + "#EXT-X-ENDLIST\n")
            sliced = stream.playlist_from(1).decode()
            self.assertIn("#EXT-X-MEDIA-SEQUENCE:1", sliced)
            self.assertNotIn(parts[0], sliced)
            self.assertTrue(sliced.endswith("".join(parts[1:]) + "#EXT-X-ENDLIST\n"))
            self.assertEqual(stream.status("http://fixture", 97)["window"]["offset"], 96)

    def test_429_blocks_new_jobs_across_sessions_until_cooldown_expires(self):
        with tempfile.TemporaryDirectory() as root, patch.dict(os.environ, YTLP_PORT="0"):
            folder = Path(root) / "run"
            folder.mkdir()
            with patch.object(server, "start_directory", return_value=(folder, io.BytesIO())):
                host = server.PlayerServer()
            threading.Thread(target=host.serve_forever, daemon=True).start()
            try:
                probe = server.Stream(folder, host.on_rate_limit)
                probe.read_diagnostic(io.BytesIO(b"HTTP Error 429: Too Many Requests\nHTTP error 403\n"))
                self.assertEqual(probe.reason, server.RATE_LIMIT_MESSAGE)
                def prepare():
                    url = f"http://127.0.0.1:{host.server_port}/prepare?session={uuid4()}&v=sample12345&height=720"
                    with urlopen(Request(url, headers={"X-YLP-Helper": "extension"})) as response:
                        return json.load(response)
                with patch.object(server.Stream, "start") as start:
                    self.assertEqual(prepare()["code"], "rate_limited")
                    self.assertEqual(prepare()["code"], "rate_limited")
                    start.assert_not_called()
                    host.retry_at = 0
                    self.assertEqual(prepare()["state"], "downloading")
                    start.assert_called_once()
            finally:
                host.shutdown()
                host.server_close()
                host.cleanup()
                server.atexit.unregister(host.cleanup)
