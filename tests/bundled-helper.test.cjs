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
  await Promise.all([request('/ping'), request('/prepare?session=11111111-1111-4111-8111-111111111111&v=sample12345&height=720&lang=en')]);
  assert.equal(starts, 1);
  assert.deepEqual(paths, ['http://127.0.0.1:50001/ping', 'http://127.0.0.1:50001/prepare?session=11111111-1111-4111-8111-111111111111&v=sample12345&height=720&lang=en']);
});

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

test('growing HLS uses the movie duration and seeks in the original video timeline', () => {
  const content = readFileSync(join(__dirname, '../extension/content.js'), 'utf8');
  const timeline = content.slice(content.indexOf('  function playerPosition()'), content.indexOf('  function buildOverlay()'));
  const video = { duration: 4, currentTime: 9, seekable: { length: 1, start: () => 0, end: () => 12 } };
  const overlay = { helperMode: true, video, helperOffset: 0 };
  const restarts = [];
  const app = vm.createContext({ overlay, info: { durationSec: 342 }, currentId: 'sample12345', playViaHelper: (...args) => restarts.push(args) });
  vm.runInContext(timeline, app);
  assert.equal(app.playerDuration(), 342);
  assert.equal(app.playerPosition(), 9);
  app.seekPlayer(7);
  assert.equal(video.currentTime, 7);
  app.seekPlayer(240);
  assert.deepEqual(restarts, [['sample12345', 240]]);
  overlay.helperOffset = 240;
  video.currentTime = 3;
  assert.equal(app.playerPosition(), 243);
  assert.equal(app.playerDuration(), 342);
  app.seekPlayer(246);
  assert.equal(video.currentTime, 6);
  app.seekPlayer(0);
  assert.deepEqual(restarts[1], ['sample12345', 0]);
});

test('tab closure releases a prepare request even if native startup was still pending', async () => {
  let closed, finish;
  const calls = [];
  const waiting = new Promise((resolve) => { finish = resolve; });
  const context = vm.createContext({
    AbortSignal, URLSearchParams,
    fetch: async (url) => {
      calls.push(new URL(url).pathname);
      if (calls.length === 1) await waiting;
      return { ok: true, json: async () => ({}) };
    },
    browser: {
      tabs: { onRemoved: { addListener(fn) { closed = fn; } } },
      runtime: {
        getURL: () => 'safari-web-extension://test/',
        onMessage: { addListener() {} },
        sendNativeMessage: async () => ({ port: 50301, token: 'f'.repeat(64) }),
      },
    },
  });
  vm.runInContext(background, context);
  const start = context.sessionRequest('/prepare?session=11111111-1111-4111-8111-111111111111&v=sample12345&height=480&lang=&start=123', 42);
  closed(42);
  await Promise.resolve();
  finish();
  await start;
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ['/prepare', '/release']);
});
