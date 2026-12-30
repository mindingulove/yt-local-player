#!/usr/bin/env python3
"""On-demand yt-dlp playback. Each tab owns a disposable HLS stream."""
import atexit
from bisect import bisect_right
from datetime import datetime, timezone
import fcntl
import io
from itertools import accumulate
import json
import math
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
TOOLS = Path(sys.executable).parents[1] / "Helpers" if BUNDLED else Path(__file__).resolve().parents[1] / "dist"
GRAYJAY = (TOOLS / "GrayjaySource.app/Contents/MacOS" if BUNDLED else TOOLS / "grayjay") / "GrayjaySource"
MANAGED_BIN = TOOLS / "helper-env/bin"
DOWNLOADER = ([sys.executable, "--yt-dlp"] if BUNDLED else
              [str(MANAGED_BIN / "yt-dlp") if (MANAGED_BIN / "yt-dlp").is_file() else "yt-dlp"])
VIDEO_ID = re.compile(r"[A-Za-z0-9_-]{11}")
SESSION_ID = re.compile(r"[a-f0-9-]{36}")
LANGUAGE = re.compile(r"[A-Za-z0-9-]{1,35}")
HEIGHTS = {"auto", "144", "240", "360", "480", "720", "1080"}
ORIGINS = {"https://www.youtube.com", "https://m.youtube.com", "https://youtube.com"}
VERIFICATION_MESSAGE = "YouTube requires verification for this helper request."
SIGN_IN_MESSAGE = "YouTube requires sign-in for this helper request."
RATE_LIMIT_MESSAGE = "YouTube is rate-limiting this helper."
RATE_LIMIT_COOLDOWN = 60
STREAM_FORBIDDEN = "The media server refused the selected stream (HTTP 403)."

LOG_LIMIT = 512 * 1024


def diagnostic_directory():
    if BUNDLED and os.getenv("YLP_DIAGNOSTIC_DIR"):
        return Path(os.environ["YLP_DIAGNOSTIC_DIR"])
    if sys.platform == "darwin":
        return Path.home() / "Library/Logs/YT Local Player"
    return Path(os.getenv("XDG_STATE_HOME", Path.home() / ".local/state")) / "yt-local-player"


def record_event(directory, event, **fields):
    if directory is None:
        return
    # Only callers' fixed labels and bounded metadata belong here. No raw stderr.
    entry = {"time": datetime.now(timezone.utc).isoformat(timespec="milliseconds"), "event": event, **fields}
    data = (json.dumps(entry, separators=(",", ":")) + "\n").encode()
    try:
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        path = directory / "playback.jsonl"
        with os.fdopen(os.open(directory / ".playback.lock", os.O_CREAT | os.O_RDWR, 0o600), "rb+") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            if path.exists() and path.stat().st_size + len(data) > LOG_LIMIT:
                path.replace(directory / "playback.jsonl.1")
            with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600), "ab") as out:
                out.write(data)
    except OSError:
        pass  # Playback remains usable if diagnostic storage is unavailable.


def diagnostic_signal(line):
    if b"forcing sabr streaming" in line or b"sabr-only streaming" in line:
        return "sabr_formats_skipped"
    if b"no supported javascript runtime" in line or line.endswith(b"js runtimes: none"):
        return "js_runtime_missing"
    if b"po token providers: none" in line:
        return "po_provider_missing"
    if line.startswith(b"[debug]"):
        if line.endswith(b"found youtube account cookies"):
            return "downloader_recognized_account_cookies"
        return None
    if re.search(rb"(?:http error |http/\S+ |server returned )(403|429)\b", line):
        return "http_429" if b"429" in line else "http_403"
    if line.startswith((b"error:", b"warning:")):
        for marker, signal_name in (
                (b"cookies are no longer valid", "cookies_no_longer_valid"),
                (b"not a bot", "bot_check"),
                (b"captcha", "captcha"),
                (b"confirm your age", "age_check"),
                (b"age-restricted", "age_restriction"),
                (b"sign in", "sign_in_required"),
                (b"requested format", "format_unavailable")):
            if marker in line:
                return signal_name
        if line.startswith(b"error:"):
            return "other_downloader_error"
    return None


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


def youtube_cookie_jar(cookies):
    rows = []
    for cookie in cookies:
        domain = cookie["domain"].removeprefix(".")
        name, value, path = cookie["name"], cookie["value"], cookie["path"]
        if domain not in ("youtube.com", "www.youtube.com") or not path.startswith("/"):
            continue
        if not name or any(re.search(r"[\x00-\x1f\x7f]", field) for field in (name, value, path)):
            continue
        subdomains = not cookie["hostOnly"]
        expires = int(cookie.get("expirationDate", 0))
        if expires and expires <= time.time():
            continue
        rows.append("\t".join(["." + domain if subdomains else domain,
            "TRUE" if subdomains else "FALSE", path, "TRUE" if cookie["secure"] else "FALSE",
            str(expires), name, value]))
    return ("# Netscape HTTP Cookie File\n" + "\n".join(rows) + "\n").encode() if rows else b""


class Stream:
    def __init__(self, root, on_rate_limit=None, log_dir=None):
        self.folder = Path(tempfile.mkdtemp(dir=root))
        self.ticket = secrets.token_hex(24)
        self.log_dir = log_dir
        self.diagnostic_id = secrets.token_hex(5)
        self.closed = False
        self.cookies = b""
        self.source = "yt-dlp"
        self.children = []
        self.error = ""
        self.reason = ""
        self.on_rate_limit = on_rate_limit
        self.finished = False
        self.playlist_version = None
        self.segment_ends = []
        self.last_used = time.monotonic()

    def log(self, event, **fields):
        record_event(self.log_dir, event, ref=self.diagnostic_id, **fields)

    def start_source(self, args, stderr):
        options = dict(stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=stderr, start_new_session=True)
        if self.source == "grayjay":
            # Give each resolver its own session on stdin. stdout carries only media.
            with tempfile.TemporaryFile() as jar:
                jar.write(self.cookies)
                if b"\tLOGIN_INFO\t" in self.cookies:
                    # The official Grayjay login descriptor includes both the cookie
                    # map and the origin-bound Authorization header for YouTube.
                    from yt_dlp import YoutubeDL
                    from yt_dlp.extractor.youtube import YoutubeIE
                    session = YoutubeDL({"cookiefile": io.StringIO(self.cookies.decode()),
                                         "quiet": True, "no_warnings": True}, auto_init=False)
                    header = YoutubeIE(session)._get_sid_authorization_header()
                    if header:
                        jar.write(b"# Authorization\t" + header.encode("ascii") + b"\n")
                jar.seek(0)
                options["stdin"] = jar
                return subprocess.Popen(args, **options)
        if not self.cookies:
            return subprocess.Popen(args, **options)
        # Each download gets an anonymous, seekable jar, including concurrent exports.
        with tempfile.TemporaryFile() as jar:
            jar.write(self.cookies)
            jar.seek(0)
            fd = jar.fileno()
            return subprocess.Popen([*args[:-1], "--cookies", f"/dev/fd/{fd}", args[-1]],
                                    pass_fds=(fd,), **options)

    def start(self, url, height, language, start=0):
        cap = "1080" if height == "auto" else height
        self.offset = start
        if self.source == "grayjay":
            self.source_args = [str(GRAYJAY), url.split("v=")[1], cap, language, "0",
                                FFMPEG, str(self.folder / "duration")]
            args = self.source_args.copy()
            args[4] = str(start)
            reader = self.start_source(args, stderr=subprocess.PIPE)
        else:
            runtime_args = []
            if BUNDLED:
                runtime_args = ["--js-runtimes", f"deno:{TOOLS / 'deno'}",
                                "--plugin-dirs", str(Path(sys.executable).parents[1] / "Resources" / "plugins")]
            elif (MANAGED_BIN / "deno").is_file():
                runtime_args = ["--js-runtimes", f"deno:{MANAGED_BIN / 'deno'}"]
            elif not shutil.which("deno") and (node := shutil.which("node")):
                runtime_args = ["--js-runtimes", f"node:{node}"]
            audio = f"[language={language}]" if language else ""
            sizes = f"[height<={cap}]"
            fmt = (f"bv[vcodec^=avc1]{sizes}+ba[ext=m4a]{audio}"
                   f"/b[vcodec^=avc1]{sizes}{audio}")
            # ffmpeg reads the remote input seekably, including MP4s with trailing
            # metadata. yt-dlp supplies its muxed output to the segmenter on stdout.
            self.source_args = [*DOWNLOADER, "--ignore-config", *runtime_args, "-4", "--no-playlist", "--no-progress",
                                "--extractor-args", "youtube:player_client=visionos,default",
                                "--check-formats", "--paths", f"temp:{self.folder}",
                                "--downloader", "ffmpeg", "--ffmpeg-location", FFMPEG,
                                "-f", fmt, "-o", "-", url]
            section = ["--download-sections", f"*{start}-inf"] if start else []
            reader = self.start_source(
                [*self.source_args[:-1], *section, "--verbose", "--no-simulate", "--print-to-file",
                 "before_dl:%(duration)s", str(self.folder / "duration"), url], stderr=subprocess.PIPE)
        self.children.append(reader)
        self.diagnostic = threading.Thread(target=self.read_diagnostic, args=(reader.stderr,), daemon=True)
        self.diagnostic.start()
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
        seen = set()
        signals = set()
        with pipe:
            for line in pipe:
                lower = line.strip().lower()
                diagnostic = diagnostic_signal(lower)
                if diagnostic:
                    signals.add(diagnostic)
                    level = "diagnostic"
                    for prefix, severity in ((b"warning:", "warning"), (b"error:", "error"), (b"[debug]", "debug")):
                        if lower.startswith(prefix):
                            level = severity
                            break
                    if (level, diagnostic) not in seen:
                        self.log("downloader", level=level, signal=diagnostic)
                        seen.add((level, diagnostic))
                if lower.startswith(b"[debug]"):
                    continue
                forbidden = b"403 forbidden" in lower or b"http error 403" in lower
                if re.search(rb"\b429\b", lower) and (b"too many requests" in lower or b"http error 429" in lower):
                    self.reason = RATE_LIMIT_MESSAGE
                    if self.on_rate_limit:
                        self.on_rate_limit()
                elif self.reason == RATE_LIMIT_MESSAGE:
                    continue
                elif lower.startswith(b"error:") and diagnostic in ("bot_check", "captcha", "age_check", "age_restriction"):
                    self.reason = VERIFICATION_MESSAGE
                elif self.reason == VERIFICATION_MESSAGE:
                    continue
                elif lower.startswith(b"error:") and diagnostic == "sign_in_required":
                    self.reason = SIGN_IN_MESSAGE
                elif self.reason == SIGN_IN_MESSAGE:
                    continue
                elif lower in {b"error: grayjay startup failed", b"error: grayjay lookup failed",
                             b"error: grayjay selection failed", b"error: grayjay manifest failed",
                             b"error: grayjay media failed"}:
                    self.reason = {
                        b"error: grayjay startup failed": "Grayjay could not start its YouTube plugin.",
                        b"error: grayjay lookup failed": "Grayjay could not load this video.",
                        b"error: grayjay selection failed": "Grayjay has no compatible stream for this quality and language.",
                        b"error: grayjay manifest failed": "Grayjay could not open this stream’s audio and video tracks.",
                        b"error: grayjay media failed": "Grayjay stopped receiving media for this video.",
                    }[lower]
                elif forbidden and (self.folder / "duration").is_file():
                    # before_dl has run: this refusal occurred after extraction.
                    self.reason = STREAM_FORBIDDEN
                elif forbidden:
                    self.reason = "YouTube refused the helper's video lookup (HTTP 403)."
                elif b"requested format" in lower and b"not available" in lower:
                    self.reason = "This video has no playable stream for the selected quality and language."

        if "http_403" in signals and "sabr_formats_skipped" in signals and self.reason not in (
                RATE_LIMIT_MESSAGE, VERIFICATION_MESSAGE, SIGN_IN_MESSAGE):
            self.reason = "YouTube skipped SABR formats and refused the stream (HTTP 403)."
            if "js_runtime_missing" in signals:
                self.reason += " Update the helper to install Deno and yt-dlp’s EJS scripts."
            else:
                self.reason += " Check that the local GVS PO token provider is running."

    def watch(self):
        reader, writer = self.children
        output = writer.wait()
        if output and reader.poll() is None:
            self.signal_children(signal.SIGTERM)
        source = reader.wait()
        self.diagnostic.join()
        if source or output or not (self.folder / "index.m3u8").is_file():
            self.error = self.reason or "The helper could not stream this video in the selected format."
        self.log("finished", outcome="released" if self.closed else "error" if self.error else "ready",
                 downloader_exit=source, ffmpeg_exit=output, reason=self.reason or None,
                 extracted=(self.folder / "duration").is_file())
        self.finished = True

    def refresh_playlist(self):
        playlist = self.folder / "index.m3u8"
        version = playlist.stat().st_mtime_ns
        if version != self.playlist_version:
            # FFmpeg publishes complete EVENT playlists by atomic rename.
            self.playlist_header, *self.segments = playlist.read_text().split("#EXTINF:")
            self.segment_ends = list(accumulate(float(s.split(",", 1)[0]) for s in self.segments))
            self.playlist_version = version

    def playlist_from(self, index):
        self.refresh_playlist()
        if index >= len(self.segment_ends):
            raise FileNotFoundError
        header = re.sub(r"#EXT-X-MEDIA-SEQUENCE:\d+", f"#EXT-X-MEDIA-SEQUENCE:{index}", self.playlist_header)
        header += "#EXT-X-START:TIME-OFFSET=0,PRECISE=YES\n"
        return (header + "".join("#EXTINF:" + part for part in self.segments[index:])).encode()

    def status(self, base, at=None):
        self.last_used = time.monotonic()
        if self.error:
            failure = {"state": "error", "error": self.error, "diagnosticId": self.diagnostic_id}
            if self.error == STREAM_FORBIDDEN:
                return {**failure, "code": "stream_forbidden"}
            if self.error == SIGN_IN_MESSAGE:
                return {**failure, "code": "sign_in_required",
                        "error": "YouTube asked the helper to sign in. Open the YouTube player in this tab to check the active account."}
            if self.error == VERIFICATION_MESSAGE:
                detail = ("YouTube requested verification after the helper received this tab’s cookies."
                          if self.cookies else "YouTube requested verification. The helper received no YouTube cookies for this tab.")
                return {**failure, "code": "verification_required", "error": detail}
            if self.error == RATE_LIMIT_MESSAGE:
                return {**failure, "code": "rate_limited"}
            return failure
        result = {"state": "ready" if self.finished else "downloading"}
        try:
            duration = float((self.folder / "duration").read_text().splitlines()[0])
            if 0 < duration < 1e9:
                result["duration"] = duration
        except (OSError, ValueError, IndexError):
            pass
        playlist = self.folder / "index.m3u8"
        if playlist.is_file():
            self.refresh_playlist()
            result["preparedThrough"] = self.segment_ends[-1] if self.segment_ends else 0
            result["mediaUrl"] = f"{base}/media/{self.ticket}/index.m3u8"
            if at is not None and at >= self.offset:
                index = bisect_right(self.segment_ends, at - self.offset)
                if index < len(self.segment_ends):
                    result["window"] = {
                        "url": f"{base}/media/{self.ticket}/from{index}.m3u8",
                        "offset": self.offset + (self.segment_ends[index - 1] if index else 0),
                    }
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
        self.closed = True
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
    def __init__(self, log_dir=None):
        super().__init__(("127.0.0.1", 0 if BUNDLED else int(os.getenv("YTLP_PORT", "8765"))), Handler)
        self.root, self.lease = start_directory()
        self.secret = secrets.token_hex(32) if BUNDLED else None
        self.log_dir = log_dir
        self.sessions = {}
        self.lock = threading.Lock()
        self.retry_at = 0
        atexit.register(self.cleanup)

    def prepare(self, args, cookies=()):
        # Both transports hold the session lock while preparing a stream.
        key = args.get("session", "")
        vid, height = args.get("v", ""), args.get("height", "auto")
        lang, start = args.get("lang", ""), args.get("start", "0")
        if not SESSION_ID.fullmatch(key) or not re.fullmatch(r"[0-9]{1,7}", start):
            return {"error": "Invalid playback session or start time"}, 400
        if not VIDEO_ID.fullmatch(vid) or height not in HEIGHTS or (lang and not LANGUAGE.fullmatch(lang)):
            return {"error": "Invalid stream selection"}, 400
        source = args.get("source", "yt-dlp")
        if source not in ("yt-dlp", "grayjay"):
            return {"state": "error", "error": "Unknown playback source."}, 400
        if source == "grayjay" and not os.access(GRAYJAY, os.X_OK):
            return {"state": "error", "error": "Build the Grayjay helper and retry."}, 200
        stream = self.sessions.get(key)
        if not stream:
            remaining = math.ceil(self.retry_at - time.monotonic())
            if remaining > 0:
                return {"state": "error", "code": "rate_limited",
                        "error": f"{RATE_LIMIT_MESSAGE} Try again in {remaining}s."}, 200
            stream = Stream(self.root, self.on_rate_limit, self.log_dir)
            try:
                stream.source = source
                stream.cookies = youtube_cookie_jar(cookies)
                rows = stream.cookies.splitlines()[1:]
                fields = (row.split(b"\t") for row in rows)
                names = {name for *_, name, value in fields if value}
                browser = args.get("browser")
                browser_count = args.get("browserCookieCount")
                stream.log("prepare", source=source, browser=browser if browser in ("safari", "chromium", "firefox") else "unknown",
                           background=args.get("background") if isinstance(args.get("background"), bool) else None,
                           tab_signed_in=args.get("signedIn") if isinstance(args.get("signedIn"), bool) else None,
                           browser_cookie_count=browser_count if type(browser_count) is int and 0 <= browser_count <= 65535 else None,
                           browser_has_sign_in_markers=args.get("browserHasSignInMarkers") if isinstance(args.get("browserHasSignInMarkers"), bool) else None,
                           received=len(cookies), accepted=len(rows), height=height,
                           jar_has_sign_in_markers=b"LOGIN_INFO" in names and bool(
                               names & {b"SAPISID", b"__Secure-1PAPISID", b"__Secure-3PAPISID"}))
                stream.start(f"https://www.youtube.com/watch?v={vid}", height, lang, int(start))
            except (OSError, KeyError, TypeError, ValueError):
                stream.log("start_failed")
                stream.close()
                return {"state": "error", "diagnosticId": stream.diagnostic_id, "error": "The helper could not start this stream."}, 200
            self.sessions[key] = stream
        return stream.status(f"http://127.0.0.1:{self.server_port}"), 200

    def on_rate_limit(self):
        with self.lock:
            self.retry_at = time.monotonic() + RATE_LIMIT_COOLDOWN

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
            return self.reply({"ok": True, "streaming": True,
                               "sources": ["yt-dlp", "grayjay"] if os.access(GRAYJAY, os.X_OK) else ["yt-dlp"]})
        if self.headers.get("X-YLP-Helper") is None:
            return self.reply({"error": "Extension request required"}, 403)
        if url.path == "/check-event":
            match = re.fullmatch(r"ref=([0-9a-f]{10})&stage=(checking|sign_in_required|timed_out|challenge|confirmed|closed|navigated|context_unavailable|tab_unavailable|watch_changed|disconnected)", url.query)
            if not match:
                return self.reply({"error": "Invalid check event"}, 400)
            record_event(self.server.log_dir, "verification_check", ref=match[1], stage=match[2])
            return self.reply({"ok": True})
        if self.server.secret and url.path == "/prepare":
            return self.reply({"state": "error", "error": "Start playback through the tab’s native session."}, 400)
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
                    result, status = self.server.prepare({name: values[0] for name, values in args.items()})
                    return self.reply(result, status)
                at = args.get("at", [None])[0]
                if at is not None and not re.fullmatch(r"[0-9]{1,10}", at):
                    return self.reply({"error": "Invalid position"}, 400)
                result = stream.status(f"http://127.0.0.1:{self.server.server_port}",
                                       int(at) / 1000 if at is not None else None) if stream else {"state": "none"}
                if result.get("code") == "rate_limited":
                    remaining = math.ceil(self.server.retry_at - time.monotonic())
                    if remaining > 0:
                        result["error"] = f"{RATE_LIMIT_MESSAGE} Try again in {remaining}s."
            else:
                return self.reply({"error": "Unknown endpoint"}, 404)
        self.reply(result)

    def media(self, path):
        match = re.fullmatch(r"/media/([0-9a-f]{48})/(index\.m3u8|from[0-9]{1,8}\.m3u8|part[0-9]{8}\.ts|save\.mp4)", path)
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
                    source = stream.start_source(stream.source_args, stderr=subprocess.DEVNULL)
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
                if name.startswith("from"):
                    data = stream.playlist_from(int(name[4:-5]))
                    handle = io.BytesIO(data)
                    length = len(data)
                elif name != "save.mp4":
                    handle = (stream.folder / name).open("rb")
                    length = os.fstat(handle.fileno()).st_size
            except FileNotFoundError:
                return self.reply({"error": "Expired media"}, 404)
            stream.last_used = time.monotonic()
        with handle:
            self.send_response(200)
            self.cors()
            self.send_header("Cache-Control", "no-store")
            if name != "save.mp4":
                self.send_header("Content-Length", str(length))
            media_type = "application/vnd.apple.mpegurl" if name.endswith(".m3u8") else ("video/mp4" if name == "save.mp4" else "video/mp2t")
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
    server = PlayerServer(diagnostic_directory())
    record_event(server.log_dir, "helper_started", mode="safari" if BUNDLED else "standalone")
    bridge = None
    if BUNDLED:
        print(json.dumps({"port": server.server_port, "token": server.secret}), flush=True)
        def disconnect():
            for line in sys.stdin.buffer:
                try:
                    message = json.loads(line)
                    with server.lock:
                        result, _ = server.prepare(message["args"], message["cookies"])
                except (KeyError, TypeError, ValueError):
                    result = {"state": "error", "error": "Invalid playback request."}
                print(json.dumps(result), flush=True)
                del line
                message = None
            # Active tabs may outlive Safari's idle native messaging process.
            while True:
                with server.lock:
                    if not server.sessions:
                        break
                time.sleep(5)
            server.shutdown()
        threading.Thread(target=disconnect, daemon=True).start()
    else:
        if __package__:
            from .native_host import register_hosts, start_bridge
        else:
            from native_host import register_hosts, start_bridge
        register_hosts()
        bridge = start_bridge(server)
    threading.Thread(target=server.expire, daemon=True).start()
    try:
        server.serve_forever()
    finally:
        if bridge:
            bridge.shutdown()
            bridge.server_close()
            Path(bridge.server_address).unlink(missing_ok=True)
        server.server_close()
        server.cleanup()
        atexit.unregister(server.cleanup)


if __name__ == "__main__":
    managed_python = MANAGED_BIN / "python"
    if not BUNDLED and managed_python.is_file() and Path(sys.prefix) != MANAGED_BIN.parent:
        os.execv(managed_python, [str(managed_python), __file__])
    serve()
