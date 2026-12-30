// Replaces the YouTube watch-page player with a plain <video>.
//
// Browser source: streams straight from YouTube's video servers
// using lib/innertube.js — HLS when available (Safari plays it natively),
// otherwise lib/dash-player.js. A Save button downloads and muxes an mp4.
// Safari defaults to the bundled local helper for downloaded MP4 playback.
(() => {
  let settings = {
    enabled: true,
    playbackSource: "yt-dlp",
    quality: "auto",
    captions: "off",
    hideAds: true,
    hideShorts: true,
    returnDislike: true,
    sponsorBlock: true,
    sbCategories: ["sponsor", "selfpromo", "interaction"],
    sbMode: "auto", // "auto" skips; "ask" shows a Skip button
    sbExtras: true, // highlight button + whole-video labels
    saveEnabled: false, // Save (download) button is opt-in
    scrollHintDismissed: false,
  };
  let settingsReady = false;
  let currentId = null;
  let overlay = null; // {root, video, status, toolbar}
  let dash = null;
  let saveAbort = null;
  let pollTimer = null;
  let suppressTimer = null;
  let nativeVideoId = null;
  let verificationHandoff = null;
  const VERIFY_KEY = "ylp-verification-return";
  const previousMute = new WeakMap();
  function muteNative(video) {
    if (!previousMute.has(video)) previousMute.set(video, { muted: video.muted, defaultMuted: video.defaultMuted });
    video.defaultMuted = video.muted = true;
  }
  // Load-time marks (ms since page load), readable at <html data-ylp-timing>.
  const timing = {};
  function mark(name) {
    timing[name] = Math.round(performance.now());
    document.documentElement.dataset.ylpTiming = JSON.stringify(timing);
  }
  globalThis.YLP = Object.assign(globalThis.YLP || {}, { mark });

  function helper(path) {
    const message = { type: "helper", path };
    if (path.startsWith("/prepare?")) message.signedIn = YLP.getLoginState?.(overlay?.initialLoginState) ?? null;
    return browser.runtime.sendMessage(message);
  }

  // Tiny DOM builder (avoids innerHTML, which YouTube's Trusted Types policy blocks).
  function h(tag, props = {}, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
      else if (k === "class") el.className = v;
      else el[k] = v;
    }
    el.append(...children.flat().filter((c) => c != null && c !== false));
    return el;
  }

  function videoIdFromUrl() {
    if (location.pathname !== "/watch") return null;
    return new URLSearchParams(location.search).get("v");
  }

  // Consume a one-time handoff before the page starts its player. Keeping the
  // clean URL in history lets reloads and shared links use the selected source.
  function consumePlayerSwitch() {
    const url = new URL(location.href);
    // A YouTube sign-in redirect can replace the watch history entry and
    // drop its timestamp. Keep only the video and position in this tab.
    try { verificationHandoff = JSON.parse(sessionStorage.getItem(VERIFY_KEY) || "null"); } catch {}
    const id = videoIdFromUrl();
    const check = url.hash.match(/^#ylp-check=([\da-f-]{36})$/);
    if (check && id) {
      verificationHandoff = { id, key: check[1] };
      try { sessionStorage.setItem(VERIFY_KEY, JSON.stringify(verificationHandoff)); } catch {}
      url.hash = "";
    } else if (!url.searchParams.has("ylp-native")) {
      // Discard transient state written by older same-tab handoffs.
      if (verificationHandoff && !verificationHandoff.key) clearVerificationHandoff();
      return;
    }
    if (id && url.searchParams.get("ylp-native") === id) nativeVideoId = id;
    url.searchParams.delete("ylp-native");
    history.replaceState(history.state, "", url.href);
  }

  function clearVerificationHandoff() {
    verificationHandoff = null;
    try { sessionStorage.removeItem(VERIFY_KEY); } catch {}
  }

  function extensionVideoId() {
    const id = videoIdFromUrl();
    if (id && verificationHandoff) {
      if (verificationHandoff.id === id) return null;
      clearVerificationHandoff();
    }
    if (nativeVideoId === id) return null;
    nativeVideoId = null;
    return id;
  }

  // Last position per video, so reopening a video resumes where you left off.
  const POS_KEY = "ylp-positions";
  function savedPosition(id) {
    try {
      return JSON.parse(sessionStorage.getItem(POS_KEY) || "{}")[id] || 0;
    } catch {
      return 0;
    }
  }
  function savePosition(id, t, duration) {
    try {
      const all = JSON.parse(sessionStorage.getItem(POS_KEY) || "{}");
      // Near the end counts as finished: start over next time.
      if (t < 5 || (duration && t > duration - 10)) delete all[id];
      else all[id] = Math.floor(t);
      const keys = Object.keys(all);
      if (keys.length > 200) delete all[keys[0]];
      sessionStorage.setItem(POS_KEY, JSON.stringify(all));
    } catch {}
  }

  // Where to start: this tab's own saved position wins (it's newer than the
  // t= YouTube puts on "continue watching" links), else the URL's t=.
  function startTimeFromUrl() {
    return savedPosition(currentId) || parseT(new URLSearchParams(location.search).get("t"));
  }

  function parseT(t) {
    if (!t) return 0;
    if (/^\d+$/.test(t)) return +t;
    const m = t.match(/(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?/);
    return m ? (+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0) : 0;
  }

  // Timestamp links for the current video (description, comments, chapters)
  // would seek YouTube's hidden player; seek ours instead.
  function onLinkClick(e) {
    if (!overlay || overlay.mini || overlay.video.hidden) return;
    const a = e.target.closest?.("a[href]");
    if (!a || a.closest("#ylp-overlay")) return;
    const url = new URL(a.href, location.href);
    if (url.pathname !== "/watch" || url.searchParams.get("v") !== currentId || !url.searchParams.has("t")) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    seekPlayer(parseT(url.searchParams.get("t")));
    overlay.video.play().catch(() => {});
    overlay.root.scrollIntoView({ behavior: "smooth", block: "center" });
  }

  const ytPlayer = () => document.querySelector("#movie_player");

  // Keep YouTube's own <video> (and any ad in it) paused and muted.
  function suppressYouTube() {
    const videos = document.querySelectorAll("#movie_player video, ytd-watch-flexy video, ytd-miniplayer video");
    for (const v of videos) {
      if (v.closest("#ylp-overlay")) continue; // never touch our own players
      muteNative(v);
      if (!v.paused) v.pause();
    }
  }

  function onAnyPlay(e) {
    const t = e.target;
    if (verificationHandoff && verificationHandoff.id === videoIdFromUrl() && t instanceof HTMLMediaElement) {
      t.muted = true;
      return;
    }
    if ((overlay || (settings.enabled && extensionVideoId())) && t instanceof HTMLVideoElement && !t.closest("#ylp-overlay") && !t.closest("ytd-video-preview")) {
      muteNative(t);
      t.pause();
    }
  }

  function teardown() {
    playToken++;
    overlay?.cancelCheck?.();
    releaseHelper(overlay);
    overlay?.lookupAbort?.abort();
    overlay?.cancelPlayback?.();
    clearDislikes();
    document.documentElement.classList.remove("ylp-mini-active");
    clearTimeout(pollTimer);
    clearInterval(suppressTimer);
    pollTimer = suppressTimer = null;
    dash?.destroy();
    dash = null;
    saveAbort?.abort();
    saveAbort = null;
    if (overlay) {
      overlay.controls?.destroy();
      overlay.hls?.destroy();
      if (currentId && !overlay.video.hidden) savePosition(currentId, playerPosition(), playerDuration());
      overlay.video.pause();
      overlay.video.removeAttribute("src");
      overlay.video.load();
      overlay.root.remove();
      overlay.toolbar.remove();
      overlay.submitPanel?.remove();
      overlay.scrollHint?.remove();
      overlay.trackEls?.forEach((el) => URL.revokeObjectURL(el.src));
    }
    ytPlayer()?.classList.remove("ylp-active");
    for (const video of document.querySelectorAll("#movie_player video, ytd-watch-flexy video, ytd-miniplayer video")) {
      const before = previousMute.get(video);
      if (!before) continue;
      video.defaultMuted = before.defaultMuted;
      video.muted = before.muted;
      previousMute.delete(video);
    }
    overlay = null;
    info = null;
    currentId = null;
  }

  // ---- overlay UI -------------------------------------------------------

  function createToolbar() {
    const toolbar = h("div", { class: "ylp-toolbar", hidden: true });
    // Scrollable bar: vertical wheel scrolls it sideways; fade the clipped edges.
    const updateFades = () => {
      toolbar.classList.toggle("ylp-fade-start", toolbar.scrollLeft > 2);
      toolbar.classList.toggle("ylp-fade-end", toolbar.scrollLeft + toolbar.clientWidth < toolbar.scrollWidth - 2);
    };
    toolbar.addEventListener("scroll", updateFades);
    new ResizeObserver(updateFades).observe(toolbar);
    toolbar.addEventListener(
      "wheel",
      (e) => {
        if (toolbar.scrollWidth <= toolbar.clientWidth || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
        e.preventDefault();
        toolbar.scrollLeft += e.deltaY;
      },
      { passive: false }
    );
    return toolbar;
  }

  function playerPosition() {
    return overlay?.pendingSeek?.time ?? overlay?.helperTarget ?? ((overlay?.helperOffset || 0) + (overlay?.video.currentTime || 0));
  }

  function playerDuration() {
    if (!overlay?.helperMode) return Number.isFinite(overlay?.video.duration) ? overlay.video.duration : 0;
    if (overlay.helperDuration > 0) return overlay.helperDuration;
    if (info?.durationSec > 0) return info.durationSec;
    const v = overlay.video;
    const end = v.seekable.length ? v.seekable.end(v.seekable.length - 1) : 0;
    return (overlay.helperOffset || 0) + Math.max(v.currentTime || 0, end, Number.isFinite(v.duration) ? v.duration : 0);
  }

  async function seekPlayer(seconds) {
    if (!overlay || !Number.isFinite(seconds)) return;
    const player = overlay;
    player.pendingSeek = null;
    const v = player.video;
    const total = playerDuration();
    const target = Math.max(0, total ? Math.min(seconds, total - 0.1) : seconds);
    if (!overlay.helperMode) { v.currentTime = target; return; }
    const local = target - (overlay.helperOffset || 0);
    for (let i = 0; overlay.helperPlaying && i < v.seekable.length; i++) {
      if (v.seekable.start(i) <= local && local <= v.seekable.end(i)) {
        v.currentTime = local;
        return;
      }
    }
    savePosition(currentId, target, total);
    const session = player.helperSession;
    const request = player.pendingSeek = { time: target };
    const active = () => overlay === player && player.pendingSeek === request && player.helperSession === session;
    await new Promise(resolve => setTimeout(resolve, 250));
    if (!active()) return;
    if (session && player.prepareSent && target >= player.streamStart) {
      const state = await helper(`/status?session=${session}&at=${Math.floor(target * 1000)}`).catch(() => null);
      if (!active()) return;
      if (!state || state.state === "offline") {
        player.pendingSeek = null;
        showToast("Local helper unavailable. Try seeking again.");
        return;
      }
      if (state.state === "error" && state.code) {
        player.pendingSeek = null;
        showToast(state.error);
        return;
      }
      if (state.window) {
        const paused = player.helperPlaying ? v.paused : player.helperPaused;
        player.pendingSeek = null;
        attachHelperMedia(player, state.window.url, state.window.offset, target, paused);
        return;
      }
    }
    player.pendingSeek = null;
    return playViaHelper(currentId, target);
  }

  function buildOverlay() {
    const video = h("video", { controls: true, playsInline: true, preload: "auto", hidden: true });
    video.addEventListener("loadedmetadata", () => mark("metadata"), { once: true });
    video.addEventListener("playing", () => mark("playing"), { once: true });
    video.addEventListener("timeupdate", checkSponsorSkip);
    let lastSave = 0;
    video.addEventListener("timeupdate", () => {
      if (Date.now() - lastSave < 3000 || !currentId || !video.readyState || video.seeking) return;
      lastSave = Date.now();
      if (overlay?.video === video) savePosition(currentId, playerPosition(), playerDuration());
    });
    // If an error was shown but playback recovered, hide it.
    video.addEventListener("playing", () => {
      if (overlay?.video === video) showVideo();
    });
    // Restore the last volume the user chose (the controls save it).
    try {
      const saved = parseFloat(localStorage.getItem("ylp-volume"));
      if (saved > 0 && saved <= 1) video.volume = saved; // 0 was saved by an old slider bug
    } catch {}
    const status = h("div", { class: "ylp-status" });
    const toolbar = createToolbar();
    const minibar = h(
      "div",
      { class: "ylp-minibar" },
      h("button", { title: "Expand (i)", onclick: () => expandMini() }, "⤢"),
      h("button", { title: "Close", onclick: () => closeMini() }, "✕")
    );
    const account = accountLink();
    const root = h("div", { id: "ylp-overlay" }, video, status, minibar, account);
    const controls = YLP.createControls(video, root, { duration: playerDuration, position: playerPosition, seek: seekPlayer, onCaptions: toggleCaptions });
    isolateControlEvents(root);
    return { root, video, status, toolbar, controls, account };
  }

  function isolateControlEvents(root) {
    // Our overlay lives inside YouTube's #movie_player; stop pointer events
    // bubbling into it, or YouTube's handlers break dragging the seek bar.
    for (const type of ["mousedown", "mouseup", "mousemove", "click", "dblclick", "pointerdown", "pointerup", "pointermove", "touchstart", "touchmove", "touchend", "wheel", "contextmenu", "keydown"]) {
      root.addEventListener(type, (e) => e.stopPropagation());
    }
  }

  function button(label, onclick) {
    return h("button", { onclick }, label);
  }

  function signInUrl(switchAccount = false) {
    const next = new URL(location.href);
    const at = Math.floor(playerPosition() || overlay?.resumeState?.at || startTimeFromUrl());
    if (at > 0) next.searchParams.set("t", at + "s");
    const signin = new URL("/signin", next.origin);
    signin.searchParams.set("next", next.pathname + next.search);
    if (!switchAccount) return signin.href;
    const chooser = new URL("https://accounts.google.com/AccountChooser");
    chooser.searchParams.set("service", "youtube");
    chooser.searchParams.set("continue", signin.href);
    return chooser.href;
  }

  function accountLink(actionLabel = null) {
    const switchAccount = actionLabel === "Switch account";
    const link = h("a", {
      class: actionLabel ? "ylp-verify" : "ylp-account",
      hidden: !actionLabel,
      href: signInUrl(switchAccount),
    }, actionLabel || "Sign in to YouTube");
    link.addEventListener("click", () => {
      link.href = signInUrl(switchAccount);
      if (overlay) overlay.awaitingAccountReturn = true;
    });
    return link;
  }
  function refreshAccountLink() {
    if (!overlay?.account || overlay.mini || currentId !== videoIdFromUrl()) return;
    const signedIn = YLP.getLoginState(overlay.initialLoginState);
    overlay.account.hidden = signedIn !== false || !!info?.loginRequired;
  }

  function retryPlayer() {
    const id = currentId;
    teardown();
    setup(id);
  }

  function onPlayerFocus() {
    if (overlay?.awaitingAccountReturn && currentId === videoIdFromUrl()) {
      overlay.awaitingAccountReturn = false;
      retryPlayer();
    } else {
      refreshAccountLink();
    }
  }

  function useYouTubePlayer() {
    const url = new URL("/watch", location.origin);
    if (currentId === videoIdFromUrl()) url.search = location.search;
    url.searchParams.set("v", currentId);
    url.searchParams.set("ylp-native", currentId);
    const at = Math.floor(playerPosition() || overlay?.resumeState?.at || startTimeFromUrl());
    if (at > 0) url.searchParams.set("t", at + "s");
    else url.searchParams.delete("t");
    location.assign(url.href);
  }

  function nativeCheckStatus(msg) {
    if (location.pathname === "/signin" && verificationHandoff?.key === msg.key) return "challenge";
    if (location.pathname !== "/watch") return "waiting";
    if (!verificationHandoff || verificationHandoff.key !== msg.key || videoIdFromUrl() !== msg.id) return "left";
    return watchVerificationStatus(msg.id);
  }

  function watchVerificationStatus(id) {
    if (videoIdFromUrl() !== id) return "waiting";
    for (const frame of document.querySelectorAll('iframe[src*="/recaptcha/"]')) {
      const url = new URL(frame.src);
      const box = frame.getBoundingClientRect();
      if (url.protocol === "https:" && ["www.google.com", "www.recaptcha.net"].includes(url.hostname) &&
          url.pathname.endsWith("/bframe") && box.width > 0 && box.height > 0 &&
          box.right > 0 && box.bottom > 0 && box.left < innerWidth && box.top < innerHeight &&
          getComputedStyle(frame).visibility === "visible") return "challenge";
    }
    const node = document.createElement("template");
    node.dataset.videoId = id;
    node.setAttribute("data-check-playability", "");
    document.documentElement.appendChild(node);
    try {
      node.dispatchEvent(new Event("ylp-read-page-session", { bubbles: true }));
      if (node.hasAttribute("data-verification-required")) return "challenge";
      return node.hasAttribute("data-playable") ? "ready" : "waiting";
    } finally { node.remove(); }
  }

  function backgroundVerification(player, id, alreadyRetried, ref) {
    return new Promise(resolve => {
      let port = null, reconnectAt = 0, delay = 2000, shown = "";
      let showingWatchPrompt = false;
      const observedChallenge = new Set();
      const failures = {
        closed: "The check tab closed.",
        navigated: "The check tab left this video.",
        context_unavailable: "The browser could not keep the check tab inactive in this profile.",
        tab_unavailable: "The browser could not open the check tab.",
        watch_changed: "The browser reported a different watch page.",
        disconnected: "The background connection ended.",
      };
      function report(stage, text, action) {
        if (shown === stage) return;
        shown = stage;
        setStatus(h("div", {}, text), action);
        if (/^[0-9a-f]{10}$/.test(ref)) {
          void helper(`/check-event?ref=${ref}&stage=${stage}`).catch(() => {});
        }
      }
      function finish(ready) {
        if (player.cancelCheck !== cancel) return;
        player.cancelCheck = null;
        if (showingWatchPrompt) document.documentElement.classList.remove("ylp-show-verification");
        clearInterval(timer);
        const previous = port;
        port = null;
        previous?.disconnect();
        resolve(ready);
      }
      const cancel = () => finish(false);
      player.cancelCheck = cancel;
      function observe(status, view) {
        if (status === "challenge") {
          observedChallenge.add(view);
          if (port) report("challenge", "YouTube is asking for verification. Playback will retry when it clears.",
            button("Open YouTube check", () => send("show")));
          else report("challenge", "YouTube is asking for verification in this tab. Playback will retry when it clears.",
            button("View YouTube prompt", () => {
              showingWatchPrompt = true;
              document.documentElement.classList.add("ylp-show-verification");
            }));
        } else if (status === "ready" && (!alreadyRetried || observedChallenge.has(view))) {
          report("confirmed", "YouTube reports the video is playable. Retrying…");
          finish(true);
        }
      }
      function disconnected(connection, reason) {
        if (port !== connection || player.cancelCheck !== cancel) return;
        port = null;
        connection?.disconnect();
        reconnectAt = Date.now() + delay;
        delay = Math.min(delay * 2, 60000);
        if (!Object.hasOwn(failures, reason)) reason = "disconnected";
        report(reason, failures[reason] + " Checking this tab and reconnecting automatically.");
      }
      function send(action) {
        try { port?.postMessage(action); }
        catch { disconnected(port, "disconnected"); }
      }
      function connect() {
        try {
          const connection = browser.runtime.connect({ name: "yt-check:" + id });
          port = connection;
          connection.onDisconnect.addListener(() => disconnected(connection, "disconnected"));
          connection.onMessage.addListener(status => {
            if (port !== connection) return;
            if (status?.failure) return disconnected(connection, status.failure);
            observe(status, "background");
          });
          report("checking", alreadyRetried ? "Waiting for a new verification response from YouTube." : "Checking playback in the background…",
            button("Open YouTube check", () => send("show")));
        } catch { disconnected(port, "disconnected"); }
      }
      const timer = setInterval(() => {
        if (port) return send("poll");
        observe(watchVerificationStatus(id), "watch");
        if (player.cancelCheck === cancel && !showingWatchPrompt && Date.now() >= reconnectAt) connect();
      }, 1000);
      connect();
    });
  }

  const btnRetry = () => button("Retry", retryPlayer);
  const btnHelper = () =>
    button("Try local helper", () => {
      clearTimeout(pollTimer);
      overlay.cancelPlayback?.();
      overlay.hls?.destroy();
      dash?.destroy();
      dash = null;
      playViaHelper(currentId);
    });

  function setStatus(...children) {
    if (!overlay) return;
    overlay.video.hidden = true;
    overlay.controls.setAvailable(false);
    overlay.status.hidden = false;
    overlay.status.replaceChildren(...children.flat().filter(Boolean));
  }

  function showError(title, detail, ...buttons) {
    showPlayerActions(title, detail, [...buttons, button("Use YouTube player", useYouTubePlayer)]);
  }

  function showPlayerActions(title, detail, buttons) {
    overlay?.cancelPlayback?.();
    setStatus(
      h("div", {}, title),
      detail ? h("pre", {}, detail) : null,
      h("div", { class: "ylp-buttons" }, ...buttons)
    );
  }

  // The toolbar sits under the player (above the title) so Safari's native
  // control bar can never cover it; falls back to inside the overlay.
  // The toolbar sits in YouTube's channel/actions row (between Subscribe and
  // Like/Share), else under the player, else inside the overlay.
  function placeToolbar() {
    if (!overlay) return;
    const tb = overlay.toolbar;
    const row = document.querySelector("ytd-watch-metadata #top-row");
    const actions = row?.querySelector(":scope > #actions");
    if (row && actions) {
      if (tb.parentNode !== row || tb.nextElementSibling !== actions) row.insertBefore(tb, actions);
      // Line up with YouTube's buttons: same top offset and height as #actions.
      const a = getComputedStyle(actions);
      tb.style.marginTop = a.marginTop;
      tb.style.height = actions.offsetHeight ? `${actions.offsetHeight}px` : "";
    } else {
      tb.style.marginTop = tb.style.height = "";
      const parent = document.querySelector("ytd-watch-flexy #below") || overlay.root;
      if (tb.parentNode !== parent) parent.prepend(tb);
    }
    const docked = tb.parentNode !== overlay.root;
    tb.classList.toggle("ylp-docked", docked);
    tb.classList.toggle("ylp-in-row", tb.parentNode === row);
    // Follow YouTube's theme: copy the title colour, and pick its light/dark chip tint.
    const title = document.querySelector("ytd-watch-metadata h1, #title h1");
    const color = docked && title ? getComputedStyle(title).color : "";
    const rgb = color.match(/\d+/g);
    const dark = !docked || (rgb ? 0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2] > 140 : false);
    for (const el of [tb, overlay.submitPanel]) {
      if (!el) continue;
      el.style.color = color;
      el.classList.toggle("ylp-dark", dark);
    }
    maybeShowScrollHint();
    renderDislikes();
  }

  // First time the bar overflows, nudge it and show a tip until "Got it".
  function maybeShowScrollHint() {
    const tb = overlay?.toolbar;
    if (!tb || tb.hidden || settings.scrollHintDismissed || tb.scrollWidth <= tb.clientWidth + 2) {
      if (overlay?.scrollHint && tb && tb.scrollWidth <= tb.clientWidth + 2) hideScrollHint();
      return;
    }
    if (!overlay.scrollHint) {
      const dismiss = () => {
        settings.scrollHintDismissed = true;
        browser.storage.local.set({ scrollHintDismissed: true });
        hideScrollHint();
      };
      overlay.scrollHint = h(
        "div",
        { class: "ylp-scroll-hint", role: "status" },
        h("span", {}, "Scroll sideways for more buttons ›"),
        h("button", { onclick: dismiss }, "Got it")
      );
      document.body.appendChild(overlay.scrollHint);
      // Nudge: slide the bar a little and back so it visibly moves.
      tb.scrollBy({ left: 56, behavior: "smooth" });
      setTimeout(() => tb.scrollBy({ left: -56, behavior: "smooth" }), 700);
    }
    // Keep it pinned under the bar (page coordinates).
    const r = tb.getBoundingClientRect();
    Object.assign(overlay.scrollHint.style, {
      top: `${r.bottom + window.scrollY + 8}px`,
      left: `${Math.max(8, r.left + window.scrollX)}px`,
    });
  }

  function hideScrollHint() {
    overlay?.scrollHint?.remove();
    if (overlay) overlay.scrollHint = null;
  }

  // YouTube-style pill button: icon + label, or a round icon-only button
  // (iconOnly: true) whose label becomes its tooltip.
  function pill(iconName, label, { iconOnly = false, ...props } = {}) {
    if (iconOnly) return h("button", { class: "ylp-pill ylp-icon-btn", title: label, "aria-label": label, ...props }, YLP.icon(iconName));
    return h("button", { class: "ylp-pill", ...props }, iconName ? YLP.icon(iconName) : null, h("span", { class: "ylp-pill-label" }, label));
  }
  const setPillLabel = (btn, text) => {
    const label = btn.querySelector(".ylp-pill-label");
    if (label) label.textContent = text;
    else btn.title = text;
  };

  // A pill that shows the current choice and opens a native menu (an invisible
  // <select> laid over it). options: [{value, label, short?}]
  function selectPill(iconName, title, options, current, onchange) {
    const text = h("span", { class: "ylp-pill-label" });
    const select = h(
      "select",
      { title },
      options.map((o) => h("option", { value: o.value, selected: String(o.value) === String(current) }, o.label))
    );
    const sync = () => {
      const o = options.find((x) => String(x.value) === select.value);
      text.textContent = o ? o.short || o.label : "";
    };
    select.addEventListener("change", () => (sync(), onchange(select.value)));
    sync();
    const wrap = h("label", { class: "ylp-pill ylp-select", title }, YLP.icon(iconName), text, YLP.icon("chevron"), select);
    return { wrap, select, sync };
  }

  function showVideo() {
    overlay.status.hidden = true;
    overlay.video.hidden = false;
    overlay.controls.setAvailable(true);
  }

  // An advancing audio clock doesn't guarantee WebKit has presented video.
  // If startup stalls on one frame, nudge within buffered media only once.
  function watchFirstFrames(player) {
    const video = player.video;
    if (!video.requestVideoFrameCallback) return;
    let firstFrame, clockStart, frameId;
    function stop() {
      if (frameId != null) video.cancelVideoFrameCallback(frameId);
      video.removeEventListener("loadeddata", start);
      video.removeEventListener("timeupdate", check);
    }
    function start() {
      frameId = video.requestVideoFrameCallback(frame);
      video.addEventListener("timeupdate", check);
    }
    function frame(_, metadata) {
      if (firstFrame != null && metadata.mediaTime !== firstFrame) return stop();
      firstFrame = metadata.mediaTime;
      frameId = video.requestVideoFrameCallback(frame);
    }
    function check() {
      if (video.paused || video.seeking || document.hidden) { clockStart = undefined; return; }
      const now = video.currentTime;
      if (clockStart == null || now < clockStart) clockStart = now;
      if (now - clockStart < 1) return;
      for (let i = 0; i < video.buffered.length; i++) {
        if (video.buffered.start(i) <= now && now + 0.05 < video.buffered.end(i)) {
          stop();
          video.currentTime = now + 0.05;
          return;
        }
      }
    }
    if (video.readyState >= 2) start();
    else video.addEventListener("loadeddata", start, { once: true });
    const cancel = player.cancelPlayback;
    player.cancelPlayback = () => { stop(); cancel?.(); };
  }

  // Request playback immediately; restore the position when metadata arrives.
  function resumeAt(at, paused) {
    const video = overlay.video;
    const token = playToken;
    const active = () => token === playToken && overlay?.video === video;
    let playPending = false;
    const go = () => {
      if (!active()) return;
      if (at) video.currentTime = Math.min(at, Number.isFinite(video.duration) ? Math.max(0, video.duration - 0.1) : at);
      if (!paused && video.paused && !playPending) play();
    };
    if (video.readyState < 1) {
      video.addEventListener("loadedmetadata", go, { once: true });
      const cancel = overlay.cancelPlayback;
      overlay.cancelPlayback = () => {
        video.removeEventListener("loadedmetadata", go);
        cancel?.();
      };
    }
    // Request playback now: waiting for metadata can leave a browser that
    // defers preloading waiting forever for a playback request.
    const play = () => {
      playPending = true;
      video.play().catch((e) => {
        if (!active()) return;
        // Safari refuses autoplay with sound unless youtube.com allows it.
        // Start muted instead and offer to unmute.
        if (e.name !== "NotAllowedError") return;
        const prompt = () => showToast("Autoplay was blocked. Press Play to start.", "Play", () => video.play().catch(() => {}), 15000);
        if (video.muted) return prompt();
        video.muted = true;
        video.play().then(
          () => { if (active()) showToast("Muted: the browser blocked autoplay with sound", "Unmute", () => (video.muted = false), 15000); },
          () => { if (active()) { video.muted = false; prompt(); } }
        );
      }).finally(() => { playPending = false; });
    };
    if (video.readyState >= 1) go();
    else if (!paused) play();
  }

  function mediaResponseStatus(video, error) {
    if (error?.status) return error.status;
    const source = video.currentSrc || video.src;
    if (!source || !source.startsWith("https://")) return 0;
    const entry = performance.getEntriesByName(source).filter(e => e.initiatorType === "video").at(-1);
    return entry?.responseStatus || 0;
  }

  function explainMediaFailure(video, error) {
    const status = mediaResponseStatus(video, error);
    if (status >= 400) return "The video server returned HTTP " + status + ".";
    const descriptions = {
      1: "Playback was interrupted.",
      2: "The network connection to the video failed.",
      3: "The browser couldn’t decode the video.",
      4: "The browser couldn’t open this media source.",
    };
    return descriptions[error?.code] ? descriptions[error.code] + " (media error " + error.code + ")" : error?.message || "The stream did not start.";
  }

  async function handleStreamFailure(error, urls, resume) {
    const player = overlay;
    const detail = explainMediaFailure(player.video, error);
    const status = mediaResponseStatus(player.video, error);
    // Safari can conceal the HTTP status behind a generic media error.
    if (!player.refreshedStream && ([401, 403, 410].includes(status) ||
        (!status && [2, 4].includes(error?.code)))) {
      player.refreshedStream = true;
      const token = ++playToken;
      player.cancelPlayback?.();
      dash?.destroy();
      dash = null;
      player.hls?.destroy();
      player.hls = null;
      setStatus(h("div", {}, "Refreshing the stream from YouTube…"));
      try {
        const fresh = await YLP.refreshWebPlayback(currentId, urls, player.lookupAbort.signal);
        if (token !== playToken || player !== overlay) return;
        if (fresh) {
          player.triedHls = false;
          player.resumeState = resume;
          player.infoPromise = Promise.resolve(fresh);
          return playInBrowser(currentId);
        }
      } catch {
        if (token !== playToken || player !== overlay) return;
      }
    } else if (!player.refreshedStream && tryNextClient(resume)) return;
    showError("Playback failed.", detail, btnRetry(), btnHelper());
  }

  // Some native HLS/MSE failures never emit an error. Bound startup and
  // release every listener when a quality change or navigation replaces it.
  function watchPlayback(video, token, fail) {
    let timer;
    let position = video.currentTime;
    const stop = () => {
      clearTimeout(timer);
      video.removeEventListener("error", failed);
    };
    const failed = (event) => {
      stop();
      if (token === playToken && overlay?.video === video) fail(event?.detail?.status ? event.detail : video.error || new Error("The stream did not start."));
    };
    const check = () => {
      if (token !== playToken || overlay?.video !== video) return stop();
      // Background tabs can legitimately defer media loading. A loaded,
      // paused video may have been paused by the user or autoplay policy.
      const advanced = Math.abs(video.currentTime - position) > 0.1;
      position = video.currentTime;
      if (document.hidden || video.ended || advanced || (video.paused && video.readyState >= 2)) {
        timer = setTimeout(check, 25000);
        return;
      }
      failed();
    };
    video.addEventListener("error", failed);
    timer = setTimeout(check, 25000);
    overlay.cancelPlayback = stop;
  }

  // ---- in-browser source ------------------------------------------------

  let info = null; // YLP.getPlayer() result for the current video
  let playToken = 0; // invalidates stale async work when the source changes

  function tryNextClient(resume = null) {
    if (!overlay || !info?.client) return false;
    const failed = overlay.failedClients ||= [];
    if (failed.includes(info.client)) return false;
    failed.push(info.client);
    overlay.cancelPlayback?.();
    dash?.destroy();
    dash = null;
    overlay.hls?.destroy();
    overlay.hls = null;
    // Invalidate pending media errors before the next request starts.
    playToken++;
    overlay.triedHls = false;
    overlay.resumeState = resume;
    overlay.infoPromise = YLP.getPlayer(currentId, { skipClients: failed });
    playInBrowser(currentId);
    return true;
  }

  async function playInBrowser(id) {
    const token = playToken;
    setStatus(h("div", {}, "Opening the watch page’s stream…"));
    try {
      const result = await (overlay.infoPromise || YLP.getPlayer(id));
      if (token !== playToken || id !== currentId || !overlay) return;
      info = result;
      refreshAccountLink();
      mark("apiDone");
    } catch (e) {
      if (token === playToken && id === currentId && overlay) showError("Couldn’t start browser playback.", String(e.message || e), btnRetry());
      return;
    }
    if (info.isUpcoming) return showError("This broadcast hasn’t started yet.", info.reason, btnRetry());
    if (!info.ok && info.loginRequired) {
      if (YLP.getLoginState(overlay.initialLoginState) === true) {
        return showError("You’re signed in to YouTube.",
          "YouTube declined direct playback in this player.", btnRetry(), accountLink("Switch account"));
      }
      return showError("Sign in to YouTube to retry playback.",
        info.reason, accountLink("Sign in to YouTube"), btnRetry());
    }
    if (!info.ok) return showError(
      "YouTube won't stream this video here.",
      info.reason,
      btnRetry(),
      btnHelper()
    );
    if (!YLP.hasPlaybackSource(info)) {
      if (!overlay.retriedFormats) {
        overlay.retriedFormats = true;
        setStatus(h("div", {}, "Checking for playable streams again…"));
        await new Promise((resolve) => setTimeout(resolve, 1000));
        if (token !== playToken || id !== currentId || !overlay) return;
        overlay.infoPromise = YLP.getPlayer(id, { skipClients: overlay.failedClients });
        return playInBrowser(id);
      }
      return showError("No playable formats for this video.", "YouTube returned no stream this player can use.", btnRetry(), btnHelper());
    }
    try { await YLP.loadHlsPlaylist(info); }
    catch (e) { console.warn("[YT Local Player] Could not read HLS quality choices:", e.message); }
    if (token !== playToken || id !== currentId || !overlay) return;
    buildToolbar();
    overlay.controls.setStoryboard(info.storyboard);
    const resume = overlay.resumeState;
    delete overlay.resumeState;
    const target = overlay;
    const starting = applyQuality(selectedQuality(), true, false, resume);
    const playbackToken = playToken;
    await starting;
    if (overlay !== target || playToken !== playbackToken) return;
    applyCaptions(preferredCaption());
  }

  // Heights offered in the quality menu ("auto" = Safari's adaptive HLS).
  function qualityChoices() {
    const heights = [...new Set([
      ...(info.progressiveFormats || []).map((f) => f.height),
      ...(YLP.playableAudioFormat(info, overlay?.audioTrackId) ? YLP.playableVideoFormats(info).map((f) => f.height) : []),
      ...(YLP.hlsVideoVariants?.(info, overlay?.audioTrackId) || []).map((v) => v.height),
    ])].sort((a, b) => b - a);
    return info.hls ? ["auto", ...heights] : heights;
  }

  // The stored preference mapped onto what this video actually offers.
  function selectedQuality() {
    const choices = qualityChoices();
    const q = settings.quality;
    if (q === "auto" && choices.includes(info.wasmQuality)) return info.wasmQuality;
    if (q === "auto" && choices[0] === "auto") return "auto";
    const heights = choices.filter((c) => c !== "auto");
    const want = q === "auto" ? 1080 : +q;
    return heights.find((h) => h <= want) ?? heights[heights.length - 1] ?? (info.hls ? "auto" : undefined);
  }

  async function applyQuality(q, initial = false, forceDash = false, resume = null) {
    const token = ++playToken;
    const video = overlay.video;
    const at = resume?.at ?? (initial ? startTimeFromUrl() : video.currentTime);
    const paused = resume?.paused ?? (initial ? false : video.paused);
    const audioTrack = YLP.selectedAudioTrack(info, overlay.audioTrackId);
    const selectHlsAudio = (info.audioTracks?.length || 0) > 1 || YLP.hlsHasMultipleAudio(info);
    overlay.cancelPlayback?.();
    dash?.destroy();
    dash = null;
    overlay.hls?.destroy();
    overlay.hls = null;
    // Show the media element before attaching MSE: hidden media can defer
    // loading, and users need access to Play even while startup is pending.
    showVideo();
    const hlsVariant = YLP.hlsVideoVariants(info, overlay.audioTrackId).find((v) => v.height === q);
    if (!forceDash && (q === "auto" || hlsVariant)) {
      watchPlayback(video, token, (e) => {
        // HLS failed: fall back to the best fixed quality.
        if (token !== playToken || !overlay) return;
        overlay.triedHls = true;
        const fixedFormats = [
          ...(YLP.playableAudioFormat(info, overlay.audioTrackId) ? YLP.playableVideoFormats(info) : []),
          ...(info.progressiveFormats || []),
        ];
        const fixed = fixedFormats.find((f) => f.height === q) || fixedFormats[0];
        if (fixed) applyQuality(fixed.height, initial, true, { at: video.currentTime || at, paused });
        else handleStreamFailure(e, [info.hls, hlsVariant?.uri], { at: video.currentTime || at, paused });
      });
      // A variant with AUDIO="..." can be video-only: its audio URI lives
      // in the master. Keep that master in hls.js when fixing its resolution.
      if (video.canPlayType("application/vnd.apple.mpegurl") && !selectHlsAudio && !hlsVariant?.audioGroup) {
        video.src = hlsVariant?.uri || info.hls; // fixed native HLS or adaptive master
        video.load();
      } else if (globalThis.Hls?.isSupported()) {
        // hls.js handles Chrome/Firefox and language-filtered Safari streams.
        // Workers stay off because the page's CSP can block blob workers.
        const hls = new Hls({
          enableWorker: false,
          capLevelToPlayerSize: true,
          ...(selectHlsAudio ? { pLoader: YLP.audioPlaylistLoader(Hls, audioTrack) } : {}),
        });
        overlay.hls = hls;
        if (q !== "auto") hls.on(Hls.Events.MANIFEST_PARSED, () => {
          if (token !== playToken || !overlay) return;
          const index = hls.levels.findIndex((level) => level.height === q);
          if (index >= 0) hls.currentLevel = index;
        });
        hls.on(Hls.Events.ERROR, (_e, data) => {
          // A rejected signed stream will not recover by retrying its segments.
          // hls.js initially reports HTTP 403 as nonfatal and may retry for a minute.
          if ((data.fatal || data.response?.code === 403) && token === playToken && overlay) {
            video.dispatchEvent(new CustomEvent("error", { detail: { status: data.response?.code } }));
          }
        });
        hls.loadSource(info.hls);
        hls.attachMedia(video);
      } else {
        video.dispatchEvent(new Event("error")); // falls back to a fixed quality
      }
      if (token === playToken && overlay) resumeAt(at, paused);
    } else {
      const vf = YLP.playableVideoFormats(info).find((f) => f.height === q);
      const af = YLP.playableAudioFormat(info, overlay.audioTrackId);
      const fail = async (e) => {
        if (token !== playToken || !overlay) return;
        if (info.hls && !overlay.triedHls) {
          console.warn("[YT Local Player] fixed quality failed, falling back to Auto:", e);
          overlay.triedHls = true;
          return applyQuality("auto", initial, false, { at: video.currentTime || at, paused });
        }
        const urls = e?.streamUrl ? [e.streamUrl] : vf && af ? [vf.url, af.url] : [file?.url];
        if (overlay.triedHls) urls.push(info.hls);
        return handleStreamFailure(e, urls, { at: video.currentTime || at, paused });
      };
      watchPlayback(video, token, fail);
      const file = info.progressiveFormats?.find((f) => f.height === q);
      if (file && !(vf && af)) {
        video.src = file.url;
        video.load();
        resumeAt(at, paused);
      } else {
        try {
          dash = new YLP.DashPlayer(video, vf, af, info.durationSec, fail);
          const starting = dash.start();
          resumeAt(at, paused);
          await starting;
        } catch (e) {
          return fail(e);
        }
      }
    }
    if (token !== playToken || !overlay) return;
    showVideo();
    restoreCaptionMode();
    renderSaveButton();
  }

  // ---- toolbar: quality, captions, save ------------------------------------

  function buildToolbar() {
    const local = overlay.helperMode;
    const tracks = info.audioTracks || [];
    if (!tracks.some((t) => t.id === overlay.audioTrackId)) overlay.audioTrackId = null;
    const defaultAudio = YLP.selectedAudioTrack(info);
    const audio = selectPill(
      "volHigh",
      "Audio language",
      [
        { value: "default", label: defaultAudio ? `Default (${defaultAudio.name})` : "Default", short: defaultAudio ? `${defaultAudio.lang} · Default` : "Default" },
        ...tracks.map((t) => ({ value: t.id, label: t.name, short: t.lang })),
      ],
      overlay.audioTrackId || "default",
      (id) => {
        overlay.audioTrackId = id === "default" ? null : id;
        buildToolbar();
        if (local) playViaHelper(currentId);
        else applyQuality(selectedQuality());
      }
    );
    audio.select.disabled = !tracks.length;
    const quality = selectPill(
      "tune",
      "Quality",
      (local ? ["auto", 1080, 720, 480, 360, 240, 144] : qualityChoices()).map((c) => ({
        value: c, label: c === "auto" ? "Auto" : local ? `Up to ${c}p` : `${c}p`,
      })),
      local ? settings.quality : selectedQuality(),
      (v) => {
        settings.quality = v === "auto" ? "auto" : +v;
        browser.storage.local.set({ quality: settings.quality });
        if (local) playViaHelper(currentId);
        else applyQuality(settings.quality);
      }
    );

    const pref = preferredCaption();
    const cc = selectPill(
      "cc",
      "Captions (c)",
      [
        { value: "off", label: "Off", short: "CC" },
        ...info.captions.map((t, i) => ({ value: i, label: t.name, short: t.lang.split("-")[0].toUpperCase() })),
      ],
      pref ? info.captions.indexOf(pref) : "off",
      (v) => {
        const t = info.captions[+v] || null;
        settings.captions = t ? t.lang : "off";
        browser.storage.local.set({ captions: settings.captions });
        applyCaptions(t);
      }
    );
    cc.select.disabled = !info.captions.length;
    overlay.ccSelect = cc.select;
    overlay.ccSync = cc.sync;

    const mini = pill("mini", "Mini player (i)", { iconOnly: true, onclick: () => enterMini() });
    finishToolbar([quality.wrap, audio.wrap, cc.wrap, mini]);
  }

  function finishToolbar(playbackButtons) {
    overlay.saveLabel = h("span", { class: "ylp-save-progress" });
    overlay.saveBtn = pill("download", "Save", { onclick: save });
    const addSegment = pill("add", "Submit a SponsorBlock segment", { iconOnly: true, onclick: openSubmitPanel, hidden: !settings.sponsorBlock });
    overlay.sbSlot = h("span", { class: "ylp-sb" });
    overlay.toolbar.replaceChildren(overlay.sbSlot, overlay.saveBtn, ...playbackButtons, addSegment, overlay.saveLabel);
    loadDislikes();
    renderSponsorUi();
    overlay.toolbar.hidden = false;
    placeToolbar();
    renderSaveButton();
  }

  // ---- Return YouTube Dislike ---------------------------------------------

  function clearDislikes() {
    document.querySelectorAll(".ylp-native-dislikes").forEach((el) => el.remove());
  }

  function renderDislikes() {
    if (!settings.returnDislike || !overlay || videoIdFromUrl() !== currentId) { clearDislikes(); return; }
    const button = document.querySelector(
      "ytd-watch-metadata dislike-button-view-model button, " +
      "ytd-watch-metadata #segmented-dislike-button button, " +
      "ytm-slim-video-action-bar-renderer segmented-dislike-button-view-model button"
    );
    if (!button) return;
    let countEl = button.querySelector(".ylp-native-dislikes");
    // Another extension (or YouTube itself) may already supply the count.
    // Leave that count alone instead of displaying two numbers.
    const nativeText = (button.textContent || "").replace(countEl?.textContent || "", "");
    if (/\d/.test(nativeText)) { countEl?.remove(); return; }
    const count = overlay.dislikeVotes?.dislikes;
    const available = Number.isSafeInteger(count) && count >= 0;
    const label = available
      ? `≈ ${new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 }).format(count)}`
      : overlay.dislikeLoading ? "…" : "—";
    const title = available
      ? `Estimated dislikes: ${new Intl.NumberFormat().format(count)}. Data from Return YouTube Dislike.`
      : `Return YouTube Dislike: ${overlay.dislikeLoading ? "loading estimated count" : "count unavailable"}.`;
    if (!countEl) {
      countEl = h("span", { class: "ylp-native-dislikes" });
      button.append(countEl);
    }
    if (countEl.textContent !== label) countEl.textContent = label;
    countEl.title = title;
    countEl.setAttribute("aria-label", title);
  }

  async function loadDislikes() {
    if (!settings.returnDislike || !overlay || !currentId) { renderDislikes(); return; }
    const target = overlay;
    if (target.dislikeLoaded || target.dislikeLoading) { renderDislikes(); return; }
    target.dislikeLoading = true;
    renderDislikes();
    let votes;
    let timeout;
    try {
      // A background context can disappear during an extension update without
      // settling sendMessage. Bound that wait as well as the background fetch.
      votes = await Promise.race([
        browser.runtime.sendMessage({ type: "returnDislike", videoId: currentId }),
        new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error("Dislike lookup timed out")), 12000); }),
      ]);
    }
    catch { votes = null; }
    finally { clearTimeout(timeout); }
    // An old video's response must never update the next video or a replacement overlay.
    if (overlay !== target) return;
    target.dislikeVotes = votes;
    target.dislikeLoading = false;
    target.dislikeLoaded = true;
    renderDislikes();
  }

  // ---- captions ----------------------------------------------------------

  function preferredCaption() {
    const pref = settings.captions;
    if (!pref || pref === "off") return null;
    const base = pref.split("-")[0];
    const c = info.captions;
    return (
      c.find((t) => t.lang === pref && !t.auto) ||
      c.find((t) => t.lang.split("-")[0] === base && !t.auto) ||
      c.find((t) => t.lang.split("-")[0] === base) ||
      null
    );
  }

  async function applyCaptions(track) {
    const player = overlay;
    const offset = player.helperOffset || 0;
    const video = overlay.video;
    overlay.caption = track;
    overlay.controls.setCaptionsOn(!!track);
    if (overlay.ccSelect) {
      overlay.ccSelect.value = track ? String(info.captions.indexOf(track)) : "off";
      overlay.ccSync?.();
    }
    for (const t of video.textTracks) t.mode = "disabled";
    if (!track) return;
    overlay.trackEls ??= new Map();
    let el = overlay.trackEls.get(track.url);
    if (!el) {
      try {
        // YouTube's VTT pins cues to the left ("align:start position:0%");
        // drop cue settings so Safari centres them like YouTube does.
        const vtt = (await captionText(track)).replace(/^(\d[\d:.]* --> [\d:.]+).*$/gm, "$1");
        if (player !== overlay || offset !== (player.helperOffset || 0)) return;
        const url = URL.createObjectURL(new Blob([vtt], { type: "text/vtt" }));
        el = h("track", { kind: "subtitles", label: track.name, srclang: track.lang, src: url });
        // Lift cues a few lines so they sit above our control bar.
        // Auto-generated cues overlap the next one by a few seconds, which
        // stacks them; end each cue where the next begins.
        el.addEventListener("load", () => {
          const cues = [...(el.track.cues || [])];
          cues.forEach((cue, i) => {
            const next = cues[i + 1];
            const end = next && next.startTime > cue.startTime ? Math.min(cue.endTime, next.startTime) : cue.endTime;
            if (end <= offset) return el.track.removeCue(cue);
            cue.line = -3;
            cue.startTime = Math.max(0, cue.startTime - offset);
            cue.endTime = end - offset;
          });
        });
        overlay.trackEls.set(track.url, el);
        video.appendChild(el);
      } catch (e) {
        console.warn("[YT Local Player] captions failed", e);
        return;
      }
    }
    if (overlay?.caption === track) el.track.mode = "showing";
  }

  // Web caption URLs return an empty file without a PO token. The iOS
  // client's caption URLs don't need one, so fall back to the same track there.
  async function captionText(track) {
    const get = async (url) => {
      const res = await fetch(url, { credentials: "same-origin" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.text();
    };
    const vtt = await get(track.url);
    if (vtt.includes("-->")) return vtt;
    info.appCaptions ||= YLP.getAppCaptions(currentId).catch(() => []);
    const alt = (await info.appCaptions).find((t) => t.lang === track.lang && t.auto === track.auto);
    if (!alt) throw new Error(`No caption cues for ${track.name}`);
    return get(alt.url);
  }

  // Changing the video source can reset text track modes; re-apply ours.
  function restoreCaptionMode() {
    const el = overlay.caption && overlay.trackEls?.get(overlay.caption.url);
    if (el) el.track.mode = "showing";
  }

  function toggleCaptions() {
    if (!info?.captions.length) return;
    const next = overlay.caption ? null : preferredCaption() || info.captions.find((t) => !t.auto) || info.captions[0];
    settings.captions = next ? next.lang : "off";
    browser.storage.local.set({ captions: settings.captions });
    applyCaptions(next);
  }

  // ---- Save (download + mux to mp4) ---------------------------------------

  // Save follows the quality menu; "auto" saves the best H.264 stream.
  function saveFormats(playerInfo = info, trackId = overlay?.audioTrackId) {
    const q = info?.videoFormats ? selectedQuality() : settings.quality;
    const videos = (playerInfo?.videoFormats || []).filter((f) => +f.contentLength > 0);
    const video = (q !== "auto" && videos.find((f) => f.height <= q)) || videos[0];
    return { video, audio: playerInfo?.audioFormats?.length && YLP.audioFormatsForTrack(playerInfo, trackId).find((f) => +f.contentLength > 0) };
  }

  function renderSaveButton() {
    const btn = overlay?.saveBtn;
    if (!btn) return;
    btn.hidden = !settings.saveEnabled && !saveAbort;
    if (btn.hidden) return;
    if (overlay.helperMode) {
      btn.disabled = !overlay.helperSaveUrl;
      btn.title = btn.disabled ? "Save becomes available when the download finishes" : "Save this MP4";
      return;
    }
    btn.disabled = false;
    if (saveAbort) {
      setPillLabel(btn, "Cancel");
      btn.title = "Cancel download";
      btn.classList.add("ylp-busy");
      return;
    }
    const { video, audio } = saveFormats();
    setPillLabel(btn, "Save");
    btn.classList.remove("ylp-busy");
    if (!video || !audio) {
      btn.title = "Save as mp4 — look up downloadable streams";
      return;
    }
    const mb = (+video.contentLength + +audio.contentLength) / 1e6;
    btn.title = `Save ${video.height}p as mp4 (${mb.toFixed(0)} MB)`;
  }

  async function save() {
    if (overlay?.helperMode) {
      if (overlay.helperSaveUrl) h("a", { href: overlay.helperSaveUrl, download: "video.mp4" }).click();
      return;
    }
    if (saveAbort) {
      saveAbort.abort();
      return;
    }
    const target = overlay;
    const id = currentId;
    const sourceInfo = info;
    const track = YLP.selectedAudioTrack(info, target.audioTrackId);
    const { saveLabel: label } = target;
    const controller = new AbortController();
    saveAbort = controller;
    const signal = controller.signal;
    renderSaveButton();
    let total = 0;
    let got = 0;
    const progress = (n) => {
      got += n;
      label.textContent = `${Math.round((got / total) * 100)}%`;
    };
    try {
      let { video, audio } = saveFormats();
      if (!video || !audio) {
        label.textContent = "Finding download streams…";
        const downloadInfo = target.downloadInfo || await YLP.getPlayer(id, { requireMp4: true });
        if (signal.aborted || overlay !== target) throw new DOMException("Cancelled", "AbortError");
        const downloadTrack = track && (downloadInfo.audioTracks || []).find((t) => t.id === track.id || t.lang === track.lang);
        if (target.audioTrackId && !downloadTrack) throw new Error("No downloadable streams for the selected audio language.");
        ({ video, audio } = saveFormats(downloadInfo, downloadTrack?.id));
        if (!downloadInfo.ok || downloadInfo.isLive || downloadInfo.isUpcoming || !video || !audio) {
          throw new Error("YouTube provided streaming-only formats; no downloadable MP4 is available for this video.");
        }
        target.downloadInfo = downloadInfo;
      }
      total = +video.contentLength + +audio.contentLength;
      label.textContent = "0%";
      const [v, a] = await Promise.all([
        YLP.downloadFormat(video, progress, signal),
        YLP.downloadFormat(audio, progress, signal),
      ]);
      label.textContent = "Muxing…";
      const blob = new Blob(YLP.mux(v, a), { type: "video/mp4" });
      const url = URL.createObjectURL(blob);
      if (signal.aborted || overlay !== target) throw new DOMException("Cancelled", "AbortError");
      const name = `${sourceInfo.title.replace(/[\\/:*?"<>|]+/g, "_").slice(0, 150)}.mp4`;
      h("a", { href: url, download: name }).click();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      label.textContent = "Saved ✓";
    } catch (e) {
      label.textContent = e.name === "AbortError" ? "Cancelled" : `Save failed: ${e.message || e}`;
    } finally {
      if (saveAbort === controller) saveAbort = null;
      if (overlay === target) renderSaveButton();
    }
  }

  // ---- local yt-dlp helper source ----------------------------------------

  function releaseHelper(player) {
    if (!player) return;
    const session = player.helperSession;
    player.helperSession = null;
    if (session && player.prepareSent) {
      player.prepareSent = false;
      player.releasePending = Promise.resolve(player.releasePending)
        .then(() => helper(`/release?session=${session}`)).catch(() => {});
    }
    return player.releasePending;
  }

  function setHelperOffset(player, offset) {
    if (offset !== player.helperOffset && player.trackEls) {
      for (const el of player.trackEls.values()) {
        el.remove();
        URL.revokeObjectURL(el.src);
      }
      player.trackEls.clear();
    }
    player.helperOffset = offset;
  }

  function attachHelperMedia(player, url, offset, target, paused) {
    playToken++;
    player.cancelPlayback?.();
    player.cancelPlayback = null;
    player.hls?.destroy();
    player.hls = null;
    setHelperOffset(player, offset);
    player.helperPlaying = true;
    player.helperTarget = null;
    const video = player.video;
    showVideo();
    const nativeHls = video.canPlayType("application/vnd.apple.mpegurl");
    const safari = browser.runtime.getURL?.("")?.startsWith("safari-web-extension:");
    if ((!safari || !nativeHls) && globalThis.Hls?.isSupported()) {
      const hls = player.hls = new Hls();
      hls.on(Hls.Events.ERROR, (_, error) => {
        if (error.fatal && overlay === player && player.hls === hls) {
          showError("Local playback stopped.", `HLS playback failed (${error.details}).`, btnRetry());
        }
      });
      hls.loadSource(url);
      hls.attachMedia(video);
    } else if (nativeHls) video.src = url;
    else throw new Error("This browser cannot play HLS.");
    watchFirstFrames(player);
    resumeAt(Math.max(0, target - offset), paused);
    if (preferredCaption()) applyCaptions(preferredCaption());
  }

  async function playViaHelper(id, targetTime, options = {}) {
    const player = overlay;
    player.cancelCheck?.();
    const generation = player.checkGeneration = (player.checkGeneration || 0) + 1;
    const video = player.video;
    const at = targetTime ?? (player.helperTarget ?? (player.helperPlaying ? playerPosition() : startTimeFromUrl()));
    const paused = options.paused ?? (player.helperPlaying ? video.paused : player.helperPaused ?? false);
    const quality = options.quality ?? settings.quality;
    const offset = options.fromBeginning ? 0 : Math.max(0, Math.floor(at));
    const released = releaseHelper(player);
    clearTimeout(pollTimer);
    playToken++;
    player.cancelPlayback?.();
    player.cancelPlayback = null;
    player.hls?.destroy();
    player.hls = null;
    player.helperPlaying = false;
    player.helperTarget = at;
    player.pendingSeek = null;
    player.streamStart = offset;
    setHelperOffset(player, offset);
    player.helperPaused = paused;
    video.pause();
    video.removeAttribute("src");
    video.load();
    player.helperMode = true;
    player.helperSaveUrl = null;
    const session = crypto.randomUUID();
    player.helperSession = session;
    const active = () => player === overlay && player.helperSession === session && id === currentId;
    buildToolbar();
    player.controls.setStoryboard(info.storyboard);
    player.controls.refreshTimeline();
    let lastMessage;
    function waiting(message) {
      if (player.helperPlaying || message === lastMessage) return;
      lastMessage = message;
      setStatus(h("div", {}, message), button("Use YouTube player", useYouTubePlayer));
    }
    waiting(options.lowerQuality ? "Higher stream refused. Trying up to 480p…" : "Connecting to local helper…");
    const audio = info.audioTracks?.find((t) => t.id === player.audioTrackId);
    const args = new URLSearchParams({ session, v: id, height: quality, lang: audio?.lang || "", start: String(offset) });
    if (settings.playbackSource === "grayjay") args.set("source", "grayjay");
    const prepare = `/prepare?${args}`;
    const status = `/status?session=${session}`;
    let reconnectDelay = 500;

    async function update(path) {
      if (!active()) return;
      if (path === prepare) player.prepareSent = true;
      let state;
      try {
        state = await helper(path);
      } catch {
        // The extension background can still be starting when a watch page opens.
      }
      if (!active()) return;
      if (!state || state.state === "offline") {
        waiting("Waiting for local helper to connect…");
        // Repeating prepare with the same session also covers a lost reply.
        pollTimer = setTimeout(() => update(path), reconnectDelay);
        reconnectDelay = Math.min(reconnectDelay * 2, 5000);
        return;
      }
      reconnectDelay = 500;
      if (path === status && state.state === "none") {
        if (player.helperPlaying) return playViaHelper(id, playerPosition(), { ...options, paused: video.paused });
        return update(prepare);
      }
      try {
        if (state?.state === "error" && state.code === "stream_forbidden" &&
            (quality === "auto" || Number(quality) > 480)) {
          return playViaHelper(id, player.helperPlaying ? playerPosition() : at, {
            ...options, quality: 480, lowerQuality: true, paused: player.helperPlaying ? video.paused : paused,
          });
        }
        if (!["downloading", "ready"].includes(state?.state)) {
          const message = state?.error || "The local stream expired.";
          throw new Error(state?.diagnosticId ? `${message} (Log ID ${state.diagnosticId})` : message);
        }
        if (state.duration > 0 && state.duration !== player.helperDuration) {
          player.helperDuration = state.duration;
          player.controls.refreshTimeline();
        }
        if (!state.mediaUrl) waiting(state.duration > 0 ? "Waiting for first video segment…" : "Finding a playable format…");
        const local = at - offset;
        const positionReady = !options.fromBeginning || state.state === "ready" || state.preparedThrough > local + 2;
        if (state.mediaUrl && !positionReady) waiting("Preparing selected position…");
        if (state.mediaUrl && positionReady && !player.helperPlaying) {
          lastMessage = null;
          attachHelperMedia(player, state.mediaUrl, offset, at, paused);
          if (options.lowerQuality) showToast("Higher stream returned HTTP 403. Playing at up to 480p.");
        }
        if (state.saveUrl && !player.helperSaveUrl) {
          player.helperSaveUrl = state.saveUrl;
          renderSaveButton();
        }
        // Renew the lease while paused as well as while playing.
        pollTimer = setTimeout(() => update(status), state.state === "ready" ? 15000 : 600);
      } catch (error) {
        if (!active()) return;
        const position = player.helperPlaying ? playerPosition() : at;
        const wasPaused = player.helperPlaying ? video.paused : paused;
        const releasedSession = releaseHelper(player);
        player.helperPlaying = false;
        video.pause();
        const buttons = [button("Retry", () => playViaHelper(id, position, { paused: wasPaused }))];
        if (state?.code === "verification_required" || state?.code === "sign_in_required") {
          await releasedSession;
          if (overlay !== player || currentId !== id || player.helperSession || player.checkGeneration !== generation) return;
          if (videoIdFromUrl() !== id || player.mini) {
            return showError("YouTube requires verification.", String(error.message || error), ...buttons);
          }
          const ready = await backgroundVerification(player, id, options.checkedNative, state.diagnosticId);
          if (overlay !== player || currentId !== id || player.helperSession || player.checkGeneration !== generation) return;
          if (ready) return playViaHelper(id, position, { ...options, paused: wasPaused, checkedNative: true });
          return showPlayerActions("The background check could not finish.", String(error.message || error), buttons);
        }
        if (offset && state?.code === "stream_forbidden") {
          buttons.push(button("Load from beginning", () => playViaHelper(id, position, { fromBeginning: true, paused: wasPaused })));
        }
        showError("Local playback stopped.", String(error.message || error), ...buttons);
      }
    }
    await released;
    if (active()) await update(prepare);
  }

  // ---- lifecycle ------------------------------------------------------------

  async function setup(id) {
    currentId = id;
    const token = playToken;
    for (const k in timing) delete timing[k];
    mark("setup");
    const player = await waitFor(() => token !== playToken || id !== currentId || ytPlayer());
    if (token !== playToken || id !== currentId) return;
    mark("playerFound");
    overlay = buildOverlay();
    overlay.lookupAbort = new AbortController();
    const thumb = `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;
    overlay.root.style.setProperty("--ylp-thumbnail", `url("${thumb}")`);
    loadSponsorSegments(id);
    overlay.video.addEventListener("error", (event) => {
      if (event.target !== overlay?.video) return;
      // HLS errors are handled by playInBrowser's fallback to DASH.
      if (overlay?.helperPlaying && overlay.video.error) {
        showError("Local playback stopped.", overlay.video.error.message, btnRetry());
      }
    });
    player.appendChild(overlay.root);
    player.classList.add("ylp-active");
    info = YLP.getPageInfo(id);
    overlay.initialLoginState = info.signedIn;
    refreshAccountLink();
    buildToolbar();
    for (const select of overlay.toolbar.querySelectorAll("select")) select.disabled = true;
    suppressYouTube();
    suppressTimer = setInterval(() => {
      if (retireIfReplaced()) return;
      suppressYouTube();
      // YouTube sometimes rebuilds the player; put ourselves back if so.
      const p = ytPlayer();
      if (p && overlay && !overlay.mini && overlay.root.parentNode !== p) p.appendChild(overlay.root);
      placeToolbar();
      p?.classList.add("ylp-active");
    }, 300);
    if (token !== playToken || id !== currentId) return;
    if (info.isLive || info.isUpcoming) return showError("Live downloads are unavailable.", "", btnRetry());
    playViaHelper(id);
  }

  function waitFor(fn) {
    return new Promise((resolve) => {
      const tick = () => {
        const el = fn();
        el ? resolve(el) : setTimeout(tick, 200);
      };
      tick();
    });
  }

  // ---- SponsorBlock -------------------------------------------------------
  // skip: jump over (or offer a Skip button in "ask" mode)
  // mute: silence while inside
  // poi:  "highlight" — a Highlight button / prompt jumps there
  // full: whole-video label (e.g. the entire video is sponsored)

  const SB_LABELS = {
    sponsor: "sponsor",
    selfpromo: "self-promotion",
    interaction: "subscribe reminder",
    intro: "intro",
    outro: "endcards",
    preview: "preview",
    music_offtopic: "non-music section",
    filler: "filler",
  };
  const SB_FULL_LABELS = {
    sponsor: ["Sponsored video", "#00d400"],
    selfpromo: ["Self-promotion video", "#d4c200"],
    exclusive_access: ["Exclusive access", "#008a5c"],
  };

  async function loadSponsorSegments(id) {
    overlay.segments = [];
    overlay.highlight = null;
    overlay.fullLabel = null;
    renderSponsorUi();
    if (!settings.sponsorBlock) return;
    try {
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(id));
      const hash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
      const categories = [...new Set([...(settings.sbCategories || []), "poi_highlight", "exclusive_access"])];
      const res = await browser.runtime.sendMessage({
        type: "sponsorblock",
        prefix: hash.slice(0, 4),
        categories,
        actionTypes: ["skip", "mute", "poi", "full"],
      });
      if (id !== currentId || !overlay) return;
      const segs = (Array.isArray(res) ? res : []).find((v) => v.videoID === id)?.segments || [];
      const chosen = new Set(settings.sbCategories || []);
      overlay.segments = segs
        .filter((s) => (s.actionType === "skip" || s.actionType === "mute") && chosen.has(s.category))
        .filter((s) => s.segment[1] - s.segment[0] > 0.5)
        .map((s) => ({ start: s.segment[0], end: s.segment[1], category: s.category, action: s.actionType, uuid: s.UUID }));
      if (settings.sbExtras) {
        const poi = segs.find((s) => s.actionType === "poi");
        overlay.highlight = poi ? { time: poi.segment[0], uuid: poi.UUID } : null;
        const full = segs.find((s) => s.actionType === "full" && SB_FULL_LABELS[s.category]);
        overlay.fullLabel = full ? full.category : null;
      }
      renderSponsorUi();
      offerHighlight();
    } catch (e) {
      console.warn("[YT Local Player] SponsorBlock lookup failed", e);
    }
  }

  const credit = (seg) => {
    if (seg.counted) return;
    seg.counted = true;
    browser.runtime.sendMessage({ type: "sbViewed", uuid: seg.uuid });
  };

  function checkSponsorSkip() {
    const video = overlay?.video;
    if (!video || !overlay.segments?.length) return;
    const t = playerPosition();
    const inside = (s) => !s.ignored && t >= s.start && t < s.end - 0.3;

    // mute segments
    const mute = overlay.segments.find((s) => s.action === "mute" && inside(s));
    if (mute && !overlay.sbMuting) {
      overlay.sbMuting = true;
      video.muted = true;
      showToast(`Muted ${SB_LABELS[mute.category] || mute.category}`, "Unmute", () => {
        mute.ignored = true;
        overlay.sbMuting = false;
        video.muted = false;
      });
      credit(mute);
    } else if (!mute && overlay.sbMuting) {
      overlay.sbMuting = false;
      video.muted = false;
    }

    // skip segments
    const seg = overlay.segments.find((s) => s.action === "skip" && inside(s));
    if (!seg) {
      if (overlay.askingFor) hideToast();
      overlay.askingFor = null;
      return;
    }
    if (settings.sbMode === "ask") {
      if (overlay.askingFor === seg) return;
      overlay.askingFor = seg;
      showToast(`${SB_LABELS[seg.category] || seg.category}`, "Skip ↷", () => {
        seekPlayer(seg.end);
        credit(seg);
      }, (seg.end - t) * 1000);
      return;
    }
    seekPlayer(seg.end);
    showToast(
      `Skipped ${SB_LABELS[seg.category] || seg.category}`,
      "Undo",
      () => {
        seg.ignored = true;
        seekPlayer(seg.start);
      },
      6000,
      seg.uuid ? voteButtons(seg) : []
    );
    credit(seg);
  }

  function jumpToHighlight() {
    if (!overlay?.highlight) return;
    seekPlayer(overlay.highlight.time);
    overlay.video.play().catch(() => {});
    hideToast();
  }

  // Early in the video, offer the highlight once (like the official extension).
  function offerHighlight() {
    const hl = overlay?.highlight;
    if (!hl || overlay.offeredHighlight || playerPosition() > hl.time - 5) return;
    overlay.offeredHighlight = true;
    showToast("Highlight available", "Jump ★", jumpToHighlight, 8000);
  }

  // Toolbar: whole-video label + Highlight button.
  const SB_COLORS = {
    sponsor: "#00d400",
    selfpromo: "#ffff00",
    interaction: "#cc00ff",
    intro: "#00ffff",
    outro: "#0202ed",
    preview: "#008fd6",
    music_offtopic: "#ff9900",
    filler: "#7300ff",
    poi_highlight: "#ff1684",
  };

  function renderSponsorUi() {
    if (!overlay) return;
    // Seek-bar markers.
    const marks = (overlay.segments || []).map((s) => ({
      start: s.start,
      end: s.end,
      color: SB_COLORS[s.category] || "#fff",
      title: `${s.action === "mute" ? "Muted: " : ""}${SB_LABELS[s.category] || s.category}`,
    }));
    if (overlay.highlight) marks.push({ start: overlay.highlight.time, point: true, color: SB_COLORS.poi_highlight, title: "Highlight" });
    overlay.controls?.setMarkers(marks);

    const slot = overlay.sbSlot;
    if (!slot) return;
    const parts = [];
    const label = overlay.fullLabel && SB_FULL_LABELS[overlay.fullLabel];
    if (label) {
      parts.push(h("span", { class: "ylp-sb-label", title: "SponsorBlock whole-video label", style: `--sb-color: ${label[1]}` }, label[0]));
    }
    if (overlay.highlight) {
      parts.push(pill("star", "Jump to the highlight (SponsorBlock)", { iconOnly: true, onclick: jumpToHighlight }));
    }
    slot.replaceChildren(...parts);
  }

  // extras: [{label, title, fn}] — more buttons (e.g. SponsorBlock votes).
  // ---- SponsorBlock: submit & vote ----------------------------------------

  // SponsorBlock identifies submitters by a private random ID (kept locally).
  async function sbUserId() {
    let { sbUserID } = await browser.storage.local.get("sbUserID");
    if (!sbUserID) {
      sbUserID = (crypto.randomUUID() + crypto.randomUUID()).replace(/-/g, "");
      await browser.storage.local.set({ sbUserID });
    }
    return sbUserID;
  }

  async function vote(seg, up) {
    const res = await browser.runtime.sendMessage({ type: "sbVote", uuid: seg.uuid, userID: await sbUserId(), voteType: up ? 1 : 0 });
    const ok = res?.status === 200;
    showToast(ok ? `Thanks — ${up ? "upvoted" : "downvoted"}` : `Vote failed (${res?.status || "network error"})`, null, null, 2500);
    if (ok && !up) seg.ignored = true;
  }

  const voteButtons = (seg) => [
    { label: "👍", title: "This segment was right", fn: () => vote(seg, true) },
    { label: "👎", title: "This segment was wrong", fn: () => vote(seg, false) },
  ];

  const SUBMIT_CATEGORIES = {
    sponsor: "Sponsor",
    selfpromo: "Self-promotion",
    interaction: "Interaction reminder",
    intro: "Intro animation",
    outro: "Endcards/credits",
    preview: "Preview/recap",
    filler: "Filler tangent",
    music_offtopic: "Non-music section",
    poi_highlight: "Highlight (one point)",
  };

  const clock = (t) => `${Math.floor(t / 60)}:${(t % 60).toFixed(1).padStart(4, "0")}`;
  const parseClock = (str) => {
    const parts = String(str).trim().split(":").map(Number);
    return !str.trim() || parts.some(isNaN) ? NaN : parts.reduce((a, p) => a * 60 + p, 0);
  };

  function openSubmitPanel() {
    if (!overlay) return;
    if (overlay.submitPanel) return overlay.submitPanel.querySelector("input")?.focus();
    const video = overlay.video;
    const startIn = h("input", { value: clock(playerPosition()), size: 8, title: "m:ss.s" });
    const endIn = h("input", { placeholder: "m:ss.s", size: 8 });
    const now = (input) => button("now", () => (input.value = clock(playerPosition())));
    const category = h("select", {}, Object.entries(SUBMIT_CATEGORIES).map(([k, v]) => h("option", { value: k }, v)));
    const action = h("select", {}, h("option", { value: "skip" }, "Skip"), h("option", { value: "mute" }, "Mute"));
    const msg = h("span", { class: "ylp-submit-msg" });
    category.addEventListener("change", () => {
      const poi = category.value === "poi_highlight";
      endIn.disabled = action.disabled = poi;
    });
    const read = () => {
      const poi = category.value === "poi_highlight";
      const start = parseClock(startIn.value);
      return { poi, start, end: poi ? start : parseClock(endIn.value) };
    };
    const preview = button("▶ Preview", () => {
      const { start } = read();
      if (isNaN(start)) return;
      seekPlayer(Math.max(0, start - 2));
      video.play().catch(() => {});
    });
    const submit = button("Submit", async () => {
      const { poi, start, end } = read();
      const dur = playerDuration();
      if (isNaN(start) || isNaN(end) || start < 0 || end > dur + 1 || (!poi && end - start < 0.5)) {
        msg.textContent = "Check the start and end times.";
        return;
      }
      submit.disabled = true;
      msg.textContent = "Submitting…";
      const seg = { segment: [start, end], category: category.value, actionType: poi ? "poi" : action.value };
      const res = await browser.runtime.sendMessage({
        type: "sbSubmit",
        videoID: currentId,
        userID: await sbUserId(),
        videoDuration: dur,
        segments: [seg],
      });
      submit.disabled = false;
      if (res?.status !== 200) {
        const reasons = {
          400: "Rejected: the segment looks invalid.",
          403: "Rejected by SponsorBlock's moderation.",
          409: "That segment was already submitted.",
          429: "Too many submissions — try again later.",
        };
        msg.textContent = reasons[res?.status] || `Failed (${res?.status || "network error"}) ${String(res?.message || "").slice(0, 80)}`;
        return;
      }
      let uuid;
      try {
        uuid = JSON.parse(res.message)[0]?.UUID;
      } catch {}
      if (!overlay) return;
      if (poi) overlay.highlight = { time: start, uuid };
      // Show your segment on the seek bar, but don't auto-skip it right away.
      else overlay.segments.push({ start, end, category: category.value, action: seg.actionType, uuid, ignored: true });
      renderSponsorUi();
      closeSubmitPanel();
      showToast("Segment submitted — thanks!", null, null, 3000);
    });
    const panel = h(
      "div",
      { class: "ylp-submit" },
      h("strong", {}, "New SponsorBlock segment"),
      h("label", {}, "Start ", startIn, now(startIn)),
      h("label", {}, "End ", endIn, now(endIn)),
      category,
      action,
      preview,
      submit,
      button("Cancel", closeSubmitPanel),
      msg,
      h("div", { class: "ylp-submit-note" }, "Submissions are public and used by everyone — only mark segments you're sure about.")
    );
    overlay.submitPanel = panel;
    (overlay.toolbar.closest("#top-row") || overlay.toolbar).after(panel);
    placeToolbar(); // applies the theme colour to the panel
    endIn.focus();
  }

  function closeSubmitPanel() {
    overlay?.submitPanel?.remove();
    if (overlay) overlay.submitPanel = null;
  }

  function showToast(text, actionLabel, action, ms = 5000, extras = []) {
    if (!overlay) return;
    hideToast();
    const toast = h(
      "div",
      { class: "ylp-toast" },
      text,
      actionLabel ? button(actionLabel, () => (action(), hideToast())) : null,
      extras.map((x) => h("button", { title: x.title, onclick: () => (hideToast(), x.fn()) }, x.label))
    );
    overlay.root.appendChild(toast);
    overlay.toast = toast;
    overlay.toastTimer = setTimeout(() => overlay?.toast === toast && hideToast(), Math.max(1500, ms));
  }

  function hideToast() {
    if (!overlay) return;
    clearTimeout(overlay.toastTimer);
    overlay.toast?.remove();
    overlay.toast = null;
  }

  // ---- page-wide: hide ads / Shorts --------------------------------------

  function applyPageSettings() {
    const html = document.documentElement;
    html.classList.toggle("ylp-hide-ads", settings.enabled && settings.hideAds);
    html.classList.toggle("ylp-hide-shorts", settings.enabled && settings.hideShorts);
  }

  // Open Shorts in the normal watch page (and so in our player).
  function redirectShorts() {
    const m = location.pathname.match(/^\/shorts\/([\w-]{11})/);
    if (!m || !settings.enabled || !settings.hideShorts) return false;
    location.replace(`/watch?v=${m[1]}`);
    return true;
  }

  function onNavigate() {
    if (!settingsReady || docEl.dataset.ylpInstance !== INSTANCE) return;
    trackNavigation();
    if (redirectShorts()) return;
    const id = settings.enabled ? extensionVideoId() : null;
    docEl.classList.toggle("ylp-watch", !!id);
    if (overlay?.mini) {
      if (id === currentId) {
        // Still on the page we're leaving (history.back() is async): wait.
        if (location.href === overlay.leaving) return;
        return setMini(false); // came back to its watch page
      }
      overlay.leaving = null;
      if (!id) return; // browsing elsewhere: keep playing in the corner
    }
    if (id === currentId) {
      refreshAccountLink();
      return;
    }
    teardown();
    if (id) {
      suppressYouTube();
      setup(id);
    }
  }

  // ---- mini player ----------------------------------------------------------
  // Like YouTube's "i": the video floats in a corner and keeps playing while
  // you browse; expand returns to its watch page without interrupting it.

  function setMini(on) {
    if (!overlay) return;
    overlay.mini = on;
    overlay.root.classList.toggle("ylp-mini", on);
    document.documentElement.classList.toggle("ylp-mini-active", on);
    if (on) {
      document.body.appendChild(overlay.root);
    } else {
      const p = ytPlayer();
      if (p) p.appendChild(overlay.root);
      placeToolbar();
    }
  }

  // Leave the watch page the way YouTube does: back to the previous page (a
  // real history step its router handles), or home via its own logo link.
  // history.back() is only safe if this tab got to the video by navigating
  // inside YouTube; otherwise the previous entry may be another site, which
  // would unload the page (and the player). history.length can't tell us (it
  // is capped, and differs in Safari web apps), so track in-page navigations.
  let lastHref = null;
  let prevHref = null;
  function trackNavigation() {
    if (location.href === lastHref) return;
    prevHref = lastHref;
    lastHref = location.href;
  }

  function enterMini() {
    if (!overlay || overlay.mini || overlay.video.hidden) return;
    setMini(true);
    const watchUrl = location.href;
    overlay.leaving = watchUrl;
    overlay.cameFrom = null;
    if (prevHref) {
      history.back();
      overlay.cameFrom = watchUrl; // so expand can step forward again
    } else {
      document.querySelector("ytd-topbar-logo-renderer a, a#logo")?.click();
    }
  }

  // Open a watch page through YouTube's own router: no page load, so the
  // player (and whatever page is behind it) survives. Returns false if the
  // router isn't there to take the event.
  function spaNavigate(id, at) {
    const app = document.querySelector("ytd-app");
    if (!app) return false;
    const url = `/watch?v=${id}&t=${at}s`;
    app.dispatchEvent(
      new CustomEvent("yt-navigate", {
        bubbles: true,
        composed: true,
        detail: {
          endpoint: {
            commandMetadata: { webCommandMetadata: { url, webPageType: "WEB_PAGE_TYPE_WATCH", rootVe: 3832 } },
            watchEndpoint: { videoId: id, startTimeSeconds: at },
          },
        },
      })
    );
    return true;
  }

  // Return to the watch page without interrupting playback. Going "forward" is
  // not reliable (browsing while minimized discards the forward entry), so ask
  // YouTube's router; only if that does nothing fall back to a full page load.
  function expandMini() {
    if (!overlay?.mini) return;
    const id = currentId;
    const at = Math.floor(playerPosition());
    overlay.leaving = null;
    const reload = () => location.assign(`/watch?v=${id}&t=${at}s`);
    if (!spaNavigate(id, at)) return reload();
    const started = Date.now();
    const wait = setInterval(() => {
      if (videoIdFromUrl() === id) return clearInterval(wait);
      if (Date.now() - started > 4000) {
        clearInterval(wait);
        reload();
      }
    }, 100);
  }

  function closeMini() {
    teardown();
    document.documentElement.classList.remove("ylp-mini-active");
  }

  // Safari may restore the old watch document from the back/forward cache
  // after Google sign-in. Start a fresh lookup with the current session.
  function onPageShow(event) {
    if (event.persisted && docEl.dataset.ylpInstance === INSTANCE && videoIdFromUrl()) {
      consumePlayerSwitch();
      nativeVideoId = null;
      teardown();
      onNavigate();
    }
  }

  // Map YouTube's keyboard shortcuts onto our player while it's active.
  function onKey(e) {
    const video = overlay?.video;
    if (!video || video.hidden || e.metaKey || e.ctrlKey || e.altKey) return;
    const t = e.target;
    if (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)) return;
    if (e.key === "i") {
      e.preventDefault();
      e.stopImmediatePropagation();
      return overlay.mini ? expandMini() : enterMini();
    }
    if (overlay.mini) return; // while browsing, leave other keys to the page
    const actions = {
      " ": () => (video.paused ? video.play() : video.pause()),
      k: () => (video.paused ? video.play() : video.pause()),
      j: () => seekPlayer(playerPosition() - 10),
      l: () => seekPlayer(playerPosition() + 10),
      ArrowLeft: () => seekPlayer(playerPosition() - 5),
      ArrowRight: () => seekPlayer(playerPosition() + 5),
      c: toggleCaptions,
      m: () => (video.muted = !video.muted),
      ArrowUp: () => (video.volume = Math.min(1, video.volume + 0.05)),
      ArrowDown: () => (video.volume = Math.max(0, video.volume - 0.05)),
      f: () => overlay.controls.toggleFullscreen(),
    };
    const fn = actions[e.key];
    if (!fn) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    fn();
  }

  // Only one copy of this script may run per page. When Safari injects an
  // updated extension into an open tab, the old copy keeps running; two copies
  // would each mute and pause the other's player. The newest copy wins.
  consumePlayerSwitch();
  const INSTANCE = Math.random().toString(36).slice(2);
  const docEl = document.documentElement;
  docEl.dataset.ylpInstance = INSTANCE;
  document.querySelectorAll("#ylp-overlay").forEach((el) => el.remove());
  browser.runtime.onMessage.addListener((msg, _sender, reply) => {
    if (msg?.type !== "nativeCheckStatus" || docEl.dataset.ylpInstance !== INSTANCE) return;
    reply(nativeCheckStatus(msg));
  });
  let navTimer = null;

  function retireIfReplaced() {
    if (docEl.dataset.ylpInstance === INSTANCE) return false;
    teardown();
    clearInterval(navTimer);
    document.removeEventListener("play", onAnyPlay, true);
    document.removeEventListener("keydown", onKey, true);
    document.removeEventListener("click", onLinkClick, true);
    document.removeEventListener("yt-navigate-finish", onNavigate);
    window.removeEventListener("popstate", onNavigate);
    window.removeEventListener("pageshow", onPageShow);
    window.removeEventListener("focus", onPlayerFocus);
    settings.enabled = false;
    return true;
  }

  document.addEventListener("play", onAnyPlay, true);
  document.addEventListener("keydown", onKey, true);
  document.addEventListener("click", onLinkClick, true);
  document.addEventListener("yt-navigate-finish", onNavigate);
  window.addEventListener("popstate", onNavigate);
  window.addEventListener("pageshow", onPageShow);
  window.addEventListener("pagehide", () => { if (overlay?.helperSession || overlay?.cancelCheck) teardown(); });
  window.addEventListener("focus", onPlayerFocus);
  // Also the fallback for navigations without yt-navigate-finish.
  navTimer = setInterval(() => retireIfReplaced() || onNavigate(), 1000);

  browser.storage.local.get(settings).then((s) => {
    settings = s;
    settingsReady = true;
    applyPageSettings();
    onNavigate();
  });
  browser.storage.onChanged.addListener((changes) => {
    for (const [k, c] of Object.entries(changes)) settings[k] = c.newValue;
    applyPageSettings();
    if (changes.saveEnabled) renderSaveButton();
    if (changes.returnDislike) loadDislikes();
    if ((changes.sponsorBlock || changes.sbCategories || changes.sbExtras) && overlay && currentId) loadSponsorSegments(currentId);
    // Quality/caption changes are applied live by the toolbar; only restart for these.
    if (changes.enabled || changes.playbackSource) {
      nativeVideoId = null;
      teardown();
      onNavigate();
    }
  });
})();
