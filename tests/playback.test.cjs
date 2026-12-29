const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const root = join(__dirname, '..');
const flush = () => new Promise(setImmediate);

class Video extends EventTarget {
  constructor() {
    super();
    Object.assign(this, { readyState: 0, paused: true, currentTime: 0, duration: 100, muted: false, plays: 0 });
  }
  play() { this.plays++; this.paused = false; return Promise.resolve(); }
  load() { this.readyState = 0; }
  canPlayType() { return 'probably'; }
}

function player(video = new Video(), extra = {}) {
  const timers = new Map();
  const toasts = [];
  const clients = [];
  const instances = [];
  let serial = 0;
  let code = readFileSync(join(root, 'extension/content.js'), 'utf8');
  code = code.slice(0, code.indexOf('  // Only one copy of this script'));
  code += `
    showVideo = restoreCaptionMode = renderSaveButton = () => {};
    showToast = (...args) => toasts.push(args);
    tryNextClient = (resume) => { clients.push(resume); return true; };
    currentId = 'video';
    overlay = { video, lookupAbort: new AbortController() };
    info = { hls: 'https://media.invalid/master', videoFormats: [], audioFormats: [] };
    globalThis.app = {
      resumeAt, applyQuality, onAnyPlay,
      observeRefresh(events) {
        setStatus = () => {};
        h = (_tag, _props, label) => label;
        showError = (title, detail) => events.push([title, detail]);
        playInBrowser = async () => events.push([await overlay.infoPromise, overlay.resumeState]);
      },
      lookup: (initial, events) => {
        h = (tag, props, label) => label;
        mark = setStatus = () => {};
        showError = (title, detail, ...buttons) => events.push([title, ...buttons]);
        buildToolbar = () => events.push('ready');
        overlay.controls = { setStoryboard() {} };
        applyQuality = applyCaptions = preferredCaption = () => {};
        overlay.infoPromise = Promise.resolve(initial);
        return playInBrowser(currentId);
      },
      nativeOnly: () => { overlay = null; },
      invalidate: () => { playToken++; overlay.cancelPlayback?.(); },
      info: (value) => { info = value; },
      watch: (fail) => watchPlayback(video, playToken, fail),
      stop: () => overlay.cancelPlayback?.(),
    };
  })();`;
  const document = { hidden: false };
  const context = vm.createContext({
    URLSearchParams, Event, CustomEvent, AbortController, performance, console,
    video, document, toasts, clients,
    location: { pathname: '/watch', search: '?v=video' }, sessionStorage: { getItem: () => '{}' },
    setTimeout: (fn) => { timers.set(++serial, fn); return serial; },
    clearTimeout: (id) => timers.delete(id),
    YLP: {
      selectedAudioTrack: () => null, hlsHasMultipleAudio: () => false, hlsVideoVariants: () => [],
      playableVideoFormats: (info) => info.videoFormats, playableAudioFormat: (info) => info.audioFormats[0],
      DashPlayer: class {
        constructor() { instances.push(this); }
        async start() { video.readyState = 0; video.paused = true; }
        destroy() {}
      },
    },
    ...extra,
  });
  vm.runInContext(code, context);
  return { ...context.app, context, document, timers, toasts, clients, instances, video,
    tick: () => { const pending = [...timers.values()]; timers.clear(); pending.forEach((fn) => fn()); } };
}

test('empty format lookup retries once, recovers or offers Retry, and stops on navigation', async () => {
  const empty = { ok: true, videoFormats: [], audioFormats: [] };
  for (const outcome of ['ready', 'empty', 'navigate']) {
    const app = player();
    const events = [];
    let lookups = 0;
    Object.assign(app.context.YLP, {
      hasPlaybackSource: (info) => !!info.hls,
      loadHlsPlaylist: async () => {},
      getPlayer: async () => {
        lookups++;
        return outcome === 'ready' ? { ...empty, hls: 'https://media.invalid/master' } : empty;
      },
    });
    const pending = app.lookup(empty, events);
    await flush();
    assert.equal(app.timers.size, 1);
    if (outcome === 'navigate') app.invalidate();
    app.tick();
    await pending;
    assert.equal(lookups, outcome === 'navigate' ? 0 : 1);
    assert.equal(app.timers.size, 0);
    if (outcome === 'empty') assert.deepEqual(Array.from(events[0]), ['No playable formats for this video.', 'Retry', 'Try local helper']);
    else assert.deepEqual(events, outcome === 'ready' ? ['ready'] : []);
  }
});

test('requests playback before metadata, then seeks when metadata arrives', async () => {
  const app = player();
  app.resumeAt(42, false);
  assert.equal(app.video.plays, 1);
  assert.equal(app.video.currentTime, 0);
  app.video.readyState = 1;
  app.video.dispatchEvent(new Event('loadedmetadata'));
  assert.equal(app.video.currentTime, 42);
  await flush();
});

test('the original YouTube player starts muted even before takeover; custom player and previews are excluded', () => {
  class NativeVideo extends Video {
    closest(selector) { return this.container === selector; }
    pause() { this.paused = true; }
  }
  const app = player(new Video(), { HTMLVideoElement: NativeVideo });
  app.nativeOnly();
  const native = new NativeVideo();
  native.paused = false;
  app.onAnyPlay({ target: native });
  assert.equal(native.muted, true);
  assert.equal(native.defaultMuted, true);
  assert.equal(native.paused, true, 'the native player must stay paused before takeover');
  for (const container of ['#ylp-overlay', 'ytd-video-preview']) {
    const other = new NativeVideo();
    other.container = container;
    app.onAnyPlay({ target: other });
    assert.equal(other.muted, false);
  }
});

test('source changes cancel old seeks and ignore stale autoplay rejections', async () => {
  const app = player();
  let reject;
  app.video.play = () => new Promise((_, r) => { reject = r; });
  app.resumeAt(80, false);
  app.invalidate();
  app.video.readyState = 1;
  app.video.dispatchEvent(new Event('loadedmetadata'));
  reject(new DOMException('blocked', 'NotAllowedError'));
  await flush();
  assert.equal(app.video.currentTime, 0);
  assert.equal(app.video.muted, false);
  assert.equal(app.toasts.length, 0);
});

test('blocked autoplay retries muted and offers an explicit Play action if both attempts fail', async () => {
  for (const mutedAllowed of [true, false]) {
    const app = player();
    app.video.play = () => {
      app.video.plays++;
      if (app.video.muted && mutedAllowed) return Promise.resolve();
      return Promise.reject(new DOMException('blocked', 'NotAllowedError'));
    };
    app.resumeAt(0, false);
    await flush();
    assert.equal(app.video.plays, 2);
    assert.equal(app.video.muted, mutedAllowed);
    assert.equal(app.toasts[0][1], mutedAllowed ? 'Unmute' : 'Play');
  }
});

test('silent startup failures recover; background and deliberately paused players are left alone', () => {
  const app = player();
  let failures = 0;
  app.watch(() => failures++);
  app.document.hidden = true;
  app.tick();
  assert.equal(failures, 0);
  assert.equal(app.timers.size, 1);
  app.document.hidden = false;
  app.tick();
  assert.equal(failures, 1);
  app.video.dispatchEvent(new Event('error'));
  assert.equal(failures, 1, 'failed attempt listeners were removed');
  app.video.readyState = 2;
  app.video.paused = true;
  app.watch(() => failures++);
  app.tick();
  assert.equal(failures, 1);
  app.stop();
  app.watch(() => failures++);
  app.video.paused = false;
  app.video.currentTime = 3;
  app.video.dispatchEvent(new Event('playing'));
  app.tick();
  assert.equal(failures, 1);
  app.video.dispatchEvent(new Event('error'));
  assert.equal(failures, 2, 'media errors remain handled after startup');
});

test('a playing event without time advancing still triggers recovery', () => {
  const app = player();
  let failures = 0;
  app.watch(() => failures++);
  app.video.paused = false;
  app.video.readyState = 3;
  app.video.dispatchEvent(new Event('playing'));
  app.tick();
  assert.equal(failures, 1);
});

test('HLS timeout falls back to DASH preserving playback intent and removes old handlers', async () => {
  const app = player();
  app.info({ hls: 'https://media.invalid/master', videoFormats: [{ height: 720 }], audioFormats: [{}] });
  await app.applyQuality('auto', true);
  assert.equal(app.video.plays, 1);
  app.tick();
  await flush();
  assert.equal(app.instances.length, 1);
  assert.equal(app.video.plays, 2);
  app.video.readyState = 1;
  app.video.dispatchEvent(new Event('loadedmetadata'));
  app.video.dispatchEvent(new Event('error'));
  assert.equal(app.clients.length, 1);
  assert.equal(app.clients[0].paused, false);
  app.stop();
  assert.equal(app.timers.size, 0);
});

test('DASH startup requests Play while MediaSource is still opening', async () => {
  const video = new Video();
  let resolve;
  const app = player(video);
  app.context.YLP.DashPlayer = class {
    start() { return new Promise((r) => { resolve = r; }); }
  };
  app.info({ videoFormats: [{ height: 720 }], audioFormats: [{}] });
  const starting = app.applyQuality(720, true);
  assert.equal(video.plays, 1);
  resolve();
  await starting;
  app.stop();
});

test('destroying DASH while sourceopen is pending cancels startup and revokes the URL', async () => {
  const revoked = [];
  class MediaSource extends EventTarget {}
  const context = vm.createContext({
    AbortController, DOMException, window: { MediaSource },
    URL: { createObjectURL: () => 'blob:media', revokeObjectURL: (url) => revoked.push(url) },
    clearInterval,
  });
  vm.runInContext(readFileSync(join(root, 'extension/lib/dash-player.js'), 'utf8'), context);
  const dash = new context.YLP.DashPlayer(new Video(), {}, {}, 100);
  const starting = dash.start();
  dash.destroy();
  await assert.rejects(starting, { name: 'AbortError' });
  assert.deepEqual(revoked, ['blob:media']);
});

test('DASH enters the first overlapping audio/video frame without skipping large gaps or paused media', () => {
  const context = vm.createContext({ AbortController });
  vm.runInContext(readFileSync(join(root, 'extension/lib/dash-player.js'), 'utf8'), context);
  const video = new Video();
  video.paused = false;
  video.buffered = { length: 1, start: () => 0.0333667, end: () => 120 };
  const dash = new context.YLP.DashPlayer(video, {}, {}, 100);
  dash.jumpSmallGap();
  assert.equal(video.currentTime, 0.0343667);
  video.currentTime = 4;
  dash.jumpSmallGap();
  assert.equal(video.currentTime, 4);
  video.currentTime = 0;
  video.paused = true;
  dash.jumpSmallGap();
  assert.equal(video.currentTime, 0);
  video.paused = false;
  video.buffered.start = () => 10;
  dash.jumpSmallGap();
  assert.equal(video.currentTime, 0);
});

test('an HLS segment rejected with HTTP 403 advances immediately even when hls.js calls it nonfatal', async () => {
  let hls;
  class Hls {
    static Events = { ERROR: 'error' };
    static isSupported() { return true; }
    constructor() { hls = this; }
    on(_event, handler) { this.error = handler; }
    attachMedia() {} loadSource() {} destroy() {}
  }
  const app = player(new Video(), { Hls });
  const events = [];
  app.observeRefresh(events);
  let refreshes = 0;
  app.context.YLP.refreshWebPlayback = async (_id, urls) => {
    refreshes++;
    assert.deepEqual(Array.from(urls).filter(Boolean), ['https://media.invalid/master']);
    return null;
  };
  app.video.canPlayType = () => '';
  await app.applyQuality('auto', true);
  hls.error(null, { fatal: false, response: { code: 403 } });
  await flush();
  assert.equal(refreshes, 1);
  assert.deepEqual(Array.from(events[0]), ['Playback failed.', 'The video server returned HTTP 403.']);
  assert.equal(app.clients.length, 0);
  assert.equal(app.timers.size, 0);
});

test('timed-out player API requests fall through to the next client', async () => {
  const requested = [];
  const context = vm.createContext({
    AbortSignal: { timeout: () => AbortSignal.abort(new DOMException('timeout', 'TimeoutError')) },
    document: { scripts: [{ textContent: '"VISITOR_DATA":"test"' }] },
    navigator: { language: 'en-US', userAgent: 'test' },
    fetch: async (_url, init) => {
      const client = JSON.parse(init.body).context.client.clientName;
      requested.push(client);
      if (client === 'WEB') init.signal.throwIfAborted();
      return { ok: true, json: async () => ({ playabilityStatus: { status: 'OK' }, streamingData: { hlsManifestUrl: 'https://media.invalid/master' } }) };
    },
  });
  vm.runInContext(readFileSync(join(root, 'extension/lib/innertube.js'), 'utf8'), context);
  assert.equal((await context.YLP.getPlayer('video')).client, 'VISIONOS');
  assert.deepEqual(requested, ['WEB', 'VISIONOS']);
});

test('range timeout retries and parent cancellation stops further fetches', async () => {
  let requests = 0;
  const context = vm.createContext({
    AbortController, DOMException,
    setTimeout: (fn) => fn(), clearTimeout() {},
    fetch: async (_url, init) => { requests++; init.signal.throwIfAborted(); },
  });
  vm.runInContext(readFileSync(join(root, 'extension/lib/mp4.js'), 'utf8'), context);
  await assert.rejects(context.YLP.fetchRange('https://media.invalid/video?itag=1', 0, 9), { name: 'TimeoutError' });
  assert.equal(requests, 3);
  requests = 0;
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(context.YLP.fetchRange('https://media.invalid/video?itag=1', 0, 9, controller.signal), { name: 'AbortError' });
  assert.equal(requests, 1);
});

test('media failures retain the browser code or server refusal without displaying the stream URL', async () => {
  let code = readFileSync(join(root, 'extension/content.js'), 'utf8');
  code = code.slice(0, code.indexOf('  // Only one copy of this script')) + '\nglobalThis.explain = explainMediaFailure; })();';
  const context = vm.createContext({
    URL, AbortSignal,
    performance: { getEntriesByName: () => [{ initiatorType: 'fetch', responseStatus: 403 }] },
    fetch: () => assert.fail('diagnostics must not probe the media URL'),
  });
  vm.runInContext(code, context);
  assert.match(await context.explain({src: 'blob:local-test'}, {code: 4}), /media error 4/);
  const video = {src: 'https://example.googlevideo.com/video?test=private'};
  assert.match(context.explain(video, {code: 4}), /media error 4/);
  context.performance.getEntriesByName = () => [{ initiatorType: 'video', responseStatus: 403 }];
  const detail = context.explain(video, {code: 4});
  assert.match(detail, /HTTP 403/);
  assert.doesNotMatch(detail, /private|googlevideo|\[object/);
});

test('a missing WASM selection response still releases a usable page format', async () => {
  const file = {height: 360, url: 'https://example.googlevideo.com/file.mp4'};
  const page = {ok:true, progressiveFormats:[file], videoFormats:[], audioFormats:[]};
  let timeout;
  const context = vm.createContext({
    YLP:{ getPageInfo:()=>page, hasPlaybackSource:()=>true, playableVideoFormats:()=>[], playableAudioFormat:()=>null },
    browser:{runtime:{sendMessage:()=>new Promise(()=>{})}},
    setTimeout(fn){ timeout=fn;return 1; }, clearTimeout(){},
  });
  vm.runInContext(readFileSync(join(root,'extension/lib/wasm-player/client.js'),'utf8'), context);
  const lookup = context.YLP.getWasmPlayer('test',new AbortController().signal);
  timeout();
  assert.equal((await lookup).progressiveFormats[0], file);
});

test('a failed MP4 refreshes once with the same session and preserves playback position', async () => {
  const app = player();
  const events = [];
  app.observeRefresh(events);
  const rejected = 'https://media.invalid/old';
  const fresh = { progressiveFormats: [{ height: 360, url: 'https://media.invalid/new' }] };
  app.info({ progressiveFormats: [{ height: 360, url: rejected }], videoFormats: [], audioFormats: [] });
  let calls = 0;
  app.context.YLP.refreshWebPlayback = async (id, urls, signal) => {
    calls++;
    assert.equal(id, 'video');
    assert.deepEqual(Array.from(urls), [rejected]);
    assert.equal(signal.aborted, false);
    return fresh;
  };
  await app.applyQuality(360, true);
  app.video.currentTime = 24;
  app.video.error = {code: 4};
  app.video.dispatchEvent(new Event('error'));
  await flush();
  assert.equal(calls, 1);
  assert.equal(events[0][0], fresh);
  assert.equal(events[0][1].at, 24);
  await app.applyQuality(360, true);
  app.video.dispatchEvent(new Event('error'));
  await flush();
  assert.equal(calls, 1);
  assert.equal(events[1][0], 'Playback failed.');
});
