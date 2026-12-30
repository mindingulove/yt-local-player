#!/usr/bin/env python3
"""Relay one browser native message to the standalone helper's private socket."""
import hashlib
import json
import os
from pathlib import Path
import re
import socket
import socketserver
import stat
import struct
import sys
import tempfile
import threading

HOST_NAME = "io.github.ytlocalplayer.helper"
FIREFOX_ID = "yt-local-player@mindingulove.github.io"
MAX_MESSAGE = 262144


def socket_path(port):
    # Short absolute path fits macOS sockaddr_un, including for long user names.
    folder = Path("/tmp") / f"ytlocalplayer-{os.getuid()}"
    folder.mkdir(mode=0o700, exist_ok=True)
    info = folder.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise PermissionError("Invalid helper socket directory")
    return folder / f"prepare-{port}.sock"


def read_message(stream):
    header = stream.read(4)
    if len(header) != 4:
        raise ValueError("Incomplete native message")
    size, = struct.unpack("=I", header)
    if not 0 < size <= MAX_MESSAGE:
        raise ValueError("Invalid native message size")
    body = stream.read(size)
    if len(body) != size:
        raise ValueError("Incomplete native message")
    return json.loads(body)


def write_message(stream, message):
    body = json.dumps(message, ensure_ascii=False).encode()
    stream.write(struct.pack("=I", len(body)) + body)
    stream.flush()


def start_bridge(player):
    class PrepareRequest(socketserver.StreamRequestHandler):
        def handle(self):
            self.connection.settimeout(10)
            try:
                message = read_message(self.rfile)
                if message["type"] != "prepare":
                    raise ValueError("Invalid command")
                with player.lock:
                    result, _ = player.prepare(message["args"], message["cookies"])
            except (ValueError, KeyError, TypeError, AttributeError, OSError):
                result = {"state": "error", "error": "Invalid native playback request."}
            write_message(self.wfile, {"result": result})

    path = socket_path(player.server_port)
    # The player already owns the matching TCP port, so a leftover socket is stale.
    path.unlink(missing_ok=True)
    bridge = socketserver.ThreadingUnixStreamServer(str(path), PrepareRequest)
    bridge.daemon_threads = True
    threading.Thread(target=bridge.serve_forever, daemon=True).start()
    return bridge


def register_hosts():
    home = Path.home()
    if sys.platform == "darwin":
        config = home / "Library/Application Support"
        chromium_dirs = ("Google/Chrome", "Chromium", "Microsoft Edge", "BraveSoftware/Brave-Browser")
        firefox_dir = config / "Mozilla/NativeMessagingHosts"
        install_dir = config / "YT Local Player"
    else:
        config = Path(os.getenv("XDG_CONFIG_HOME", home / ".config"))
        chromium_dirs = ("google-chrome", "chromium", "microsoft-edge", "BraveSoftware/Brave-Browser")
        firefox_dir = home / ".mozilla/native-messaging-hosts"
        install_dir = Path(os.getenv("XDG_DATA_HOME", home / ".local/share")) / "yt-local-player"

    # Chromium derives an unpacked extension's existing ID from its absolute path.
    script = Path(__file__).resolve()
    unpacked = script.parents[1] / "dist/chrome"
    hex_id = hashlib.sha256(os.fsencode(unpacked)).hexdigest()[:32]
    ids = {hex_id.translate(str.maketrans("0123456789abcdef", "abcdefghijklmnop"))}
    if extra := os.getenv("YTLP_CHROME_ID"):
        if not re.fullmatch("[a-p]{32}", extra):
            raise ValueError("Invalid YTLP_CHROME_ID")
        ids.add(extra)
    origins = [f"chrome-extension://{value}/" for value in sorted(ids)]
    manifests = {config / name / "NativeMessagingHosts": {"allowed_origins": origins}
                 for name in chromium_dirs}
    manifests[firefox_dir] = {"allowed_extensions": [FIREFOX_ID]}
    # Browser-launched processes may lack macOS access to a checkout in Documents.
    install_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    installed = install_dir / "native_host.py"
    with tempfile.NamedTemporaryFile(dir=install_dir, delete=False) as f:
        f.write(script.read_bytes())
        os.fchmod(f.fileno(), 0o700)
    os.replace(f.name, installed)
    for directory, allowlist in manifests.items():
        directory.mkdir(parents=True, exist_ok=True)
        manifest = {"name": HOST_NAME, "description": "YT Local Player", "path": str(installed),
                    "type": "stdio", **allowlist}
        with tempfile.NamedTemporaryFile(mode="w", dir=directory, delete=False) as f:
            json.dump(manifest, f)
        os.replace(f.name, directory / f"{HOST_NAME}.json")


def relay(port=8765):
    try:
        message = read_message(sys.stdin.buffer)
        with socket.socket(socket.AF_UNIX) as conn:
            conn.settimeout(10)
            conn.connect(str(socket_path(port)))
            with conn.makefile("rwb") as stream:
                write_message(stream, message)
                result = read_message(stream)
    except (OSError, ValueError):
        result = {"result": {"state": "error", "error": "Start the updated local helper and retry."}}
    write_message(sys.stdout.buffer, result)


if __name__ == "__main__":
    relay()
