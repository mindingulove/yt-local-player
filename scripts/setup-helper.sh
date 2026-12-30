#!/bin/bash
# Install local playback dependencies for the standalone Chrome/Firefox helper.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
envdir="$root/dist/helper-env"
if [[ ! -x "$envdir/bin/python" ]]; then "${HELPER_PYTHON:-python3}" -m venv "$envdir"; fi
"$envdir/bin/python" -m pip install --disable-pip-version-check -r "$root/helper/requirements-playback.txt"
"$root/scripts/build-grayjay.sh"
