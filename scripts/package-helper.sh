#!/bin/bash
# Build the native tools on the build Mac; end users only need the Safari app.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
build="$root/YT Local Player/build/helper-tools"
envdir="$root/YT Local Player/build/helper-env"
mkdir -p "$build"
if [[ ! -x "$envdir/bin/python" ]]; then "${HELPER_PYTHON:-python3.12}" -m venv "$envdir"; fi
py="$envdir/bin/python"
"$py" -m pip install --disable-pip-version-check -q 'pyinstaller==6.16.0' -r "$root/helper/requirements-playback.txt" 'imageio-ffmpeg==0.6.0'
cd "$build"
if [[ -x dist/NativeHelper.app/Contents/Helpers/GrayjaySource.app/Contents/MacOS/GrayjaySource &&
      -x dist/NativeHelper.app/Contents/Helpers/deno && -x dist/ffmpeg ]] &&
   [[ -z "$(find "$root/helper" "$root/scripts/build-grayjay.sh" "$root/scripts/package-helper.sh" \
       -type f ! -path '*/__pycache__/*' -newer dist/NativeHelper.app -print -quit)" ]]; then exit 0; fi
"$root/scripts/build-grayjay.sh"
"$py" -m PyInstaller --noconfirm --onedir --windowed --name NativeHelper --osx-bundle-identifier io.github.ytlocalplayer.helper \
  --collect-all yt_dlp --collect-all yt_dlp_ejs --copy-metadata yt-dlp \
  --exclude-module deno --exclude-module imageio_ffmpeg "$root/helper/bundled.py"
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
contents="dist/NativeHelper.app/Contents"
tools="$contents/Helpers"
gray="$tools/GrayjaySource.app/Contents"
mkdir -p "$gray/MacOS" "$gray/Resources" "$contents/Resources/plugins/bgutil/yt_dlp_plugins/extractor"
cp "$root"/dist/grayjay/{GrayjaySource,*.dylib} "$gray/MacOS/"
cp -R "$root"/dist/grayjay/{YoutubeConfig.json,YoutubeScript.js,Licenses} "$gray/Resources/"
cp "$root/helper/grayjay/Info.plist" "$gray/Info.plist"
cp "$envdir/bin/deno" "$tools/deno"
plugins=$("$py" -c 'from importlib.metadata import distribution; print(distribution("bgutil-ytdlp-pot-provider").locate_file("yt_dlp_plugins/extractor"))')
cp "$plugins"/getpot_bgutil*.py "$contents/Resources/plugins/bgutil/yt_dlp_plugins/extractor/"
codesign --force --sign - "$gray"/MacOS/*.dylib
codesign --force --sign - --entitlements "$root/helper/inherit.plist" "$tools/GrayjaySource.app"
codesign --force --sign - --entitlements "$root/helper/inherit.plist" "$tools/deno"
codesign --force --sign - --entitlements "$root/helper/inherit.plist" dist/NativeHelper.app
codesign --force --sign - --entitlements "$root/helper/inherit.plist" dist/ffmpeg
