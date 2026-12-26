(() => {
  async function selectPageFormats(info, videoId, signal) {
    const formats = [];
    const add = (f, kind) => formats.push({
      format_id: String(formats.length), url: f.url, ext: kind === "audio" ? "m4a" : "mp4",
      vcodec: kind === "audio" ? "none" : "avc1", acodec: kind === "video" ? "none" : "mp4a",
      height: f.height, tbr: f.bitrate ? f.bitrate / 1000 : undefined,
    });
    for (const f of info.progressiveFormats) add(f, "combined");
    for (const f of YLP.playableVideoFormats(info)) add(f, "video");
    const audio = YLP.playableAudioFormat(info);
    if (audio) add(audio, "audio");
    if (info.hls) formats.push({ format_id: "hls", url: info.hls, ext: "mp4", protocol: "m3u8_native", vcodec: "avc1", acodec: "mp4a" });
    if (!formats.length) return info;
    let timeout;
    try {
      const result = await Promise.race([
        browser.runtime.sendMessage({ type: "wasmSelect", input: { id: videoId, title: info.title || videoId, formats } }),
        new Promise((resolve) => { timeout = setTimeout(resolve, 4000); }),
      ]);
      signal.throwIfAborted();
      const first = formats.find((f) => result?.selected?.includes(f.format_id) && f.vcodec !== "none");
      if (!first) YLP.mark?.("pageFormatFallback");
      else YLP.mark?.("wasmFormatSelected");
      return { ...info, wasmQuality: first?.format_id === "hls" ? "auto" : first?.height };
    } catch (error) {
      signal.throwIfAborted();
      YLP.mark?.("pageFormatFallback");
      return info;
    } finally { clearTimeout(timeout); }

  }

  async function getWasmPlayer(id, signal) {
    // The site initializes the account and player asynchronously during navigation.
    let page;
    for (let attempt = 0; attempt < 20; attempt++) {
      signal.throwIfAborted();
      page = YLP.getPageInfo(id);
      if (page.loginRequired || page.isUpcoming || (page.ok && YLP.hasPlaybackSource(page))) break;
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    signal.throwIfAborted();
    if (page.ok && YLP.hasPlaybackSource(page)) return selectPageFormats(page, id, signal);
    if (page.loginRequired || page.isUpcoming || (!page.ok && page.reason !== "unknown error")) return page;
    return { ...page, ok: false, reason: "The watch page has not supplied a direct media URL for this player." };
  }
  globalThis.YLP = Object.assign(globalThis.YLP || {}, { getWasmPlayer });
})();
