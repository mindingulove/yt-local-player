// Bound worker lifetime even if the tab closes or WebKit rejects a module.
globalThis.selectWithWasmWorker = function selectWithWasmWorker(input) {
  const api = globalThis.browser || globalThis.chrome;
  // Safari can suspend workers spawned from nonpersistent extension pages.
  // Keep its shared runtime in the background document, outside the watch tab.
  if (api.runtime.getURL("").startsWith("safari-web-extension:")) {
    return import(api.runtime.getURL("lib/wasm-player/engine.mjs")).then(engine => engine.selectFormats(input));
  }
  return new Promise((resolve, reject) => {
    const worker = new Worker(api.runtime.getURL("lib/wasm-player/worker.mjs"), { type: "module" });
    const finish = (callback, value) => {
      clearTimeout(timeout);
      worker.terminate();
      callback(value);
    };
    const timeout = setTimeout(() => finish(reject, new Error("Timed out starting the bundled yt-dlp runtime.")), 15000);
    worker.onerror = (e) => finish(reject, new Error(e.message || "The browser could not load the yt-dlp worker."));
    worker.onmessage = ({ data }) => finish(resolve, data);
    worker.postMessage(input);
  });
};
