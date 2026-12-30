// Minimal InnerTube client: asks YouTube's player API for a video's streams.
//
// Prefer the web session (including the user's YouTube login cookies).
// App clients remain fallbacks for sessions without usable web streams.
(() => {
  const CLIENTS = [
    {
      id: "101",
      context: {
        clientName: "VISIONOS",
        clientVersion: "1.02",
        deviceMake: "Apple",
        deviceModel: "RealityDevice17,1",
        userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15",
        osName: "visionOS",
        osVersion: "26.5.23O471",
        platform: "MOBILE",
      },
    },
    {
      id: "5",
      context: {
        clientName: "IOS",
        clientVersion: "21.26.4",
        deviceMake: "Apple",
        deviceModel: "iPhone16,2",
        osName: "iPhone",
        osVersion: "18.3.2.22D82",
        userAgent: "com.google.ios.youtube/21.26.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)",
      },
    },
  ];

  // Parse JSON data only; never execute scripts taken from the page.
  function jsonAfter(text, pattern) {
    const match = pattern.exec(text);
    if (!match) return null;
    const start = match.index + match[0].length;
    let depth = 0, quoted = false, escaped = false;
    for (let i = start; i < text.length; i++) {
      const c = text[i];
      if (quoted) {
        if (escaped) escaped = false;
        else if (c === "\\") escaped = true;
        else if (c === '"') quoted = false;
      } else if (c === '"') quoted = true;
      else if (c === "{") depth++;
      else if (c === "}" && --depth === 0) {
        try { return JSON.parse(text.slice(start, i + 1)); } catch { return null; }
      }
    }
    return null;
  }

  function pageData(videoId) {
    const config = {};
    let player = null;
    for (const script of document.scripts) {
      const text = script.textContent;
      Object.assign(config, jsonAfter(text, /ytcfg\.set\(\s*(?=\{)/));
      player ||= jsonAfter(text, /(?:var\s+)?ytInitialPlayerResponse\s*=\s*(?=\{)/);
    }
    if (document.documentElement) {
      const node = document.createElement("template");
      node.dataset.videoId = videoId;
      document.documentElement.appendChild(node);
      try {
        node.dispatchEvent(new Event("ylp-read-page-session", { bubbles: true }));
        const live = JSON.parse(node.getAttribute("data-session"));
        if (live) {
          // Use the live account as a unit. A previous channel's delegated
          // session ID must not survive a switch to a personal account.
          if (typeof live.config?.LOGGED_IN === "boolean") {
            const sameAccount = ["LOGGED_IN", "SESSION_INDEX", "DELEGATED_SESSION_ID"].every(
              (key) => config[key] === live.config[key]
            );
            return { config: live.config, player: live.player || (sameAccount ? player : null) };
          }
          Object.assign(config, live.config);
          player = live.player || player;
        }
      } finally { node.remove(); }
    }
    return { config, player };
  }

  // Keep the visitor ID aligned with the current browser session. A visitor
  // ID alone is not authentication and does not prevent bot challenges.
  async function getVisitorData() {
    let visitorData;
    const find = (text) => text.match(/"VISITOR_DATA":"([^"]+)"/)?.[1] || text.match(/"visitorData":"([^"]+)"/)?.[1];
    // At document_start ytcfg may not be parsed yet: poll the page for ~3s.
    for (let i = 0; i < 30; i++) {
      for (const s of document.scripts) {
        visitorData = find(s.textContent);
        if (visitorData) {
          YLP.mark?.("visitorFromPage");
          return visitorData;
        }
      }
      if (document.readyState === "complete") break;
      await new Promise((r) => setTimeout(r, 100));
    }
    YLP.mark?.("visitorFetchStart");
    const html = await (await fetch("/", { credentials: "same-origin", signal: AbortSignal.timeout(8000) })).text();
    visitorData = find(html) || null;
    return visitorData;
  }

  async function requestPlayer(videoId, client, visitor, config = {}, signal) {
    const lang = (navigator.language || "en-US").split("-");
    const origin = globalThis.location?.origin === "https://m.youtube.com" ? "https://m.youtube.com" : "https://www.youtube.com";
    const res = await fetch(`${origin}/youtubei/v1/player?prettyPrint=false`, {
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(12000)]) : AbortSignal.timeout(12000),
      method: "POST",
      redirect: "error",
      credentials: client.web ? "same-origin" : "omit",
      headers: {
        "Content-Type": "application/json",
        "X-Youtube-Client-Name": client.id,
        "X-Youtube-Client-Version": client.context.clientVersion,
        ...(visitor ? { "X-Goog-Visitor-Id": visitor } : {}),
        ...(client.web ? { "X-Goog-AuthUser": String(config.SESSION_INDEX ?? 0) } : {}),
        ...(client.web && config.DELEGATED_SESSION_ID ? { "X-Goog-PageId": config.DELEGATED_SESSION_ID } : {}),
      },
      body: JSON.stringify({
        videoId,
        contentCheckOk: true,
        racyCheckOk: true,
        context: {
          ...(client.web ? config.INNERTUBE_CONTEXT : {}),
          client: {
            userAgent: navigator.userAgent,
            ...client.context,
            visitorData: visitor || undefined,
            hl: client.context.hl || lang[0],
            gl: client.context.gl || "US",
          },
        },
      }),
    });
    if (!res.ok) throw new Error(`player API returned HTTP ${res.status}`);
    return res.json();
  }

  // Storyboard spec: "base|L0|L1|L2", each level "w#h#count#cols#rows#intervalMs#name#sigh".
  // Uses the largest level for hover previews.
  function parseStoryboard(spec, durationSec) {
    if (!spec) return null;
    const [base, ...levels] = spec.split("|");
    if (!levels.length) return null;
    const L = levels.length - 1;
    const [w, h, count, cols, rows, interval, name, sigh] = levels[L].split("#");
    return {
      width: +w,
      height: +h,
      count: +count,
      cols: +cols,
      rows: +rows,
      intervalMs: +interval,
      durationSec,
      url: (sheet) => `${base.replace("$L", L).replace("$N", name.replace("$M", sheet))}&sigh=${sigh}`,
    };
  }

  function parse(videoId, j) {
    const status = j.playabilityStatus || {};
    const sd = j.streamingData || {};
    // Web responses may contain encrypted signatures or SABR-only streams.
    // Those are not usable URLs for this player; continue to another client.
    const adaptive = (sd.adaptiveFormats || []).filter((f) => f.url);
    const mp4Video = adaptive
      .filter((f) => f.mimeType.startsWith("video/mp4") && /avc1/.test(f.mimeType) && f.indexRange)
      .sort((a, b) => b.height - a.height || b.bitrate - a.bitrate);
    // Keep every language, including metadata-only tracks used by HLS.
    const audioTracks = [...new Map((sd.adaptiveFormats || []).filter((f) => f.audioTrack).map((f) => {
      const t = f.audioTrack;
      return [t.id, {
        id: t.id, lang: t.id.split(".")[0], name: t.displayName || t.id, isDefault: !!t.audioIsDefault, dubbed: !!t.isAutoDubbed,
        original: /\boriginal\b/i.test(t.displayName || "") || t.id.endsWith(".4"),
      }];
    })).values()];
    const mp4Audio = adaptive
      .filter((f) => f.mimeType.startsWith("audio/mp4") && f.indexRange)
      .sort((a, b) => b.bitrate - a.bitrate);
    const captions = (j.captions?.playerCaptionsTracklistRenderer?.captionTracks || []).map((t) => ({
      lang: t.languageCode,
      name: t.name?.runs?.[0]?.text || t.name?.simpleText || t.languageCode,
      auto: t.kind === "asr",
      url: `${t.baseUrl}&fmt=vtt`,
    }));
    return {
      ok: status.status === "OK",
      reason: status.reason || status.status || "unknown error",
      loginRequired: status.status === "LOGIN_REQUIRED",
      title: j.videoDetails?.title || videoId,
      isLive: !!(j.videoDetails?.isLive || j.microformat?.playerMicroformatRenderer?.liveBroadcastDetails?.isLiveNow),
      isUpcoming: !!j.videoDetails?.isUpcoming || status.status === "LIVE_STREAM_OFFLINE",
      durationSec: +(j.videoDetails?.lengthSeconds || 0),
      hls: sd.hlsManifestUrl || null,
      progressiveFormats: (sd.formats || []).filter((f) => f.height > 0 && /^https:\/\//.test(f.url) &&
        /^video\/mp4/.test(f.mimeType) && /avc1/.test(f.mimeType) && /mp4a/.test(f.mimeType)),
      videoFormats: mp4Video,
      audioFormats: mp4Audio,
      audioTracks,
      captions,
      storyboard: parseStoryboard(j.storyboards?.playerStoryboardSpecRenderer?.spec, +(j.videoDetails?.lengthSeconds || 0)),
    };
  }

  function getPageInfo(videoId) {
    const { config, player } = pageData(videoId);
    return { ...parse(videoId, player?.videoDetails?.videoId === videoId ? player : {}), signedIn: sessionState(config.LOGGED_IN) };
  }

  function hasPlaybackSource(info) {
    return !!(info.hls || info.progressiveFormats?.length || (info.videoFormats.length && YLP.playableVideoFormats(info).length && YLP.playableAudioFormat(info)));
  }

  // Tries each client in order; returns the first playable result (or the
  // first failure, which carries YouTube's reason).
  function sessionState(loggedIn) {
    if (typeof loggedIn === "boolean") return loggedIn;
    if (document.querySelector?.("#avatar-btn img, ytm-topbar-menu-button-renderer img")) return true;
    if (document.querySelector?.("ytd-masthead a[href*='ServiceLogin'], ytd-masthead a[href*='/signin'], ytm-mobile-topbar-renderer a[href*='/signin']")) return false;
    return null;
  }

  // Refresh the flag independently of media lookup, including after returning
  // from sign-in. This avoids copying the full player response on each check.
  function getLoginState(initial) {
    const node = document.createElement("template");
    node.setAttribute("data-check-login", "");
    document.documentElement.appendChild(node);
    try {
      node.dispatchEvent(new Event("ylp-read-page-session", { bubbles: true }));
      const value = node.getAttribute("data-signed-in");
      if (value !== null) return value === "true";
      return sessionState() ?? initial ?? null;
    } finally { node.remove(); }
  }

  function hasWebSession(config) {
    return sessionState(config.LOGGED_IN) === true;
  }

  // A direct MP4 already includes audio and video. An unrelated format's
  // preparation error must not discard that file from an OK player response.
  async function playbackInfo(videoId, response) {
    const original = parse(videoId, response);
    if (!original.ok || original.isLive || original.isUpcoming) return original;
    try {
      return parse(videoId, await (YLP.decipherStreams?.(response) || response));
    } catch (error) {
      if (!original.progressiveFormats.length) throw error;
      return { ...original, hls: null, videoFormats: [], audioFormats: [], audioTracks: [] };
    }
  }

  function webClient(config) {
    return {
      web: true,
      id: config.INNERTUBE_CONTEXT?.client?.clientName === "MWEB" ? "2" : "1",
      context: {
        clientName: "WEB", clientVersion: config.INNERTUBE_CLIENT_VERSION || "2.20260708.00.00",
        ...config.INNERTUBE_CONTEXT?.client,
      },
    };
  }

  // Ask the current web session for fresh URLs supplied directly by YouTube.
  async function refreshWebPlayback(videoId, failedUrls, signal) {
    const { config } = pageData(videoId);
    const visitor = config.INNERTUBE_CONTEXT?.client?.visitorData || config.VISITOR_DATA;
    const response = await requestPlayer(videoId, webClient(config), visitor, config, signal);
    if (response.videoDetails?.videoId && response.videoDetails.videoId !== videoId) return null;
    const fresh = parse(videoId, response);
    if (!fresh.ok) return fresh;
    if (failedUrls.includes(fresh.hls)) fresh.hls = null;
    for (const key of ["progressiveFormats", "videoFormats", "audioFormats"]) {
      fresh[key] = fresh[key].filter(format => !failedUrls.includes(format.url));
    }
    return hasPlaybackSource(fresh) ? fresh : null;
  }

  async function getPlayer(videoId, { skipClients = [], requireMp4 = false } = {}) {
    // Read again on every navigation: account, visitor and video can change
    // without reloading the document on YouTube.
    let { config, player } = pageData(videoId);
    const playable = (info) => info.ok && (requireMp4
      ? info.videoFormats.some((f) => +f.contentLength > 0) && info.audioFormats.some((f) => +f.contentLength > 0)
      : hasPlaybackSource(info));
    if (!skipClients.includes("WEB_PAGE") && player?.videoDetails?.videoId === videoId) {
      // A web HLS manifest can load even while every media segment is denied
      // unless its n signature has been transformed first.
      try {
        const info = await playbackInfo(videoId, player);
        if (info.isLive || info.isUpcoming || playable(info)) return { ...info, client: "WEB_PAGE" };
      } catch (e) {
        console.warn("[YT Local Player] Page stream signature decoding failed:", e.message);
      }
    }
    let visitor = config.INNERTUBE_CONTEXT?.client?.visitorData || config.VISITOR_DATA;
    if (!visitor) {
      visitor = await getVisitorData().catch(() => null);
      ({ config } = pageData(videoId));
      visitor = config.INNERTUBE_CONTEXT?.client?.visitorData || config.VISITOR_DATA || visitor;
    }
    const signedIn = hasWebSession(config);
    const web = webClient(config);
    let first = null;
    for (const client of signedIn ? [web] : [web, ...CLIENTS]) {
      if (skipClients.includes(client.context.clientName)) continue;
      try {
        const response = await requestPlayer(videoId, client, visitor, config);
        const info = await playbackInfo(videoId, response);
        info.client = client.context.clientName;
        if (info.isLive || info.isUpcoming) return info;
        if (playable(info)) return info;
        // Keep a meaningful rejection instead of an OK response with no URLs,
        // or a transport error that masks the server's later explanation.
        if (!first || first instanceof Error || (first.ok && !info.ok)) first = info;
      } catch (e) {
        if (!first) first = e;
      }
    }
    if (first instanceof Error) throw first;
    return first || { ok: false, reason: "None of YouTube's available streams could be played." };
  }

  // Caption tracks as listed for the iOS client, whose timedtext URLs work
  // without the PO token that web caption URLs now require.
  async function getAppCaptions(videoId) {
    if (hasWebSession(pageData(videoId).config)) return [];
    const visitor = await getVisitorData().catch(() => null);
    const ios = CLIENTS.find((c) => c.context.clientName === "IOS");
    return parse(videoId, await requestPlayer(videoId, ios, visitor)).captions;
  }

  globalThis.YLP = Object.assign(globalThis.YLP || {}, { getPlayer, getPageInfo, getLoginState, getAppCaptions, hasPlaybackSource, refreshWebPlayback });
})();
