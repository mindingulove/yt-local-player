import { loadPyodide } from "../wasm-runtime/pyodide.mjs";
import createModule from "../wasm-runtime/pyodide.asm.mjs";
import { loadSnapshot } from "../wasm-runtime/snapshot.mjs";

let runtime;
async function initialize() {
  const indexURL = new URL("../wasm-runtime/", import.meta.url).href;
  const response = await fetch(indexURL + "snapshot.bin");
  if (!response.ok) throw new Error("The installed yt-dlp snapshot could not be loaded.");
  const archive = new Uint8Array(await new Response(response.body.pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());
  const py = await loadSnapshot({ archive, loadPyodide, createModule, indexURL });
  py.runPython(`
import json
from yt_dlp import YoutubeDL
def select_formats(payload):
    data = json.loads(payload)
    with YoutubeDL({"quiet": True, "no_warnings": True, "simulate": True,
                    "check_formats": False, "format": "bestvideo+bestaudio/best"}, auto_init=False) as ydl:
        result = ydl.process_ie_result(data, download=False)
        return json.dumps([f["format_id"] for f in result.get("requested_formats") or [result]])
`);
  return py;
}
function formatInput(data) {
  if (!Array.isArray(data?.formats) || !data.formats.length || data.formats.length > 512) throw new Error("Invalid format list.");
  const formats = data.formats.map((f) => {
    const url = new URL(f.url);
    if (url.protocol !== "https:" || !/(^|\.)(googlevideo|youtube)\.com$/.test(url.hostname) || url.username || url.password) {
      throw new Error("Unexpected media origin.");
    }
    if (!/^(hls|\d{1,4})$/.test(f.format_id)) throw new Error("Invalid format ID.");
    return { url: url.href, format_id: f.format_id, ext: f.ext === "m4a" ? "m4a" : "mp4",
      protocol: f.protocol === "m3u8_native" ? "m3u8_native" : "https",
      vcodec: f.vcodec === "none" ? "none" : "avc1", acodec: f.acodec === "none" ? "none" : "mp4a",
      height: Number.isFinite(f.height) ? f.height : undefined, tbr: Number.isFinite(f.tbr) ? f.tbr : undefined };
  });
  return { id: String(data.id).slice(0, 64), title: String(data.title).slice(0, 512), extractor: "youtube", extractor_key: "Youtube", formats };
}

export async function selectFormats(data) {
  const input = formatInput(data);
  runtime ??= initialize();
  const py = await runtime;
  const select = py.globals.get("select_formats");
  try { return { selected: JSON.parse(select(JSON.stringify(input))) }; }
  finally { select.destroy(); }
}
