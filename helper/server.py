#!/usr/bin/env python3
"""On-demand yt-dlp playback. Each tab owns a disposable HLS stream."""
import atexit
import fcntl
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

BUNDLED = getattr(sys, "frozen", False)
FFMPEG = str(Path(sys.executable).parents[3] / "ffmpeg") if BUNDLED else shutil.which("ffmpeg")
DOWNLOADER = [sys.executable, "--yt-dlp"] if BUNDLED else ["yt-dlp"]
VIDEO_ID = re.compile(r"[A-Za-z0-9_-]{11}")
SESSION_ID = re.compile(r"[a-f0-9-]{36}")
LANGUAGE = re.compile(r"[A-Za-z0-9-]{1,35}")
HEIGHTS = {"auto", "144", "240", "360", "480", "720", "1080"}
ORIGINS = {"https://www.youtube.com", "https://m.youtube.com", "https://youtube.com"}


def start_directory():
    root = Path(tempfile.gettempdir()) / "yt-local-player-streams"
    root.mkdir(mode=0o700, exist_ok=True)
    # A process lock distinguishes crash leftovers from another Safari profile.
    with (root / ".lock").open("a") as guard:
        fcntl.flock(guard, fcntl.LOCK_EX)
        for old in root.glob("run-*"):
            try:
                with (old / ".owner").open("a") as lease:
                    fcntl.flock(lease, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    shutil.rmtree(old)
            except (BlockingIOError, FileNotFoundError):
                pass
        folder = Path(tempfile.mkdtemp(prefix="run-", dir=root))
        lease = (folder / ".owner").open("a")
        fcntl.flock(lease, fcntl.LOCK_EX)
        return folder, lease


class Stream:
    def __init__(self, root):
        self.folder = Path(tempfile.mkdtemp(dir=root))
        self.ticket = secrets.token_hex(24)
        self.children = []
        self.error = ""
        self.reason = ""
        self.finished = False
        self.last_used = time.monotonic()

    def start(self, url, height, language, start=0):
        cap = "1080" if height == "auto" else height
        audio = f"[language={language}]" if language else ""
        sizes = f"[height<={cap}]"
        fmt = (f"bv[vcodec^=avc1]{sizes}+ba[ext=m4a]{audio}"
               f"/b[vcodec^=avc1]{sizes}{audio}")
        # ffmpeg reads the remote input seekably, including MP4s with trailing
        # metadata. yt-dlp supplies its muxed output to the segmenter on stdout.
        self.offset = start
        self.source_args = [*DOWNLOADER, "--ignore-config", "--no-playlist", "--no-progress",
                            "--downloader", "ffmpeg", "--ffmpeg-location", FFMPEG,
                            "-f", fmt, "-o", "-", url]
        section = ["--download-sections", f"*{start}-inf"] if start else []
        reader = subprocess.Popen(
            [*self.source_args[:-1], *section, "--no-simulate", "--print-to-file",
             "before_dl:%(duration)s", str(self.folder / "duration"), url], stdout=subprocess.PIPE,
            stderr=subprocess.PIPE, start_new_session=True)
        self.children.append(reader)
        threading.Thread(target=self.read_diagnostic, args=(reader.stderr,), daemon=True).start()
        try:
            writer = subprocess.Popen(
                [FFMPEG, "-nostdin", "-loglevel", "error", "-i", "pipe:0",
                 "-map", "0:v:0", "-map", "0:a:0?", "-c", "copy", "-f", "hls",
                 "-hls_time", "2", "-hls_list_size", "0", "-hls_playlist_type", "event",
                 "-hls_flags", "temp_file", "-hls_segment_filename", "part%08d.ts", "index.m3u8"],
                cwd=self.folder, stdin=reader.stdout, stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL, start_new_session=True)
            self.children.append(writer)
        finally:
            reader.stdout.close()
        threading.Thread(target=self.watch, daemon=True).start()

    def read_diagnostic(self, pipe):
        # Report recognizable failures without exposing signed URLs or headers.
        with pipe:
            for line in pipe:
                lower = line.lower()
                if b"sign in" in lower or b"confirm you" in lower:
                    self.reason = "YouTube requires verification for this helper request."
                elif b"403 forbidden" in lower or b"http error 403" in lower:
                    self.reason = "The video server refused the helper request (HTTP 403)."
                elif b"requested format" in lower and b"not available" in lower:
                    self.reason = "This video has no playable stream for the selected quality and language."

    def watch(self):
        reader, writer = self.children
        output = writer.wait()
        if output and reader.poll() is None:
            self.signal_children(signal.SIGTERM)
        source = reader.wait()
        if source or output or not (self.folder / "index.m3u8").is_file():
            self.error = self.reason or "The helper could not stream this video in the selected format."
        self.finished = True

    def status(self, base):
        self.last_used = time.monotonic()
        if self.error:
            return {"state": "error", "error": self.error}
        result = {"state": "ready" if self.finished else "downloading"}
        try:
            duration = float((self.folder / "duration").read_text().splitlines()[0])
            if 0 < duration < 1e9:
                result["duration"] = duration
        except (OSError, ValueError, IndexError):
            pass
        if (self.folder / "index.m3u8").is_file():
            result["mediaUrl"] = f"{base}/media/{self.ticket}/index.m3u8"
        if self.finished:
            result["saveUrl"] = f"{base}/media/{self.ticket}/save.mp4"
        return result

    def signal_children(self, sig):
        for child in self.children:
            if child.poll() is not None:
                continue
            try:
                os.killpg(child.pid, sig)
            except ProcessLookupError:
                pass

    def close(self):
        self.signal_children(signal.SIGTERM)
        try:
            for child in self.children:
                child.wait(timeout=1)
        except subprocess.TimeoutExpired:
            self.signal_children(signal.SIGKILL)
            for child in self.children:
                child.wait()
        shutil.rmtree(self.folder, ignore_errors=True)


class PlayerServer(ThreadingHTTPServer):
    def __init__(self):
        super().__init__(("127.0.0.1", 0 if BUNDLED else int(os.getenv("YTLP_PORT", "8765"))), Handler)
        self.root, self.lease = start_directory()
        self.secret = secrets.token_hex(32) if BUNDLED else None
        self.sessions = {}
        self.lock = threading.Lock()
        atexit.register(self.cleanup)

    def cleanup(self):
        with self.lock:
            for stream in self.sessions.values():
                stream.close()
            self.sessions.clear()
            shutil.rmtree(self.root, ignore_errors=True)
            self.lease.close()

    def expire(self):
        while True:
            time.sleep(15)
            with self.lock:
                expired = [key for key, stream in self.sessions.items()
                           if time.monotonic() - stream.last_used > 120]
                for key in expired:
                    self.sessions.pop(key).close()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def cors(self):
        origin = self.headers.get("Origin", "")
        if origin in ORIGINS or origin.startswith(("safari-web-extension://", "moz-extension://", "chrome-extension://")):
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")

    def reply(self, obj, status=200):
        data = json.dumps(obj).encode()
        self.send_response(status)
        self.cors()
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_OPTIONS(self):
        self.send_response(204)
        self.cors()
        self.send_header("Access-Control-Allow-Methods", "GET")
        self.send_header("Access-Control-Allow-Headers", "X-YLP-Helper")
        self.end_headers()

    def do_GET(self):
        url = urlparse(self.path)
        if url.path.startswith("/media/"):
            return self.media(url.path)
        if self.server.secret and not secrets.compare_digest(
                self.headers.get("X-YLP-Helper", "").encode(), self.server.secret.encode()):
            return self.reply({"error": "Forbidden"}, 403)
        if url.path == "/ping":
            return self.reply({"ok": True, "streaming": True})
        if self.headers.get("X-YLP-Helper") is None:
            return self.reply({"error": "Extension request required"}, 403)
        args = parse_qs(url.query)
        key = args.get("session", [""])[0]
        if not SESSION_ID.fullmatch(key):
            return self.reply({"error": "Invalid playback session"}, 400)
        with self.server.lock:
            stream = self.server.sessions.get(key)
            if url.path == "/release":
                if stream:
                    self.server.sessions.pop(key).close()
                result = {"ok": True}
            elif url.path in ("/status", "/prepare"):
                if not stream and url.path == "/prepare":
                    vid = args.get("v", [""])[0]
                    height = args.get("height", ["auto"])[0]
                    lang = args.get("lang", [""])[0]
                    start = args.get("start", ["0"])[0]
                    if not re.fullmatch(r"[0-9]{1,7}", start):
                        return self.reply({"error": "Invalid start time"}, 400)
                    if not VIDEO_ID.fullmatch(vid) or height not in HEIGHTS or (lang and not LANGUAGE.fullmatch(lang)):
                        return self.reply({"error": "Invalid stream selection"}, 400)
                    stream = Stream(self.server.root)
                    try:
                        stream.start(f"https://www.youtube.com/watch?v={vid}", height, lang, int(start))
                    except (OSError, TypeError) as error:
                        stream.close()
                        return self.reply({"state": "error", "error": str(error)})
                    self.server.sessions[key] = stream
                result = stream.status(f"http://127.0.0.1:{self.server.server_port}") if stream else {"state": "none"}
            else:
                return self.reply({"error": "Unknown endpoint"}, 404)
        self.reply(result)

    def media(self, path):
        match = re.fullmatch(r"/media/([0-9a-f]{48})/(index\.m3u8|part[0-9]{8}\.ts|save\.mp4)", path)
        if not match:
            return self.reply({"error": "Unknown media"}, 404)
        ticket, name = match.groups()
        with self.server.lock:
            stream = next((s for s in self.server.sessions.values() if s.ticket == ticket), None)
            if not stream or (name == "save.mp4" and not stream.finished):
                return self.reply({"error": "Unavailable"}, 404)
            if name == "save.mp4":
                # Export on explicit Save; regular playback stores segments only.
                source = None
                if stream.offset:
                    source = subprocess.Popen(stream.source_args, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                              start_new_session=True)
                    stream.children.append(source)
                export = subprocess.Popen([FFMPEG, "-nostdin", "-loglevel", "error",
                    "-i", "pipe:0" if source else "index.m3u8", "-c", "copy", "-bsf:a", "aac_adtstoasc",
                    "-movflags", "frag_keyframe+empty_moov", "-f", "mp4", "pipe:1"],
                    cwd=stream.folder, stdin=source.stdout if source else subprocess.DEVNULL,
                    stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                    start_new_session=True)
                if source:
                    source.stdout.close()
                stream.children.append(export)
                handle = export.stdout
            try:
                if name != "save.mp4":
                    handle = (stream.folder / name).open("rb")
            except FileNotFoundError:
                return self.reply({"error": "Expired media"}, 404)
            stream.last_used = time.monotonic()
        with handle:
            self.send_response(200)
            self.cors()
            self.send_header("Cache-Control", "no-store")
            if name != "save.mp4":
                self.send_header("Content-Length", str(os.fstat(handle.fileno()).st_size))
            media_type = {"index.m3u8": "application/vnd.apple.mpegurl", "save.mp4": "video/mp4"}.get(name, "video/mp2t")
            self.send_header("Content-Type", media_type)
            if name == "save.mp4":
                self.send_header("Content-Disposition", 'attachment; filename="video.mp4"')
            self.end_headers()
            try:
                shutil.copyfileobj(handle, self.wfile)
            except (ConnectionResetError, BrokenPipeError):
                pass
        if name == "save.mp4":
            export.wait()


def serve():
    server = PlayerServer()
    if BUNDLED:
        print(json.dumps({"port": server.server_port, "token": server.secret}), flush=True)
        def disconnect():
            sys.stdin.buffer.read()
            # Active tabs may outlive Safari's idle native messaging process.
            while True:
                with server.lock:
                    if not server.sessions:
                        break
                time.sleep(5)
            server.shutdown()
        threading.Thread(target=disconnect, daemon=True).start()
    threading.Thread(target=server.expire, daemon=True).start()
    try:
        server.serve_forever()
    finally:
        server.server_close()
        server.cleanup()
        atexit.unregister(server.cleanup)


if __name__ == "__main__":
    serve()
