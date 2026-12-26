"""Stage the locked yt-dlp/Pyodide runtime for Safari and the browser archives."""
import json
import shutil
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MODULES = ROOT / "node_modules"
PORT = MODULES / "@project516/yt-dlp-wasm"
PYODIDE = MODULES / "pyodide"
DEST = ROOT / "extension/lib/wasm-runtime"
lock = json.loads((ROOT / "package-lock.json").read_text())["packages"]
for package in (PORT, PYODIDE):
    metadata = package / "package.json"
    if not metadata.exists() or json.loads(metadata.read_text())["version"] != lock[str(package.relative_to(ROOT))]["version"]:
        subprocess.run(["npm", "ci", "--ignore-scripts", "--no-audit", "--no-fund"], cwd=ROOT, check=True)
        break
DEST.mkdir(parents=True, exist_ok=True)
for name in ("pyodide.mjs", "pyodide.asm.mjs", "pyodide.asm.wasm", "pyodide-lock.json", "python_stdlib.zip"):
    shutil.copyfile(PYODIDE / name, DEST / name)
for name in ("dist/snapshot.bin", "src/snapshot.mjs", "LICENSE", "LICENSE.upstream"):
    shutil.copyfile(PORT / name, DEST / Path(name).name)
