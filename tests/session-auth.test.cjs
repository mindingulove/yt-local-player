const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { createContext, runInContext } = require('node:vm');
const { test } = require('node:test');

const code = readFileSync(join(__dirname, '../extension/lib/innertube.js'), 'utf8');
const pageSession = readFileSync(join(__dirname, '../extension/lib/page-session.js'), 'utf8');
const playable = (id) => ({
  playabilityStatus: { status: 'OK' },
  videoDetails: { videoId: id },
  streamingData: { hlsManifestUrl: 'https://example.invalid/manifest.m3u8' },
});
const blocked = { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'Sign in to confirm you’re not a bot' } };

test('background check follows content playability without starting media or waiting for an ad', () => {
  const id = 'sample12345';
  let listener, response = blocked, ad = false;
  const player = { getPlayerResponse: () => response, classList: { contains: () => ad } };
  const window = { ytInitialPlayerResponse: playable(id) };
  const document = { querySelector: () => player, addEventListener: (_, callback) => { listener = callback; } };
  runInContext(pageSession, createContext({ window, document }));
  function ready() {
    const attributes = new Map([['data-video-id', id], ['data-check-playability', '']]);
    listener({ target: { localName: 'template', dataset: { videoId: id },
      hasAttribute: k => attributes.has(k), setAttribute: (k, v) => attributes.set(k, v) } });
    return attributes.has('data-playable');
  }
  assert.equal(ready(), false, 'current verification response takes precedence');
  response = playable('differentId');
  assert.equal(ready(), false, 'another video cannot unlock this check');
  ad = true;
  assert.equal(ready(), true, 'watch content is already playable during the ad');
  window.ytInitialPlayerResponse = blocked;
  assert.equal(ready(), false, 'playability of the ad alone is insufficient');
  response = playable(id);
  assert.equal(ready(), true);
});

function client(respond, options = {}) {
  const config = {
    VISITOR_DATA: 'visitor',
    INNERTUBE_CLIENT_VERSION: 'page-version',
    INNERTUBE_CONTEXT: { client: { clientName: 'WEB', clientVersion: 'page-version', hl: 'en', gl: 'BR' } },
    ...options.config,
  };
  const document = {
    get cookie() { throw new Error('Player must let the browser handle its cookies'); },
    scripts: [{ textContent: `ytcfg.set(${JSON.stringify(config)});` }],
  };
  if (options.player) document.scripts.push({ textContent: `var ytInitialPlayerResponse = ${JSON.stringify(options.player)};` });
  if (options.live) {
    const listeners = {};
    document.documentElement = { appendChild() {} };
    document.createElement = (localName) => ({
      localName, dataset: {}, attributes: {},
      hasAttribute(key) { return key === "data-video-id" ? this.dataset.videoId != null : Object.hasOwn(this.attributes, key); },
      setAttribute(key, value) { this.attributes[key] = value; },
      getAttribute(key) { return this.attributes[key] ?? null; },
      dispatchEvent(event) { listeners[event.type]({ target: this }); },
      remove() {},
    });
    document.addEventListener = (type, fn) => { listeners[type] = fn; };
    document.querySelector = () => ({ getPlayerResponse: () => options.live.player });
    runInContext(pageSession, createContext({ document, window: { ytcfg: { get: (key) => options.live.config[key] } } }));
  }
  const requests = [];
  const ctx = createContext({
    document, TextEncoder, AbortSignal, Event,
    window: { MediaSource: { isTypeSupported: options.supports || (() => true) } },
    location: { origin: options.origin || 'https://www.youtube.com' },
    navigator: { language: 'en-GB', userAgent: 'Safari' },
    fetch: async (url, init) => {
      const request = { url, ...init, body: JSON.parse(init.body) };
      requests.push(request);
      return { ok: true, json: async () => respond(request, requests.length) };
    },
  });
  for (const file of ['audio.js', 'dash-player.js']) {
    runInContext(readFileSync(join(__dirname, '../extension/lib', file), 'utf8'), ctx);
  }
  if (options.prepareStreams) ctx.YLP.decipherStreams = options.prepareStreams;
  runInContext(code, ctx);
  return { getPlayer: ctx.YLP.getPlayer, refreshWebPlayback: ctx.YLP.refreshWebPlayback, getLoginState: ctx.YLP.getLoginState, requests, document };
}

test('signed-in web requests use the browser cookie jar without reading cookies or building credentials', async () => {
  const app = client(() => playable('video'), {
    config: { SESSION_INDEX: 2, LOGGED_IN: true, DELEGATED_SESSION_ID: 'channel-id' },
  });
  assert.equal((await app.getPlayer('video')).client, 'WEB');
  const req = app.requests[0];
  assert.equal(req.credentials, 'same-origin');
  assert.equal(req.redirect, 'error');
  assert.equal(req.headers['X-Goog-AuthUser'], '2');
  assert.equal(req.headers['X-Goog-PageId'], 'channel-id');
  assert.equal(req.headers.Authorization, undefined);
  assert.equal(req.body.context.client.gl, 'BR');
});

test('mobile web requests stay on the current YouTube origin', async () => {
  const app = client(() => playable('video'), { origin: 'https://m.youtube.com' });
  await app.getPlayer('video');
  assert.ok(app.requests[0].url.startsWith('https://m.youtube.com/'));
  assert.equal(app.requests[0].credentials, 'same-origin');
});

test('app fallback receives neither login cookies nor web authorization', async () => {
  const app = client((req) => req.body.context.client.clientName === 'WEB' ? blocked : playable('video'), { config: { LOGGED_IN: false } });
  assert.equal((await app.getPlayer('video')).client, 'VISIONOS');
  assert.equal(app.requests.length, 2);
  assert.equal(app.requests[1].credentials, 'omit');
  assert.equal(app.requests[1].headers.Authorization, undefined);
});

test('reuses current page streams but never streams for a previous SPA video', async () => {
  const app = client(() => playable('next'), { player: playable('current') });
  assert.equal((await app.getPlayer('current')).client, 'WEB_PAGE');
  assert.equal(app.requests.length, 0);
  assert.equal((await app.getPlayer('next')).client, 'WEB');
  assert.equal(app.requests[0].body.videoId, 'next');
});

test('web cipher-only response does not prevent trying an app client', async () => {
  const app = client((req) => req.body.context.client.clientName === 'WEB' ? {
    playabilityStatus: { status: 'OK' },
    streamingData: { adaptiveFormats: [{ signatureCipher: 'encrypted', mimeType: 'video/mp4' }] },
  } : playable('video'));
  assert.equal((await app.getPlayer('video')).client, 'VISIONOS');
});

test('skips MP4 streams when the browser cannot play their video or audio codec', async () => {
  const videoType = 'video/mp4; codecs="avc1.640033"';
  const audioType = 'audio/mp4; codecs="mp4a.40.2"';
  const mp4 = {
    ...playable('video'),
    streamingData: { adaptiveFormats: [videoType, audioType].map((mimeType) => ({
      url: 'https://media.invalid/track', indexRange: { start: 0, end: 10 }, height: 720, mimeType,
    })) },
  };
  for (const unsupported of [videoType, audioType]) {
    const app = client(() => playable('video'), { player: mp4, supports: (type) => type !== unsupported });
    assert.equal((await app.getPlayer('video')).client, 'WEB');
    assert.equal(app.requests.length, 1);
  }
});

test('preserves login challenge when all clients reject playback', async () => {
  const app = client(() => blocked);
  const info = await app.getPlayer('video');
  assert.equal(info.loginRequired, true);
  assert.equal(info.reason, blocked.playabilityStatus.reason);
  assert.equal(app.requests.length, 3);
});

test('uses the active signed-in player after in-tab navigation', async () => {
  const app = client(() => blocked, {
    player: playable('old'),
    live: { config: { LOGGED_IN: true }, player: playable('current') },
  });
  assert.equal((await app.getPlayer('current')).client, 'WEB_PAGE');
  assert.equal(app.requests.length, 0);
});

test('account switch uses current visitor and account; rejected playback stays signed in', async () => {
  const app = client(() => blocked, {
    config: { LOGGED_IN: true, SESSION_INDEX: 0, DELEGATED_SESSION_ID: 'previous-channel' },
    player: playable('current'),
    live: { config: { LOGGED_IN: true, SESSION_INDEX: 1, VISITOR_DATA: 'current-visitor' }, player: playable('previous') },
  });
  assert.equal((await app.getPlayer('current')).reason, blocked.playabilityStatus.reason);
  assert.equal(app.requests.length, 1);
  const req = app.requests[0];
  assert.equal(req.credentials, 'same-origin');
  assert.equal(req.headers['X-Goog-AuthUser'], '1');
  assert.equal(req.headers['X-Goog-Visitor-Id'], 'current-visitor');
  assert.equal(req.headers['X-Goog-PageId'], undefined);
  assert.equal((await app.getPlayer('current', { skipClients: ['WEB'] })).ok, false);
  assert.equal(app.requests.length, 1);
});

test('page config with braces and escaped quotes is parsed as data', async () => {
  const app = client(() => playable('video'), { config: { unused: '}; malicious("quoted")', SESSION_INDEX: 3 } });
  await app.getPlayer('video');
  assert.equal(app.requests[0].headers['X-Goog-AuthUser'], '3');
});

test('failed page and web streams can advance to another client without reusing them', async () => {
  const app = client(() => playable('video'), { player: playable('video') });
  assert.equal((await app.getPlayer('video')).client, 'WEB_PAGE');
  assert.equal((await app.getPlayer('video', { skipClients: ['WEB_PAGE'] })).client, 'WEB');
  assert.equal((await app.getPlayer('video', { skipClients: ['WEB_PAGE', 'WEB'] })).client, 'VISIONOS');
  assert.equal((await app.getPlayer('video', { skipClients: ['WEB_PAGE', 'WEB', 'VISIONOS'] })).client, 'IOS');
  assert.equal(app.requests.length, 3);
});

test('download lookup skips HLS-only results without changing normal playback selection', async () => {
  const mp4 = {
    ...playable('video'), streamingData: { adaptiveFormats: [
      { url: 'https://media.invalid/video', mimeType: 'video/mp4; codecs="avc1"', indexRange: { start: 0, end: 1 }, contentLength: '100', height: 720 },
      { url: 'https://media.invalid/audio', mimeType: 'audio/mp4', indexRange: { start: 0, end: 1 }, contentLength: '20' },
    ] },
  };
  const app = client((req) => req.body.context.client.clientName === 'WEB' ? playable('video') : mp4, { player: playable('video') });
  assert.equal((await app.getPlayer('video')).client, 'WEB_PAGE');
  assert.equal(app.requests.length, 0);
  const download = await app.getPlayer('video', { requireMp4: true });
  assert.equal(download.client, 'VISIONOS');
  assert.equal(download.videoFormats.length, 1);
  assert.equal(download.audioFormats.length, 1);
});

test('in-player account link preserves the video, playlist and playback time', () => {
  let script = readFileSync(join(__dirname, '../extension/content.js'), 'utf8');
  script = script.slice(0, script.indexOf('  // Only one copy of this script'));
  script += "\ncurrentId = 'video'; overlay = { video: { currentTime: 42 } }; globalThis.sign = signInUrl; })();";
  const location = { href: 'https://www.youtube.com/watch?v=video&list=one' };
  const ctx = createContext({ URL, location });
  runInContext(script, ctx);
  const signin = new URL(ctx.sign());
  const chooser = new URL(ctx.sign(true));
  assert.equal(chooser.origin, 'https://accounts.google.com');
  assert.equal(chooser.searchParams.get('continue'), signin.href);
  assert.equal(signin.origin, 'https://www.youtube.com');
  assert.equal(signin.searchParams.get('next'), '/watch?v=video&list=one&t=42s');
});

test('returning from sign-in removes the player prompt using the current page session', () => {
  const live = { config: { LOGGED_IN: false } };
  const app = client(() => blocked, { live });
  let script = readFileSync(join(__dirname, '../extension/content.js'), 'utf8');
  script = script.slice(0, script.indexOf('  // Only one copy of this script'));
  script += "\ncurrentId = 'video'; overlay = { account: {hidden:true}, initialLoginState:false }; info = { ok:true }; globalThis.refresh = () => { refreshAccountLink(); return overlay.account.hidden; }; })();";
  const ctx = createContext({ URLSearchParams, location: {pathname:'/watch', search:'?v=video'}, YLP: app });
  runInContext(script, ctx);
  assert.equal(ctx.refresh(), false);
  live.config.LOGGED_IN = true;
  assert.equal(ctx.refresh(), true);
  live.config.LOGGED_IN = false;
  assert.equal(ctx.refresh(), false);
  assert.equal(app.requests.length, 0);
});

test('a direct MP4 with audio plays from the signed-in page without another lookup', async () => {
  const file = { url: 'https://media.invalid/clip.mp4', height: 360, mimeType: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"' };
  const app = client(() => blocked, { config: {LOGGED_IN:true}, player: {
    ...playable('current'), streamingData: {formats:[file]}
  } });
  const result = await app.getPlayer('current');
  assert.equal(result.client, 'WEB_PAGE');
  assert.equal(result.progressiveFormats[0].url, file.url);
  assert.equal(app.requests.length, 0);
});

test('stream rejection distinguishes signed-in users from users who need to sign in', async () => {
  let script = readFileSync(join(__dirname, '../extension/content.js'), 'utf8');
  script = script.slice(0, script.indexOf('  // Only one copy of this script'));
  script += `
    currentId = 'video';
    overlay = { account: {}, video: {currentTime: 5}, infoPromise: Promise.resolve({ok:false,loginRequired:true,reason:'Verification required'}) };
    setStatus = () => {}; mark = () => {};
    showError = (title, detail, ...buttons) => ({ title, buttons });
    globalThis.run = () => playInBrowser('video');
  })();`;
  let signedIn = true;
  const ctx = createContext({URL, URLSearchParams, location:{href:'https://www.youtube.com/watch?v=video',pathname:'/watch',search:'?v=video'},
    YLP:{getLoginState:()=>signedIn}, document:{createElement:()=>({addEventListener(){},append(...children){this.children=children;}})}});
  runInContext(script, ctx);
  const connected = await ctx.run();
  assert.equal(connected.title, 'You’re signed in to YouTube.');
  assert.equal(connected.buttons[0].children[0], 'Retry');
  assert.equal(connected.buttons[1].children[0], 'Switch account');
  signedIn = false;
  const guest = await ctx.run();
  assert.equal(guest.buttons[0].children[0], 'Sign in to YouTube');
  assert.equal(new URL(guest.buttons[0].href).origin, 'https://www.youtube.com');
});

test('a separate format failing preparation preserves a page-provided playable MP4', async () => {
  const url = 'https://media.invalid/available.mp4';
  const app = client(() => blocked, { player: {
    ...playable('current'), streamingData: {formats:[{height:360, mimeType:'video/mp4; codecs="avc1, mp4a"', url}]}
  }, prepareStreams: async () => { throw new Error('Other format unavailable'); } });
  const result = await app.getPlayer('current');
  assert.equal(result.client, 'WEB_PAGE');
  assert.equal(result.progressiveFormats[0].url, url);
  assert.equal(app.requests.length, 0);
});

test('stream refresh uses the active web account and discards rejected URLs', async () => {
  const old = playable('video');
  const renewed = playable('video');
  renewed.streamingData.hlsManifestUrl += '?renewed';
  const replies = [renewed, old, blocked];
  const app = client(() => replies.shift(), { player: old, config: { LOGGED_IN: true, SESSION_INDEX: 2 } });
  const refresh = () => app.refreshWebPlayback('video', [old.streamingData.hlsManifestUrl], new AbortController().signal);
  assert.equal((await refresh()).hls, renewed.streamingData.hlsManifestUrl);
  assert.equal(await refresh(), null);
  assert.equal((await refresh()).loginRequired, true);
  for (const req of app.requests) {
    assert.equal(req.credentials, 'same-origin');
    assert.equal(req.headers['X-Goog-AuthUser'], '2');
    assert.equal(req.body.context.client.clientName, 'WEB');
  }
});
