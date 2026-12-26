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
