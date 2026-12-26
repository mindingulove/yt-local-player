chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message.type !== "wasmOffscreenSelect" || sender.tab) return false;
  selectWithWasmWorker(message.input).then(respond, error => respond({ error: error.message }));
  return true;
});
