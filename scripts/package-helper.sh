#!/bin/bash
# Build the native tools on the build Mac; end users only need the Safari app.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
build="$root/YT Local Player/build/helper-tools"
envdir="$root/YT Local Player/build/helper-env"
mkdir -p "$build"
if [[ ! -x "$envdir/bin/python" ]]; then "${HELPER_PYTHON:-python3.12}" -m venv "$envdir"; fi
py="$envdir/bin/python"
"$py" -m pip install --disable-pip-version-check -q 'pyinstaller==6.16.0' 'yt-dlp[default]==2026.12.12' 'imageio-ffmpeg==0.6.0'
cd "$build"
if [[ -x dist/NativeHelper.app/Contents/MacOS/NativeHelper && -x dist/ffmpeg && dist/NativeHelper.app -nt "$root/helper/server.py" && dist/NativeHelper.app -nt "$root/helper/bundled.py" && dist/NativeHelper.app -nt "$root/scripts/package-helper.sh" ]]; then exit 0; fi
"$py" -m PyInstaller --noconfirm --onedir --windowed --name NativeHelper --osx-bundle-identifier io.github.ytlocalplayer.helper \
  --collect-all yt_dlp --collect-all yt_dlp_ejs --copy-metadata yt-dlp \
  --exclude-module imageio_ffmpeg "$root/helper/bundled.py"
ffmpeg="$("$py" -c 'import imageio_ffmpeg; print(imageio_ffmpeg.get_ffmpeg_exe())')"
cp "$ffmpeg" dist/ffmpeg
chmod +x dist/ffmpeg
notices="dist/NativeHelper.app/Contents/Resources/Licenses"
mkdir -p "$notices"
"$py" - "$notices" <<'PYNOTICES'
from importlib.metadata import distributions
from pathlib import Path
import sys
out = Path(sys.argv[1])
for dist in distributions():
    for entry in dist.files or []:
        if ".dist-info/" in str(entry) and entry.name.lower().startswith(("license", "copying", "notice")):
            source = Path(dist.locate_file(entry))
            if source.is_file():
                (out / (dist.metadata["Name"] + "-" + entry.name)).write_bytes(source.read_bytes())
PYNOTICES
"$ffmpeg" -L > "$notices/FFmpeg.txt" 2>&1
codesign --force --sign - --entitlements "$root/helper/inherit.plist" dist/NativeHelper.app
codesign --force --sign - --entitlements "$root/helper/inherit.plist" dist/ffmpeg
