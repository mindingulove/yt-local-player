// Runs in the page world. Read the same player and account configuration
// YouTube is using now, including after watch-page navigation.
(() => {
  document.addEventListener("ylp-read-page-session", (event) => {
    const node = event.target;
    if (node.localName !== "template") return;
    if (node.hasAttribute("data-check-login")) {
      const signedIn = window.ytcfg?.get?.("LOGGED_IN");
      if (typeof signedIn === "boolean") node.setAttribute("data-signed-in", String(signedIn));
      return;
    }
    if (!node.hasAttribute("data-video-id")) return;
    if (node.hasAttribute("data-check-playability")) {
      const id = node.dataset.videoId;
      const element = document.querySelector("#movie_player");
      const live = element?.getPlayerResponse?.();
      // During an ad the native player may report the ad's ID. The watch
      // page also exposes the response for the requested content itself.
      const adResponse = live?.playabilityStatus?.status === "OK" && live.videoDetails?.videoId && live.videoDetails.videoId !== id &&
        (element.classList.contains("ad-showing") || element.classList.contains("ad-interrupting"));
      const content = live?.playabilityStatus && !adResponse ? live : window.ytInitialPlayerResponse;
      if (content?.videoDetails?.videoId === id && content.playabilityStatus?.status === "OK") {
        node.setAttribute("data-playable", "true");
      } else if (content?.playabilityStatus?.status === "LOGIN_REQUIRED" &&
          (!content.videoDetails?.videoId || content.videoDetails.videoId === id)) {
        node.setAttribute("data-verification-required", "true");
      }
      return;
    }
    const config = {};
    for (const key of ["LOGGED_IN", "SESSION_INDEX", "DELEGATED_SESSION_ID", "VISITOR_DATA",
      "INNERTUBE_CLIENT_VERSION", "INNERTUBE_CONTEXT"]) {
      const value = window.ytcfg?.get?.(key);
      if (value !== undefined) config[key] = value;
    }
    const player = document.querySelector("#movie_player")?.getPlayerResponse?.();
    node.setAttribute("data-session", JSON.stringify({
      config, player: player?.videoDetails?.videoId === node.dataset.videoId ? player : null,
    }));
  });
})();
