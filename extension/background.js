// Network calls the content script can't (or shouldn't) make from the page.
globalThis.browser ??= globalThis.chrome; // Chrome exposes the same API as chrome.*

const HELPER = "http://127.0.0.1:8765";
const SPONSORBLOCK = "https://sponsor.ajay.app/api";
const RYD = "https://returnyoutubedislikeapi.com/votes";
const dislikeCache = new Map();
const dislikePending = new Map();
let dislikeBackoffUntil = 0;

async function getDislikes(videoId) {
  if (typeof videoId !== "string" || !/^[\w-]{11}$/.test(videoId)) return { error: "invalid video ID" };
  const cached = dislikeCache.get(videoId);
  if (cached?.expires > Date.now()) return cached.value;
  if (Date.now() < dislikeBackoffUntil) return { error: "rate limited" };
  if (dislikePending.has(videoId)) return dislikePending.get(videoId);
  const request = (async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    let value;
    try {
      const response = await fetch(`${RYD}?videoId=${encodeURIComponent(videoId)}`, {
        credentials: "omit", referrerPolicy: "no-referrer", signal: controller.signal,
      });
      if (response.status === 429) {
        const retry = response.headers.get("Retry-After");
        const seconds = Number(retry);
        const delay = retry && Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retry) - Date.now();
        dislikeBackoffUntil = Date.now() + Math.max(60000, Number.isFinite(delay) ? delay : 60000);
        throw new Error("rate limited");
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const votes = await response.json();
      if (votes.deleted || votes.id !== videoId || !Number.isSafeInteger(votes.dislikes) || votes.dislikes < 0) {
        throw new Error("counts unavailable");
      }
      value = { dislikes: votes.dislikes };
    } catch (error) {
      value = { error: String(error.message || error) };
    } finally {
      clearTimeout(timer);
    }
    // Cache failures briefly too; rebuilding the toolbar must not hammer the API.
    dislikeCache.set(videoId, { value, expires: Date.now() + (value.error ? 60000 : 600000) });
    if (dislikeCache.size > 200) dislikeCache.delete(dislikeCache.keys().next().value);
    return value;
  })();
  dislikePending.set(videoId, request);
  try { return await request; }
  finally { dislikePending.delete(videoId); }
}

// Safari starts the executable embedded in its signed extension on first use.
let nativeEndpoint;
const sessionPattern = "[a-f0-9-]{36}";
const helperPath = new RegExp(`^/(?:ping|release\\?session=${sessionPattern}|status\\?session=${sessionPattern}(?:&at=[0-9]{1,10})?|prepare\\?session=${sessionPattern}&v=[\\w-]{11}&height=(?:auto|144|240|360|480|720|1080)&lang=[a-zA-Z0-9-]{0,35}(?:&start=[0-9]{1,7})?(?:&source=grayjay)?)$`);
const tabSessions = new Map();
const preparing = new Map();
async function helperRequest(path) {
  const checkEvent = /^\/check-event\?ref=[0-9a-f]{10}&stage=(checking|challenge|confirmed|closed|navigated|context_unavailable|tab_unavailable|watch_changed|disconnected)$/;
  if (!helperPath.test(path) && !checkEvent.test(path)) return { state: "error", error: "Invalid helper request." };
  const bundled = browser.runtime.getURL("").startsWith("safari-web-extension:");
  let connecting;
  try {
    let base = HELPER;
    const headers = { "X-YLP-Helper": "extension" };
    if (bundled) {
      nativeEndpoint ??= browser.runtime.sendNativeMessage("application.id", { type: "startHelper" });
      connecting = nativeEndpoint;
      const endpoint = await connecting;
      if (!(endpoint?.port > 0 && endpoint.port <= 65535 && /^[a-f0-9]{64}$/.test(endpoint.token))) {
        throw new Error(endpoint?.error || "Safari could not start the bundled helper.");
      }
      base = `http://127.0.0.1:${endpoint.port}`;
      headers["X-YLP-Helper"] = endpoint.token;
    }
    const res = await fetch(base + path, { headers, credentials: "omit", redirect: "error", signal: AbortSignal.timeout(6000) });
    if (!res.ok) {
      const error = `Local helper returned HTTP ${res.status}.`;
      // A restarted bundled helper can have a new port and token.
      if (bundled && res.status === 403 || res.status >= 500) throw new Error(error);
      return { state: "error", error };
    }
    return await res.json();
  } catch (e) {
    if (nativeEndpoint === connecting) nativeEndpoint = undefined;
    return { state: "offline", error: String(e.message || e) };
  }
}

// Returns a promise for messages that expect an answer, else undefined.
let offscreenStartup;
async function selectWasmFormats(input) {
  if (typeof Worker !== "undefined") return globalThis.selectWithWasmWorker(input);
  const offscreen = globalThis.chrome?.offscreen;
  if (!offscreen) throw new Error("This browser cannot start the packaged yt-dlp worker.");
  if (!offscreenStartup) {
    offscreenStartup = (async () => {
      const url = "lib/wasm-player/offscreen.html";
      const contexts = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"], documentUrls: [chrome.runtime.getURL(url)] });
      if (!contexts.length) await offscreen.createDocument({ url, reasons: ["WORKERS"], justification: "Run local yt-dlp format selection" });
    })().finally(() => { offscreenStartup = null; });
  }
  await offscreenStartup;
  return chrome.runtime.sendMessage({ type: "wasmOffscreenSelect", input });
}

async function tabCookies(tabId, storeId, url, firefox) {
  if (!storeId) {
    const stores = await browser.cookies.getAllCookieStores();
    storeId = stores.find(store => store.tabIds.includes(tabId))?.id;
  }
  if (!storeId) return null;
  const query = { storeId, url };
  try {
    return await browser.cookies.getAll(query);
  } catch (error) {
    if (!firefox || !/firstPartyDomain/i.test(error.message)) throw error;
    return browser.cookies.getAll({ ...query, firstPartyDomain: "youtube.com" });
  }
}

// These are the session markers checked by the bundled yt-dlp YouTube extractor.
function hasSignInCookies(cookies) {
  const names = new Set(cookies.filter(cookie => cookie.value).map(cookie => cookie.name));
  return names.has("LOGIN_INFO") && ["SAPISID", "__Secure-1PAPISID", "__Secure-3PAPISID"].some(name => names.has(name));
}

async function prepareWithSession(path, tabId, senderUrl, storeId, signedIn, background) {
  const scheme = browser.runtime.getURL("");
  const safari = scheme.startsWith("safari-web-extension:");
  const firefox = scheme.startsWith("moz-extension:");
  const args = Object.fromEntries(new URLSearchParams(path.split("?")[1]));
  let cookies;
  try {
    if (!senderUrl && Number.isInteger(tabId)) senderUrl = (await browser.tabs.get(tabId)).url;
    if (!Number.isInteger(tabId) || !/^https:\/\/(?:www|m)\.youtube\.com\//.test(senderUrl)) {
      return { state: "error", error: "Open a YouTube tab to start local playback." };
    }
    if (args.source === "grayjay") {
      const ping = await helperRequest("/ping");
      if (!ping.ok && ping.state === "offline") return ping;
      if (!ping.sources?.includes("grayjay")) {
        return { state: "error", error: "Install the updated helper with Grayjay support, then choose Retry." };
      }
    }
    const url = `https://www.youtube.com/watch?v=${args.v}`;
    // A newly opened tab may arrive before its cookie store lists the tab.
    // Resolve only this tab's store. No download starts during these local checks.
    for (const delay of [0, 150, 450, 900]) {
      if (delay) await new Promise(resolve => setTimeout(resolve, delay));
      cookies = await tabCookies(tabId, storeId, url, firefox);
      if (cookies && (signedIn === true ? hasSignInCookies(cookies) : cookies.length || signedIn === false)) break;
    }
    if (!cookies || (signedIn === true && !hasSignInCookies(cookies))) {
      return { state: "error", error: "The browser hasn’t made this tab’s YouTube cookies available. Open the tab and choose Retry." };
    }
  } catch {
    return { state: "error", error: "Allow the extension on youtube.com so the helper can use this tab’s session." };
  }
  try {
    args.browser = safari ? "safari" : firefox ? "firefox" : "chromium";
    args.signedIn = signedIn;
    args.browserCookieCount = cookies.length;
    args.browserHasSignInMarkers = hasSignInCookies(cookies);
    args.background = background;
    const reply = safari
      ? await browser.runtime.sendNativeMessage("application.id", { type: "prepare", payload: JSON.stringify({ args, cookies }) })
      : await browser.runtime.sendNativeMessage("io.github.ytlocalplayer.helper", { type: "prepare", args, cookies });
    if (!reply?.result) throw new Error("Helper unavailable");
    if (safari) nativeEndpoint = Promise.resolve(reply.endpoint);
    return reply.result;
  } catch {
    return { state: "error", error: safari ? "Safari could not start its bundled helper." :
      "Start the updated local helper to register the browser’s native messaging host, then retry." };
  }
}

async function sessionRequest(path, tabId, senderUrl, storeId, signedIn, background) {
  if (!helperPath.test(path) || path === "/ping") return helperRequest(path);
  const key = new URLSearchParams(path.split("?")[1]).get("session");
  if (path.startsWith("/prepare")) {
    tabSessions.set(tabId, key);
    const pending = prepareWithSession(path, tabId, senderUrl, storeId, signedIn, background);
    preparing.set(key, pending);
    try { return await pending; } finally { preparing.delete(key); }
  }
  if (path.startsWith("/release")) {
    if (tabSessions.get(tabId) === key) tabSessions.delete(tabId);
    await preparing.get(key);
  }
  return helperRequest(path);
}

browser.tabs?.onRemoved?.addListener((tabId) => {
  const key = tabSessions.get(tabId);
  if (key) void sessionRequest(`/release?session=${key}`, tabId);
});

// The requesting document owns the temporary tab through this port. It
// sends no cookies. The eventual prepare still originates in the watch tab.
browser.runtime.onConnect?.addListener(port => {
  if (!port.name.startsWith("yt-check:")) return;
  const id = port.name.slice("yt-check:".length);
  const owner = port.sender?.tab;
  const url = new URL(owner?.url || port.sender?.url || "about:blank");
  if (!owner || port.sender.frameId > 0 || !/^https:\/\/(www|m)\.youtube\.com$/.test(url.origin) || !/^[\w-]{11}$/.test(id)) {
    port.disconnect();
    return;
  }
  const key = crypto.randomUUID();
  let tab, closed = false, checking = false;
  function end(reason) {
    if (!closed) port.postMessage({ failure: reason });
    cleanup();
  }
  function cleanup() {
    closed = true;
    browser.tabs.onRemoved.removeListener(removed);
    browser.tabs.onUpdated.removeListener(navigated);
    if (tab) {
      const child = tab.id;
      tab = null;
      void browser.tabs.remove(child).catch(() => {});
    }
  }
  function removed(tabId) {
    if (tabId === tab?.id) { tab = null; end("closed"); }
  }
  function navigated(tabId, change) {
    if (tabId !== tab?.id || !change.url || change.url === "about:blank") return;
    const next = new URL(change.url);
    if (next.protocol === "https:" && (next.hostname === "accounts.google.com" ||
        (next.hostname === "www.google.com" && next.pathname.startsWith("/sorry/")))) {
      port.postMessage("challenge");
      return;
    }
    if ((next.origin === url.origin &&
        (next.pathname !== "/watch" || next.searchParams.get("v") === id))) return;
    // The user has repurposed the tab. Relinquish it without closing it.
    tab = null;
    end("navigated");
  }
  port.onDisconnect.addListener(cleanup);
  browser.tabs.onRemoved.addListener(removed);
  browser.tabs.onUpdated.addListener(navigated);
  port.onMessage.addListener(async action => {
    if (!tab || closed) return;
    if (action === "show") {
      await browser.tabs.update(tab.id, { active: true }).catch(() => {});
      return;
    }
    if (action !== "poll" || checking) return;
    checking = true;
    try {
      const status = await browser.tabs.sendMessage(tab.id, { type: "nativeCheckStatus", id, key }, { frameId: 0 });
      if (closed) return;
      if (status === "left") { tab = null; end("navigated"); }
      else if (status === "ready" || status === "challenge") port.postMessage(status);
    } catch { /* The check tab may be loading or on YouTube's sign-in page. */ }
    finally { checking = false; }
  });
  (async () => {
    // Safari can retain the original document URL on a message port after
    // YouTube navigates to a watch page without reloading the document.
    const current = browser.tabs.get && Number.isInteger(owner.id) ? await browser.tabs.get(owner.id) : owner;
    const watchPage = new URL(current.url || url.href);
    if (closed) return;
    if (watchPage.origin !== url.origin || watchPage.pathname !== "/watch" || watchPage.searchParams.get("v") !== id) return end("watch_changed");
    const options = { active: false, windowId: owner.windowId, url: "about:blank" };
    if (browser.runtime.getURL("").startsWith("moz-extension:")) {
      if (!owner.cookieStoreId) throw new Error("Missing Firefox cookie store");
      options.cookieStoreId = owner.cookieStoreId;
    }
    tab = await browser.tabs.create(options);
    if (closed) return cleanup();
    if (tab.active || tab.windowId !== owner.windowId || tab.incognito !== owner.incognito ||
        (options.cookieStoreId && tab.cookieStoreId !== options.cookieStoreId)) return end("context_unavailable");
    // Navigate only after the browser has created the tab in the right context.
    const watch = new URL("/watch", url.origin);
    watch.searchParams.set("v", id);
    watch.hash = "ylp-check=" + key;
    // Content also mutes native media at document start on browsers that
    // do not implement tab muting.
    await browser.tabs.update(tab.id, { muted: true }).catch(() => {});
    if (closed || !tab) return;
    await browser.tabs.update(tab.id, { url: watch.href });
  })().catch(() => end("tab_unavailable"));
});

function handle(msg, sender) {
  switch (msg?.type) {
    case "wasmSelect":
      return selectWasmFormats(msg.input);
    case "returnDislike":
      return getDislikes(msg.videoId);

    // Local yt-dlp helper.
    case "helper":
      return sessionRequest(msg.path, sender?.tab?.id, sender?.url ?? sender?.tab?.url, sender?.tab?.cookieStoreId, msg.signedIn, typeof sender?.tab?.active === "boolean" ? !sender.tab.active : null);

    // SponsorBlock segments, looked up by a 4-char SHA-256 prefix of the video
    // id so the server never learns exactly which video is being watched.
    case "sponsorblock": {
      const q = new URLSearchParams({
        categories: JSON.stringify(msg.categories),
        actionTypes: JSON.stringify(msg.actionTypes || ["skip"]),
      });
      return fetch(`${SPONSORBLOCK}/skipSegments/${msg.prefix}?${q}`)
        .then((r) => (r.status === 404 ? [] : r.json()))
        .catch(() => []);
    }

    // Submit new segments. Returns {status, message} (403 = rejected by the
    // auto-moderator, 409 = duplicate, 429 = rate limited).
    case "sbSubmit":
      return fetch(`${SPONSORBLOCK}/skipSegments`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          videoID: msg.videoID,
          userID: msg.userID,
          userAgent: `YT Local Player/${browser.runtime.getManifest().version}`,
          videoDuration: msg.videoDuration,
          segments: msg.segments,
        }),
      })
        .then(async (r) => ({ status: r.status, message: await r.text() }))
        .catch((e) => ({ status: 0, message: String(e) }));

    // type: 1 = upvote, 0 = downvote.
    case "sbVote": {
      const q = new URLSearchParams({ UUID: msg.uuid, userID: msg.userID, type: String(msg.voteType) });
      return fetch(`${SPONSORBLOCK}/voteOnSponsorTime?${q}`, { method: "POST" })
        .then(async (r) => ({ status: r.status, message: await r.text() }))
        .catch((e) => ({ status: 0, message: String(e) }));
    }

    // Credits the segment's submitter, as the official extension does.
    case "sbViewed":
      fetch(`${SPONSORBLOCK}/viewedVideoSponsorTime?UUID=${encodeURIComponent(msg.uuid)}`, { method: "POST" }).catch(() => {});
      return;
  }
}

// sendResponse + `return true` works in Safari, Chrome and Firefox alike
// (Chrome ignores a promise returned from the listener).
browser.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const result = handle(msg, sender);
  if (!result) return false;
  result.then(sendResponse, (e) => sendResponse({ error: String(e) }));
  return true;
});
