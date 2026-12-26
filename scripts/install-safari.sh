#!/bin/bash
# Build the signed Safari app with your Local.xcconfig, install it to /Applications and
# launch it once so Safari registers the extension.
set -eo pipefail   # a failed build must not get installed
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
"$ROOT/scripts/package-helper.sh"
python3 "$ROOT/scripts/package-wasm.py"
cp "$ROOT/vendor/hls.min.js" "$ROOT/extension/lib/hls.min.js"
cd "$ROOT/YT Local Player"
[ -f "$ROOT/Local.xcconfig" ] || { echo "Create Local.xcconfig first (see Local.xcconfig.example)"; exit 1; }
xcodebuild -scheme "YT Local Player" -configuration Release -derivedDataPath build \
  -xcconfig "$ROOT/Local.xcconfig" -allowProvisioningUpdates build | grep -E "error:|BUILD"
# Stage a fresh bundle: merging into the previous app leaves deleted resources
# in the signed extension, and Safari can refuse to load the update.
DEST="/Applications/YT Local Player.app"
STAGE="$(mktemp -d /Applications/.yt-local-player.XXXXXXXX)"
trap 'rmdir "$STAGE" 2>/dev/null || true' EXIT
ditto "build/Build/Products/Release/YT Local Player.app" "$STAGE/new.app"
codesign --verify --deep --strict "$STAGE/new.app"
if [ -e "$DEST" ]; then mv "$DEST" "$STAGE/previous.app"; fi
if ! mv "$STAGE/new.app" "$DEST"; then
  if [ -d "$STAGE/previous.app" ]; then mv "$STAGE/previous.app" "$DEST"; fi
  exit 1
fi
rm -rf "$STAGE/previous.app"
rm -rf build/Build/Products   # one registered copy only, or Safari lists the extension twice
open "/Applications/YT Local Player.app"
