import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch
from urllib.request import Request, urlopen
from uuid import uuid4

from helper import native_host, server


class HelperCacheTests(unittest.TestCase):
    def test_downloader_receives_scoped_cookies_in_private_descriptor(self):
        cookie = dict(domain=".youtube.com", name="session", value="fixture", path="/",
                      secure=True, hostOnly=False)
        with tempfile.TemporaryDirectory() as root:
            stream = server.Stream(root)
            stream.cookies = server.youtube_cookie_jar([
                cookie, dict(cookie, domain="example.com"), dict(cookie, value="invalid\nrow"),
                dict(cookie, expirationDate=1),
            ])
            # Exercise the same descriptor handoff used by the packaged yt-dlp.
            script = "import sys; from pathlib import Path; print(Path(sys.argv[2]).read_text())"
            with stream.start_source([sys.executable, "-c", script, "url"], subprocess.PIPE) as child:
                data, _ = child.communicate(timeout=5)
                self.assertEqual(child.returncode, 0)
            self.assertEqual(data.splitlines()[:2], [b"# Netscape HTTP Cookie File",
                b".youtube.com\tTRUE\t/\tTRUE\t0\tsession\tfixture"])
            self.assertEqual(len(data.strip().splitlines()), 2)
            self.assertEqual(list(stream.folder.iterdir()), [])

    def test_native_browser_host_delivers_cookie_to_standalone_stream(self):
        with patch.dict(os.environ, YTLP_PORT="0"):
            player = server.PlayerServer()
        bridge = native_host.start_bridge(player)
        try:
            session = str(uuid4())
            message = {"type": "prepare", "args": {"session": session, "v": "sample12345"},
                       "cookies": [dict(domain=".youtube.com", name="session", value="fixture",
                                        path="/", secure=True, hostOnly=False)]}
            payload = io.BytesIO()
            native_host.write_message(payload, message)
            with patch.object(server.Stream, "start"):
                reply = subprocess.run(
                    [sys.executable, "-c", "from helper.native_host import relay; import sys; relay(int(sys.argv[1]))",
                     str(player.server_port)], input=payload.getvalue(), capture_output=True, check=True, timeout=5)
            self.assertEqual(native_host.read_message(io.BytesIO(reply.stdout))["result"]["state"], "downloading")
            self.assertNotIn(b"fixture", reply.stdout + reply.stderr)
            self.assertIn(b"session\tfixture", player.sessions[session].cookies)
        finally:
            bridge.shutdown()
            bridge.server_close()
            Path(bridge.server_address).unlink()
            player.server_close()
            player.cleanup()
            server.atexit.unregister(player.cleanup)

    def test_sign_in_warning_does_not_mask_terminal_format_error(self):
        with tempfile.TemporaryDirectory() as root:
            stream = server.Stream(root)
            stream.read_diagnostic(io.BytesIO(b"WARNING: One or more player clients are being asked to sign in\n"
                                              b"ERROR: Requested format is not available\n"))
            self.assertIn("selected quality", stream.reason)
            stream.read_diagnostic(io.BytesIO(b"ERROR: [youtube] Sign in to confirm you're not a bot\n"))
            stream.error = stream.reason
            self.assertIn("no YouTube cookies", stream.status("http://fixture")["error"])
            stream.cookies = b"fixture"
            self.assertEqual(stream.status("http://fixture")["code"], "verification_required")
            self.assertIn("received this tab", stream.status("http://fixture")["error"])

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
