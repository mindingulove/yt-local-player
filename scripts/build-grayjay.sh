#!/bin/bash
# Build the per-session media source against pinned upstream projects.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
work="$root/YT Local Player/build/grayjay"
source_dir="$root/helper/grayjay"
out="$work/publish"
mkdir -p "$work" "$out"
checkout() {
  local repo="$1" rev="$2" dst="$work/$3"
  if [[ -f "$dst/.revision" && "$(cat "$dst/.revision")" == "$rev" ]]; then return; fi
  local stage
  stage=$(mktemp -d "$work/source.XXXXXXXX")
  curl --fail --silent --show-error --location "https://codeload.github.com/futo-org/$repo/tar.gz/$rev" |
    tar xz -C "$stage" --strip-components=1
  echo "$rev" > "$stage/.revision"
  rm -rf "$dst"
  mv "$stage" "$dst"
}
checkout Grayjay.Engine 9a6b8488aa6c01b5b4a085a09aca5bbe3f02afd6 engine
checkout JustCef ac54c31a649d78a99116591ed182173a5ceee1a1 JustCef
checkout grayjay-plugin-youtube 8ddf4479fae89788d14ae618e2d3bf0b50d20625 youtube
case "$(uname -s)" in Darwin) os=osx;; Linux) os=linux;; *) exit 1;; esac
case "$(uname -m)" in arm64|aarch64) arch=arm64;; x86_64) arch=x64;; *) exit 1;; esac
dotnet publish "$source_dir/GrayjaySource.csproj" -r "$os-$arch" --self-contained true -c Release -o "$out" \
  --artifacts-path "$work/artifacts" -p:GrayjaySources="$work" -p:JustCefSkipRuntimeDownload=true \
  -p:DirectoryBuildTargetsPath="$source_dir/Resources.targets" -p:DebugType=None -p:PublishSingleFile=true --verbosity quiet
if [[ "$os" == osx ]]; then
  for binary in "$out/GrayjaySource" "$out"/*.dylib; do
    local_lines=2
    [[ "$binary" == *.dylib ]] && local_lines=3 # skip the library's own LC_ID_DYLIB
    if otool -L "$binary" | tail -n +"$local_lines" | grep -Eq '^[[:space:]]+/(opt/|usr/local/|Users/)'; then
      echo "Grayjay runtime has an external native dependency: $binary" >&2
      exit 1
    fi
  done
fi
cp "$work/youtube/YoutubeConfig.json" "$out"
tr -d '\r' < "$work/youtube/YoutubeScript.js" > "$out/YoutubeScript.js"
patch -s "$out/YoutubeScript.js" < "$source_dir/visionos.patch"

mkdir -p "$out/Licenses"
cp "$work/youtube/LICENSE" "$out/Licenses/Grayjay-YouTube.txt"
cp "$work/JustCef/LICENSE" "$out/Licenses/JustCef.txt"
curl --fail --silent --show-error --location "https://raw.githubusercontent.com/futo-org/Grayjay.Desktop/ca357b7ebe130edaec1a892960218bbf68455fa5/LICENSE.md" -o "$out/Licenses/Grayjay-Desktop.md"
# Keep only the current publish in the standalone helper's runtime directory.
mkdir -p "$root/dist/grayjay"
rsync -a --delete "$out/" "$root/dist/grayjay/"
