const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');
const test = require('node:test');

const background = readFileSync(join(__dirname, '../extension/background.js'), 'utf8');
function transport(start, fetch, scheme = 'safari-web-extension') {
  const context = vm.createContext({
    AbortSignal, fetch,
    browser: { runtime: {
      getURL: () => scheme + '://fixture/',
      onMessage: { addListener() {} },
      sendNativeMessage: start,
    } },
  });
  vm.runInContext(background, context);
  return context.helperRequest;
}

test('Safari starts one bundled helper for concurrent requests and uses its private endpoint', async () => {
  let starts = 0;
  const token = 'a'.repeat(64);
  const paths = [];
  const request = transport(async (_, message) => {
    assert.equal(message.type, 'startHelper');
    starts++;
    return { port: 50001, token };
  }, async (url, init) => {
    assert.equal(init.headers['X-YLP-Helper'], token);
    assert.equal(init.credentials, 'omit');
    assert.equal(init.redirect, 'error');
    paths.push(url);
    return { ok: true, json: async () => ({ ok: true }) };
  });
  await Promise.all([request('/ping'), request('/status?session=11111111-1111-4111-8111-111111111111')]);
  assert.equal(starts, 1);
  assert.deepEqual(paths, ['http://127.0.0.1:50001/ping', 'http://127.0.0.1:50001/status?session=11111111-1111-4111-8111-111111111111']);
});

for (const scheme of ['safari-web-extension', 'chrome-extension', 'moz-extension']) {
  test(`${scheme} prepares with the requesting tab’s cookies over native messaging`, async () => {
    const messages = [];
    const queries = [];
    let cookieValue = 'fixture';
    const tab = scheme === 'moz-extension' ? { id: 2, cookieStoreId: 'container' } : { id: 2 };
    const ctx = vm.createContext({
      URLSearchParams, AbortSignal, setTimeout: fn => setImmediate(fn),
      fetch: () => assert.fail('cookies must not travel over HTTP'),
      browser: {
        cookies: {
          getAllCookieStores: async () => [{ id: 'regular', tabIds: [1] }, { id: 'private', tabIds: [2] }],
          getAll: async (query) => {
            queries.push(query);
            if (scheme === 'moz-extension' && !query.firstPartyDomain) throw Error('firstPartyDomain required');
            return [{ name: 'session', value: cookieValue }];
          },
        },
        runtime: {
          getURL: () => scheme + '://fixture/',
          onMessage: { addListener() {} },
          sendNativeMessage: async (host, msg) => {
            messages.push([host, msg]);
            return { endpoint: { port: 54321, token: 'a'.repeat(64) }, result: { state: 'downloading' } };
          },
        },
      },
    });
    vm.runInContext(background, ctx);
    const msg = { type: 'helper', path: '/prepare?session=11111111-1111-4111-8111-111111111111&v=sample12345&height=480&lang=' };
    const url = 'https://www.youtube.com/watch?v=sample12345';
    assert.equal((await ctx.handle(msg, { url, tab })).state, 'downloading');
    const [host, request] = messages[0];
    const safari = scheme === 'safari-web-extension';
    assert.equal(host, safari ? 'application.id' : 'io.github.ytlocalplayer.helper');
    assert.equal(request.type, 'prepare');
    const payload = safari ? JSON.parse(request.payload) : request;
    assert.equal(payload.cookies[0].value, 'fixture');
    assert.equal(payload.args.browserCookieCount, 1);
    assert.equal(payload.args.browserHasSignInMarkers, false);
    assert.equal(queries.at(-1).storeId, tab.cookieStoreId || 'private');
    assert.equal(queries.at(-1).url, url);
    if (scheme === 'moz-extension') assert.equal(queries.at(-1).firstPartyDomain, 'youtube.com');
    assert.equal((await ctx.handle(msg, { url, tab: { id: 3 } })).state, 'error');
    assert.equal((await ctx.handle(msg, { url: 'https://example.org/', tab })).state, 'error');
    assert.equal(messages.length, 1);
    cookieValue = 'fixture-after-verification';
    const retry = { ...msg, path: msg.path.replace('11111111-', '22222222-') };
    assert.equal((await ctx.handle(retry, { url, tab })).state, 'downloading');
    const retried = safari ? JSON.parse(messages.at(-1)[1].payload) : messages.at(-1)[1];
    assert.equal(retried.cookies[0].value, cookieValue);
    assert.equal(queries.at(-1).storeId, tab.cookieStoreId || 'private');
  });
}

for (const scheme of ['safari-web-extension', 'chrome-extension', 'moz-extension']) {
  test(`${scheme} waits for a second tab's session without borrowing the first tab's cookies`, async () => {
    const url = 'https://www.youtube.com/watch?v=sample12345';
    const prepared = [];
    let mapped = false;
    let secondReads = 0;
    const cookies = value => [{ name: 'LOGIN_INFO', value }, { name: '__Secure-3PAPISID', value }];
    const ctx = vm.createContext({
      URLSearchParams, setTimeout: fn => setImmediate(fn),
      fetch: () => assert.fail('anonymous HTTP prepare'),
      browser: {
        tabs: { get: async id => ({ id, url }) },
        cookies: {
          getAllCookieStores: async () => {
            const stores = [{ id: 'first', tabIds: [31] }, { id: 'second', tabIds: mapped ? [32] : [] }];
            mapped = true;
            return stores;
          },
          getAll: async ({ storeId }) => {
            if (storeId === 'second' && ++secondReads === 1) return [{ name: 'PREF', value: 'fixture' }];
            return cookies(storeId);
          },
        },
        runtime: {
          getURL: () => scheme + '://fixture/',
          onMessage: { addListener() {} },
          sendNativeMessage: async (_, message) => {
            const { args, cookies } = message.payload ? JSON.parse(message.payload) : message;
            prepared.push([args.session, cookies[0].value]);
            return { result: { state: 'downloading' }, endpoint: { port: 43210, token: 'a'.repeat(64) } };
          },
        },
      },
    });
    vm.runInContext(background, ctx);
    const start = (id, digit) => {
      const session = digit.repeat(36);
      const path = `/prepare?session=${session}&v=sample12345&height=480&lang=`;
      const tab = { id, active: id === 31 };
      if (scheme === 'moz-extension') tab.cookieStoreId = id === 31 ? 'first' : 'second';
      return ctx.handle({ type: 'helper', path, signedIn: true }, { tab });
    };
    const result = await Promise.all([start(32, '2'), start(31, '1')]);
    assert.deepEqual(result.map(r => r.state), ['downloading', 'downloading']);
    assert.deepEqual(prepared.sort(), [['1'.repeat(36), 'first'], ['2'.repeat(36), 'second']]);
    assert.equal(secondReads, 2);
    ctx.browser.cookies.getAll = async () => [{ name: 'PREF', value: 'fixture' }];
    assert.equal((await start(32, '3')).state, 'error');
    assert.equal(prepared.length, 2);
  });
}

test('native startup failures can be retried, invalid paths never launch a process', async () => {
  let calls = 0;
  const request = transport(async () => {
    if (++calls === 1) throw Error('startup failed');
    return { port: 43102, token: 'b'.repeat(64) };
  }, async () => ({ ok: true, json: async () => ({ ok: true }) }));
  assert.equal((await request('/arbitrary')).state, 'error');
  assert.equal((await request('/ping')).error, 'startup failed');
  assert.equal((await request('/ping')).ok, true);
  assert.equal(calls, 2);
});

test('Chrome keeps its existing standalone helper connection', async () => {
  const request = transport(() => assert.fail('unexpected native launch'), async (url) => {
    assert.equal(url, 'http://127.0.0.1:8765/ping');
    return { ok: true, json: async () => ({ ok: true }) };
  }, 'chrome-extension');
  assert.equal((await request('/ping')).ok, true);
});

test('seek bar uses original video time for local and distant seeks', async () => {
  const content = readFileSync(join(__dirname, '../extension/content.js'), 'utf8');
  const timeline = content.slice(content.indexOf('  function playerPosition()'), content.indexOf('  function buildOverlay()'));
  const video = { duration: 4, currentTime: 9, seekable: { length: 1, start: () => 0, end: () => 12 } };
  const seeks = [];
  const overlay = { helperMode: true, helperPlaying: true, helperOffset: 211, video };
  const app = vm.createContext({ overlay, currentId: 'sample12345', info: { durationSec: 342 },
    setTimeout, savePosition() {}, playViaHelper: (_, t) => seeks.push(t) });
  vm.runInContext(timeline, app);
  assert.equal(app.playerDuration(), 342);
  assert.equal(app.playerPosition(), 220);
  app.seekPlayer(218);
  assert.equal(video.currentTime, 7);
  await app.seekPlayer(240);
  assert.deepEqual(seeks, [240]);
  overlay.helperTarget = 240;
  assert.equal(app.playerPosition(), 240);
  assert.equal(app.playerDuration(), 342);
});

test('tab closure releases a prepare request even if native startup was still pending', async () => {
  let closed, finish;
  const calls = [];
  const waiting = new Promise((resolve) => { finish = resolve; });
  const context = vm.createContext({
    AbortSignal, URLSearchParams,
    fetch: async (url) => {
      calls.push(new URL(url).pathname);
      return { ok: true, json: async () => ({}) };
    },
    browser: {
      cookies: {
        getAllCookieStores: async () => [{ id: 'regular', tabIds: [42] }],
        getAll: async () => [],
      },
      tabs: { onRemoved: { addListener(fn) { closed = fn; } } },
      runtime: {
        getURL: () => 'safari-web-extension://test/',
        onMessage: { addListener() {} },
        sendNativeMessage: async () => {
          calls.push('/prepare');
          await waiting;
          return { endpoint: { port: 50301, token: 'f'.repeat(64) }, result: {} };
        },
      },
    },
  });
  vm.runInContext(background, context);
  const start = context.sessionRequest('/prepare?session=11111111-1111-4111-8111-111111111111&v=sample12345&height=480&lang=&start=123', 42, 'https://www.youtube.com/watch?v=sample12345', undefined, false);
  closed(42);
  await Promise.resolve();
  finish();
  await start;
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ['/prepare', '/release']);
});

test('Grayjay and yt-dlp retry verification once after native playback, while ordinary errors keep the manual switch', async () => {
  const content = readFileSync(join(__dirname, '../extension/content.js'), 'utf8');
  const storage = new Map();
  const calls = [];
  const errors = [];
  const prepares = [];
  const tab = new URL('https://www.youtube.com/watch?v=sample12345&t=37s');
  let helperError;
  let source, checks;
  const nativeVideo = { readyState: 4, currentTime: 49, played: { length: 1 }, buffered: { length: 0 }, play: async () => {} };
  function load() {
    const context = vm.createContext({
      URL, URLSearchParams, AbortController, crypto, clearTimeout, clearInterval,
      setInterval: () => 1, location: tab,
      history: { replaceState: (_, __, href) => { tab.href = href; } },
      sessionStorage: {
        getItem: (key) => storage.get(key),
        setItem: (key, value) => storage.set(key, value),
        removeItem: (key) => storage.delete(key),
      },
      document: { body: { appendChild(value) { value.isConnected = true; } },
        querySelector: () => ({ appendChild() {}, classList: { add() {}, contains: () => false },
          querySelector: () => nativeVideo }) },
      browser: { runtime: { sendMessage: async ({path}) => {
        calls.push(path.split('?')[0]);
        if (path.startsWith('/prepare')) {
          prepares.push(new URL(path, tab).searchParams);
          return { state: 'error', ...helperError };
        }
      } } },
      YLP: {
        getPageInfo: () => ({ signedIn: false }),
        getLoginState: () => false,
        getWasmPlayer: async (id) => { calls.push(id); return { ok: false, reason: 'No stream' }; },
      },
      errors, source, check: (_player, _id, alreadyRetried) => { checks++; return Promise.resolve(!alreadyRetried); },
    });
    vm.runInContext(content.slice(0, content.indexOf('  // Only one copy of this script')) + `
      settings.playbackSource = source;
      buildOverlay = () => ({
        video: { currentTime: 0, pause() {}, load() {}, removeAttribute() {}, addEventListener() {} },
        root: { style: { setProperty() {} } }, toolbar: { querySelectorAll: () => [] },
        controls: { setStoryboard() {}, refreshTimeline() {} },
      });
      mark = suppressYouTube = loadSponsorSegments = buildToolbar = refreshAccountLink = () => {};
      h = (tag, props, ...children) => ({ ...props, children, addEventListener() {}, remove() {} });
      setStatus = (...items) => errors.push(items);
      teardown = () => { overlay = currentId = null; };
      backgroundVerification = check;
      onNavigate = () => { const id = extensionVideoId(); if (id && id !== currentId) return setup(id); };
      consumePlayerSwitch();
      globalThis.app = { setup, extensionVideoId };
    })();`, context);
    return context.app;
  }
  for (helperError of [
    { code: 'verification_required', error: 'Verification required.' },
    { code: 'sign_in_required', error: 'Sign in required.' },
    { code: 'rate_limited', error: 'Too many requests.' },
    { error: 'YouTube requires verification for this helper request.' },
  ]) {
    storage.clear();
    source = helperError.code === 'sign_in_required' ? 'yt-dlp' : 'grayjay';
    nativeVideo.paused = true;
    nativeVideo.buffered.length = 0;
    checks = 0;
    storage.set('ylp-helper-verification', '1'); // Old installations may still have this flag.
    calls.length = errors.length = prepares.length = 0;
    tab.search = '?v=sample12345&t=37s';
    const originalUrl = tab.href;
    tab.replace = tab.assign = href => { tab.href = href; };
    const app = load();
    await app.setup('sample12345');
    await new Promise(setImmediate);
    assert.equal(tab.href, originalUrl, 'the requesting page stays in place');
    if (['verification_required', 'sign_in_required'].includes(helperError.code)) {
      assert.equal(checks, 2, 'the second refusal waits for fresh verification');
      assert.deepEqual(calls, ['/prepare', '/release', '/prepare', '/release']);
      assert.equal(prepares[1].get('start'), '37', 'keep original watch position');
      assert.equal(prepares[1].get('source') || 'yt-dlp', source);
      assert.notEqual(prepares[1].get('session'), prepares[0].get('session'));
      assert.equal(app.extensionVideoId(), 'sample12345', 'second refusal keeps the selected player');
      assert.match(errors.at(-1)[0].children[0], /background check could not finish/);
      continue;
    }
    assert.equal(checks, 0);
    assert.deepEqual(calls, ['/prepare', '/release']);
    const buttons = errors.at(-1).at(-1).children;
    assert.deepEqual(Array.from(buttons, b => b.children[0]), ['Retry', 'Use YouTube player']);
    buttons[1].onclick();
    const native = load();
    assert.equal(native.extensionVideoId(), null);
    assert.equal(tab.href, originalUrl);
    assert.equal(load().extensionVideoId(), 'sample12345', 'reload uses selected source');
    tab.searchParams.set('v', 'sample67890');
    assert.equal(native.extensionVideoId(), 'sample67890');
    tab.href = originalUrl;
    assert.equal(native.extensionVideoId(), 'sample12345', 'reopening the same video uses selected source');
    await native.setup('sample12345');
    await new Promise(setImmediate);
    assert.deepEqual(calls, ['/prepare', '/release', '/prepare', '/release']);
  }
});

test('a lost verification port reconnects and retries only after a new challenge clears', async () => {
  const content = readFileSync(join(__dirname, '../extension/content.js'), 'utf8');
  const checker = content.slice(content.indexOf('  function backgroundVerification('), content.indexOf('  const btnRetry'));
  let now = 0, tick, receive, drop, connections = 0;
  const stages = [];
  const context = vm.createContext({
    Date: { now: () => now }, setInterval: fn => { tick = fn; return 1; }, clearInterval() {},
    helper: async path => stages.push(new URL(path, 'http://fixture').searchParams.get('stage')),
    setStatus() {}, button() {}, h() {}, watchVerificationStatus: () => 'ready',
    browser: { runtime: { connect() {
      connections++;
      return { onMessage: { addListener: fn => { receive = fn; } }, onDisconnect: { addListener: fn => { drop = fn; } },
        disconnect() {}, postMessage() {} };
    } } },
  });
  vm.runInContext(checker, context);
  const result = context.backgroundVerification({}, 'sample12345', true, '123456789a');
  drop();
  tick();
  assert.equal(connections, 1);
  assert.ok(!stages.includes('confirmed'), 'previously playable watch page cannot confirm a new challenge');
  now = 2000;
  tick();
  assert.equal(connections, 2);
  receive('ready');
  assert.ok(!stages.includes('confirmed'));
  receive('challenge');
  receive('ready');
  assert.equal(await result, true);
  assert.deepEqual(stages, ['checking', 'disconnected', 'checking', 'challenge', 'confirmed']);
});

test('a silent verification tab uses its owner’s window and Firefox container, and closes on disconnect', async () => {
  for (const scheme of ['safari-web-extension', 'moz-extension']) {
    let connect, disconnect, created;
    const updates = [], removed = [];
    const event = { addListener() {}, removeListener() {} };
    const owner = { windowId: 7, incognito: true, cookieStoreId: 'firefox-private' };
    const browser = {
      runtime: { getURL: () => scheme + '://fixture/', onMessage: event, onConnect: { addListener: fn => { connect = fn; } } },
      tabs: { onRemoved: event, onUpdated: event, get: async () => ({ ...owner, url: 'https://www.youtube.com/watch?v=sample12345' }),
        create: async opts => { created = opts; return { ...owner, active: false, id: 9 }; },
        update: async (id, opts) => { assert.equal(id, 9); updates.push(opts); },
        remove: async id => { removed.push(id); } },
    };
    vm.runInContext(background, vm.createContext({ browser, crypto, URL }));
    connect({ name: 'yt-check:sample12345', sender: { frameId: 0, tab: { ...owner, id: 4 }, url: 'https://www.youtube.com/' },
      onMessage: event, onDisconnect: { addListener: fn => { disconnect = fn; } } });
    await new Promise(setImmediate);
    assert.equal(created.active, false);
    assert.equal(created.windowId, owner.windowId);
    assert.equal(created.cookieStoreId, scheme === 'moz-extension' ? owner.cookieStoreId : undefined);
    assert.equal(updates[0].muted, true);
    assert.match(updates[1].url, /^https:\/\/www\.youtube\.com\/watch\?v=sample12345#ylp-check=/);
    disconnect();
    assert.deepEqual(removed, [9]);
  }
});

test('Grayjay choice survives a fresh watch page and uses the requesting private store', async () => {
  const url = 'https://www.youtube.com/watch?v=sample12345';
  const native = [];
  const ctx = vm.createContext({
    URLSearchParams, AbortSignal,
    fetch: async url => {
      assert.equal(url, 'http://127.0.0.1:8765/ping');
      return { ok: true, json: async () => ({ ok: true, sources: ['yt-dlp', 'grayjay'] }) };
    },
    browser: {
      cookies: { getAll: async query => {
        assert.equal(query.storeId, 'private');
        assert.match(query.url, /youtube\.com\/watch\?v=sample/);
        return [{ name: 'PREF', value: 'fixture' }];
      } },
      runtime: {
        getURL: () => 'chrome-extension://fixture/',
        onMessage: { addListener() {} },
        sendNativeMessage: async (_, request) => {
          native.push(request);
          return { result: { state: 'downloading' } };
        },
      },
    },
  });
  vm.runInContext(background, ctx);
  const content = readFileSync(join(__dirname, '../extension/content.js'), 'utf8');
  const stored = {};
  const elements = new Map();
  function element(id) {
    if (!elements.has(id)) elements.set(id, { dataset: {}, addEventListener(event, fn) { this[event] = fn; }, append() {} });
    return elements.get(id);
  }
  const storage = { local: { get: async defaults => ({ ...defaults, ...stored }), set: values => Object.assign(stored, values) } };
  vm.runInNewContext(readFileSync(join(__dirname, '../extension/popup.js'), 'utf8'), {
    document: { getElementById: element, createElement: () => element('category') },
    browser: { storage, runtime: { sendMessage: async () => ({ ok: true }) } },
  });
  await new Promise(setImmediate);
  const picker = element('playbackSource');
  assert.equal(picker.value, 'yt-dlp');
  picker.value = 'grayjay';
  picker.change();
  for (const videoId of ['sample12345', 'sample67890']) {
    const contentCtx = vm.createContext({
      URLSearchParams, crypto, clearTimeout, setTimeout: () => 1, videoId,
      browser: { storage, runtime: { sendMessage: msg => ctx.handle(msg, { url, tab: { id: 7, cookieStoreId: 'private' } }) } },
    });
    vm.runInContext(content.slice(0, content.indexOf('  // Only one copy of this script')) + `
      globalThis.play = async () => {
        settings = await browser.storage.local.get(settings);
        currentId = videoId;
        info = {};
        overlay = {video:{pause(){}, load(){}, removeAttribute(){}}, controls:{setStoryboard(){}, refreshTimeline(){}}};
        buildToolbar = h = setStatus = () => {};
        await playViaHelper(videoId, 0);
      };
    })();`, contentCtx);
    await contentCtx.play();
  }
  assert.deepEqual(native.map(r => [r.args.v, r.args.source, r.cookies[0].value]), [
    ['sample12345', 'grayjay', 'fixture'], ['sample67890', 'grayjay', 'fixture'],
  ]);
});

test('a refused media stream retries once at 480p without changing the quality preference', async () => {
  const content = readFileSync(join(__dirname, '../extension/content.js'), 'utf8');
  const calls = [];
  const errors = [];
  const ctx = vm.createContext({
    URLSearchParams, crypto, clearTimeout, calls, errors,
    browser: {runtime: { sendMessage: async ({path}) => {
      const url = new URL(path, 'http://localhost');
      calls.push([url.pathname, url.searchParams.get('height'), url.searchParams.get('start')]);
      return url.pathname === '/prepare'
        ? {state:'error', code:'stream_forbidden', error:'HTTP 403'} : {ok:true};
    }}},
  });
  vm.runInContext(content.slice(0, content.indexOf('  // Only one copy of this script')) + `
    currentId = 'sample12345';
    settings.quality = 720;
    info = {};
    overlay = {video:{pause(){}, load(){}, removeAttribute(){}}, controls:{setStoryboard(){},refreshTimeline(){}}};
    h = buildToolbar = setStatus = () => {};
    button = (label, click) => ({ label, click });
    showError = (title, detail, ...buttons) => { errors.push(detail); globalThis.choices = buttons; };
    globalThis.run = () => playViaHelper(currentId, 42);
    globalThis.quality = () => settings.quality;
  })();`, ctx);
  await ctx.run();
  assert.deepEqual(calls, [
    ['/prepare','720','42'], ['/release',null,null],
    ['/prepare','480','42'], ['/release',null,null],
  ]);
  assert.deepEqual(errors, ['HTTP 403']);
  assert.equal(ctx.quality(), 720);
  assert.deepEqual(Array.from(ctx.choices, b => b.label), ['Retry', 'Load from beginning']);
  await ctx.choices[1].click();
  assert.deepEqual(calls.slice(4), [
    ['/prepare','720','0'], ['/release',null,null],
    ['/prepare','480','0'], ['/release',null,null],
  ]);
  assert.deepEqual(Array.from(ctx.choices, b => b.label), ['Retry']);
});

test('watch page waits through cold startup and resumes when the first segment appears', async () => {
  const content = readFileSync(join(__dirname, '../extension/content.js'), 'utf8');
  const requests = [];
  const timers = [];
  const playback = [];
  const messages = [];
  const mediaUrl = 'http://127.0.0.1:54321/media/fixture/index.m3u8';
  const replies = [
    Error('background unavailable'), {state: 'offline'}, {state: 'downloading'},
    {state: 'offline'}, {state: 'none'}, {state: 'downloading', duration: 1139},
    {state: 'downloading', mediaUrl, preparedThrough: 470}, {state: 'ready', mediaUrl},
  ];
  const ctx = vm.createContext({
    URLSearchParams, crypto, clearTimeout, messages, playback,
    setTimeout: (callback, ms) => { timers.push({ callback, ms }); return timers.length; },
    browser: { runtime: { sendMessage: async ({path}) => {
      requests.push(new URL(path, 'http://localhost'));
      const reply = replies.shift();
      if (reply instanceof Error) throw reply;
      return reply;
    } } },
  });
  vm.runInContext(content.slice(0, content.indexOf('  // Only one copy of this script')) + `
    currentId = 'sample12345';
    info = {};
    overlay = {
      video: {
        paused: true, readyState: 0, currentTime: 0, pause() {}, load() {}, removeAttribute() {},
        addEventListener() {}, canPlayType() { return 'probably'; },
        async play() { playback.push(this.src); this.paused = false; },
      },
      controls: {setStoryboard() {}, refreshTimeline() {}},
    };
    h = (tag, props, text) => text;
    buildToolbar = showVideo = preferredCaption = () => {};
    setStatus = message => messages.push(message);
    startTimeFromUrl = () => 433;
    globalThis.start = () => playViaHelper(currentId);
    globalThis.leave = () => { currentId = null; };
  })();`, ctx);

  await ctx.start();
  const delays = [];
  while (replies.length) {
    assert.equal(timers.length, 1);
    const timer = timers.shift();
    delays.push(timer.ms);
    await timer.callback();
  }
  assert.deepEqual(requests.map(url => url.pathname), [
    '/prepare', '/prepare', '/prepare', '/status', '/status', '/prepare', '/status', '/status',
  ]);
  assert.equal(new Set(requests.map(url => url.searchParams.get('session'))).size, 1);
  assert.ok(requests.filter(url => url.pathname === '/prepare').every(url => url.searchParams.get('start') === '433'));
  assert.deepEqual(delays.slice(0, 2), [500, 1000]);
  assert.ok(messages.includes('Waiting for first video segment…'));
  assert.deepEqual(playback, [mediaUrl]);
  ctx.leave();
  await timers.shift().callback();
  assert.equal(requests.length, 8);
  assert.equal(timers.length, 0);
});

test('distant seeks delete the prior download before starting only the latest timestamp', async () => {
  const content = readFileSync(join(__dirname, '../extension/content.js'), 'utf8');
  const calls = [];
  const played = [];
  let finishRelease;
  const app = vm.createContext({
    URLSearchParams, crypto, played, setTimeout(fn, ms) { if (ms === 250) setImmediate(fn); }, clearTimeout() {},
    browser: { runtime: { sendMessage: async ({path}) => {
      const url = new URL(path, 'http://localhost');
      calls.push(url);
      if (url.pathname === '/release') return new Promise(resolve => { finishRelease = resolve; });
      if (url.pathname === '/status') return {state:'downloading'};
      return {state: 'downloading', mediaUrl: 'fixture.m3u8', duration: 300, preparedThrough: 2};
    } } },
  });
  vm.runInContext(content.slice(0, content.indexOf('  // Only one copy of this script')) + `
    currentId = 'sample12345'; info = { durationSec: 300 };
    overlay = {video: {paused:true, seekable:{length:0}, pause(){}, load(){}, removeAttribute(){},
      canPlayType(){return 'probably';}}, controls:{setStoryboard(){}, refreshTimeline(){}}};
    buildToolbar = setStatus = h = preferredCaption = showVideo = savePosition = () => {};
    resumeAt = (local, paused) => played.push([local, paused, overlay.helperOffset]);
    globalThis.start = () => playViaHelper(currentId, 211);
    globalThis.seek = seekPlayer;
  })();`, app);
  await app.start();
  const first = app.seek(245);
  const second = app.seek(255.5);
  await new Promise(setImmediate);
  assert.deepEqual(calls.map(u => u.pathname), ['/prepare', '/status', '/release']);
  assert.equal(calls[1].searchParams.get('at'), '255500');
  assert.equal(calls[0].searchParams.get('session'), calls[2].searchParams.get('session'));
  finishRelease({ok:true});
  await Promise.all([first, second]);
  assert.deepEqual(calls.map(u => u.searchParams.get('start')), ['211', null, null, '255']);
  assert.notEqual(calls[0].searchParams.get('session'), calls[3].searchParams.get('session'));
  assert.deepEqual(played.map(p => Array.from(p)), [[0, false, 211], [0.5, true, 255]]);
});

test('startup nudges stalled video once inside its buffer and leaves presenting video alone', () => {
  const content = readFileSync(join(__dirname, '../extension/content.js'), 'utf8');
  const watcher = content.slice(content.indexOf('  function watchFirstFrames('), content.indexOf('  // Request playback immediately'));
  const ctx = vm.createContext({document: {hidden:false}});
  vm.runInContext(watcher, ctx);
  function fixture() {
    let onFrame, onTime;
    const video = {
      readyState: 2, currentTime: 0, paused: false, seeking: false,
      buffered: {length: 1, start: () => 0, end: () => 5},
      requestVideoFrameCallback(fn) { onFrame = fn; return 1; },
      cancelVideoFrameCallback() { onFrame = null; },
      addEventListener(_, fn) { onTime = fn; },
      removeEventListener() { onTime = null; },
    };
    ctx.watchFirstFrames({video});
    return {
      frame(t) { onFrame?.(0, {mediaTime: t}); },
      advance(t) { video.currentTime = t; onTime?.(); return video.currentTime; },
    };
  }
  const stalled = fixture();
  stalled.frame(0);
  stalled.advance(0.2);
  assert.equal(stalled.advance(1.2), 1.25);
  assert.equal(stalled.advance(3), 3);
  const playing = fixture();
  playing.frame(0); playing.frame(0.04);
  playing.advance(0.2);
  assert.equal(playing.advance(1.2), 1.2);
});
