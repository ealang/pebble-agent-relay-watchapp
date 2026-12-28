// Run after pebble build. Test the bundled Clay and stream handlers together.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const bundle = fs.readFileSync(require.resolve('../build/pebble-js-app.js'), 'utf8');
const local = 'http://127.0.0.1:8911/index';

function phone(storage = {}) {
  const events = {};
  const messages = [];
  const sockets = [];
  const timers = new Map();
  let session = 100000;
  const command = (cmd, id = session, starts) =>
    emit('appmessage', { payload: { STREAM_CMD: cmd, STREAM_SESSION: id, STREAM_STARTS: starts } });
  function begin() {
    command(3, ++session);
    return sockets.at(-1);
  }
  const emit = (name, data) => events[name].forEach(fn => fn(data));
  vm.runInNewContext(bundle, {
    localStorage: {
      getItem(key) { return storage[key] ?? null; },
      setItem(key, value) { storage[key] = value; },
      removeItem(key) { delete storage[key]; },
    },
    Pebble: {
      getAccountToken: () => '',
      getWatchToken: () => '',
      addEventListener(name, fn) { (events[name] ??= []).push(fn); },
      sendAppMessage(payload, ack, nack) { messages.push({ ...payload, ack, nack }); },
    },
    WebSocket: class {
      constructor(url) { this.url = url; this.sent = []; sockets.push(this); }
      send(data) { this.sent.push(JSON.parse(data)); }
      receive(message) { this.onmessage({ data: JSON.stringify(message) }); }
      close() { this.closed = true; }
    },
    setTimeout(fn, ms) { timers.set(fn, ms); return fn; },
    clearTimeout(fn) { timers.delete(fn); },
    setInterval() {}, clearInterval() {},
  });
  emit('ready');
  return {
    emit, messages, sockets, command, begin,
    pendingTimeouts() { return [...timers.values()]; },
    fireTimer(ms) {
      const fn = [...timers.keys()].find(fn => timers.get(fn) === ms);
      assert.ok(fn, 'expected timer ' + ms);
      timers.delete(fn);
      fn();
    },
    save(url, header) {
      const settings = { WEBHOOK_URL: { value: url }, WEBHOOK_TOKEN: { value: header } };
      emit('webviewclosed', { response: encodeURIComponent(JSON.stringify(settings)) });
    },
    start() {
      emit('audiostreamstart');
      const socket = begin();
      socket.onopen();
      socket.receive({ type: 'ready', version: 2 });
      return socket;
    },
  };
}

test('old port and token migrate to the copy fields without exposing settings to the watch', () => {
  for (const storage of [
    { stream_port: '9123', stream_token: 'demo' },
    { 'clay-settings': JSON.stringify({ STREAM_PORT: 9123, STREAM_TOKEN: 'demo', REVIEW_DELAY: 2 }) },
  ]) {
    const app = phone(storage);
    assert.deepEqual(JSON.parse(storage['clay-settings']), {
      WEBHOOK_URL: 'http://127.0.0.1:9123', WEBHOOK_TOKEN: 'Bearer demo',
    });
    assert.equal(storage.stream_token, undefined);
    const socket = app.start();
    assert.equal(socket.url, 'ws://127.0.0.1:9123/stream');
    assert.equal(socket.sent[0].token, 'demo');
    assert.equal(app.messages.length, 0);
  }
});

test('base addresses and Android webhook URLs normalize to the same local server', () => {
  const base = 'http://127.0.0.1:8911';
  for (const url of [base, base + '/', local, local + '/', '  http://localhost:8911/index  ']) {
    const storage = {};
    const app = phone(storage);
    app.save(url, 'Bearer demo');
    assert.equal(JSON.parse(storage['clay-settings']).WEBHOOK_URL, base);
    const socket = phone(storage).start();
    assert.equal(socket.url, 'ws://127.0.0.1:8911/stream');
    assert.equal(socket.sent[0].token, 'demo');
  }
});

test('existing webhook settings keep the custom port and header on upgrade', () => {
  const storage = { 'clay-settings': JSON.stringify({
    WEBHOOK_URL: 'http://127.0.0.1:9021/index', WEBHOOK_TOKEN: 'Bearer demo',
  }) };
  const app = phone(storage);
  assert.deepEqual(JSON.parse(storage['clay-settings']), {
    WEBHOOK_URL: 'http://127.0.0.1:9021', WEBHOOK_TOKEN: 'Bearer demo',
  });
  assert.equal(app.start().url, 'ws://127.0.0.1:9021/stream');
  assert.equal(app.messages.length, 0);
});

test('saved header survives reopening and URL edits; clearing it stays cleared', () => {
  for (const input of ['demo', 'Bearer demo', '  bearer  demo ']) {
    const storage = {};
    const app = phone(storage);
    app.save(local, input);
    const saved = JSON.parse(storage['clay-settings']);
    assert.equal(saved.WEBHOOK_TOKEN, 'Bearer demo');
    app.save('http://127.0.0.1:9555/index', saved.WEBHOOK_TOKEN);
    const reopened = phone(storage);
    const socket = reopened.start();
    assert.equal(socket.url, 'ws://127.0.0.1:9555/stream');
    assert.equal(socket.sent[0].token, 'demo');
    reopened.save(local, '');
    const cleared = phone(storage);
    cleared.begin();
    assert.match(cleared.messages[0].STREAM_ERROR, /bearer header/);
    assert.equal(cleared.sockets.length, 0);
  }
});

test('invalid or remote URLs never get audio or the bearer token', () => {
  for (const url of ['', 'https://example.invalid/index', 'http://example.invalid:8911',
    'http://127.0.0.1:8911@other.invalid', 'http://127.0.0.1:0', local + 'x', 'http://127.0.0.1:65536/index']) {
    const app = phone();
    app.save(url, 'Bearer demo');
    app.begin();
    assert.match(app.messages[0].STREAM_ERROR, /server URL/);
    assert.equal(app.sockets.length, 0);
  }
});

test('record again starts at zero and ignores a late acknowledgment from the first send', () => {
  const app = phone();
  app.save(local, 'Bearer demo');
  const first = app.start();
  first.receive({ type: 'delta', text: 'first' });
  app.messages.shift().ack();
  app.emit('audiostreamstop');
  app.command(1);
  assert.equal(first.sent.at(-1).type, 'end');
  first.receive({ type: 'done', heard: true });
  assert.equal(first.closed, true);
  const done = app.messages.shift();
  assert.equal(done.STREAM_DONE, 1);
  const second = app.start();
  second.receive({ type: 'delta', text: 'another' });
  done.ack();
  first.receive({ type: 'delta', text: 'stale' });
  second.receive({ type: 'delta', text: ' message' });
  const piece = app.messages.shift();
  assert.equal(piece.STREAM_APPEND, 'another');
  assert.equal(piece.STREAM_OFFSET, 0);
  piece.ack();
  assert.equal(app.messages.shift().STREAM_OFFSET, 7);
  app.command(2);
  assert.equal(second.sent.at(-1).type, 'cancel');
  assert.equal(second.closed, true);
  assert.equal(app.messages.length, 0);
});

test('offline recording keeps streaming, including after a focus interruption', () => {
  const app = phone();
  app.save(local, 'Bearer demo');
  const socket = app.start();
  socket.receive({ type: 'transcription_unavailable' });
  const notice = app.messages.shift();
  assert.equal(notice.STREAM_OFFLINE, 1);
  notice.ack();
  app.emit('audiostream', { data: 'AQI=' });
  app.emit('audiostreamstop');
  assert.equal(socket.sent.at(-1).type, 'audio');
  app.emit('audiostreamstart');
  app.emit('audiostream', { data: 'AwQ=' });
  socket.receive({ type: 'transcription_unavailable' });
  socket.receive({ type: 'delta', text: 'stale' });
  assert.equal(app.messages.length, 0);
  app.emit('audiostreamstop');
  app.command(1);
  assert.equal(app.sockets.length, 1);
  assert.deepEqual(socket.sent.slice(1), [
    { type: 'audio', data: 'AQI=' }, { type: 'audio', data: 'AwQ=' }, { type: 'end' },
  ]);
  socket.receive({ type: 'done', heard: true, deferred: true });
  assert.equal(socket.closed, true);
  const result = app.messages.shift();
  assert.equal(result.STREAM_DONE, 2);
  result.ack();
  const next = app.start();
  next.receive({ type: 'delta', text: 'new' });
  assert.equal(app.messages[0].STREAM_APPEND, 'new');
  assert.equal(app.messages[0].STREAM_OFFSET, 0);
});

test('cancel discards an offline session and ignores late acknowledgments', () => {
  const app = phone();
  app.save(local, 'Bearer demo');
  const socket = app.start();
  socket.receive({ type: 'transcription_unavailable' });
  const notice = app.messages.shift();
  app.command(2);
  assert.equal(socket.sent.at(-1).type, 'cancel');
  assert.equal(socket.closed, true);
  const next = app.start();
  notice.ack();
  socket.receive({ type: 'done', heard: true, deferred: true });
  next.receive({ type: 'delta', text: 'fresh' });
  assert.equal(app.messages.length, 1);
  assert.equal(app.messages[0].STREAM_APPEND, 'fresh');
});

test('Select waits for trailing microphone audio before submitting live or deferred', () => {
  for (const deferred of [false, true]) {
    const app = phone();
    app.save(local, 'Bearer demo');
    const socket = app.start();
    if (deferred) {
      socket.receive({ type: 'transcription_unavailable' });
      const notice = app.messages.shift();
      assert.equal(notice.STREAM_SESSION, 100001);
      notice.ack();
    }
    app.emit('audiostream', { data: 'AQI=' });
    app.command(1);
    app.emit('audiostream', { data: 'AwQ=' });
    assert.equal(socket.sent.at(-1).type, 'audio');
    app.emit('audiostreamstop');
    app.command(1);
    app.emit('audiostreamstop');
    app.emit('audiostream', { data: 'BQY=' });
    assert.deepEqual(socket.sent.slice(1), [
      { type: 'audio', data: 'AQI=' }, { type: 'audio', data: 'AwQ=' }, { type: 'end' },
    ]);
    socket.receive({ type: 'done', heard: true, deferred });
    assert.equal(app.messages[0].STREAM_SESSION, 100001);
    assert.equal(app.messages[0].STREAM_DONE, deferred ? 2 : 1);
  }
});

test('early audio, late server ready and quick Select preserve ordering', () => {
  for (const stopFirst of [false, true]) {
    const app = phone();
    app.save(local, 'Bearer demo');
    app.emit('audiostreamstart');
    app.emit('audiostream', { data: 'AQI=' });
    if (stopFirst) app.emit('audiostreamstop');
    const socket = app.begin();
    socket.onopen();
    app.command(1);
    if (!stopFirst) app.emit('audiostreamstop');
    assert.equal(socket.sent.length, 1);
    socket.receive({ type: 'ready', version: 2 });
    assert.deepEqual(socket.sent.slice(1), [{ type: 'audio', data: 'AQI=' }, { type: 'end' }]);
  }
});

test('Select overtaking resumed audio waits for every stream, live and offline', () => {
  for (const deferred of [false, true]) {
    const app = phone();
    app.save(local, 'Bearer demo');
    const socket = app.start();
    if (deferred) socket.receive({ type: 'transcription_unavailable' });
    app.emit('audiostream', { data: 'AQI=' });
    app.emit('audiostreamstop');
    app.command(1, undefined, 3);
    for (const data of ['AwQ=', 'BQY=']) {
      assert.equal(socket.sent.at(-1).type, 'audio');
      app.emit('audiostreamstart');
      app.emit('audiostream', { data });
      assert.equal(socket.sent.at(-1).type, 'audio');
      app.emit('audiostreamstop');
    }
    assert.deepEqual(socket.sent.slice(1), [
      { type: 'audio', data: 'AQI=' }, { type: 'audio', data: 'AwQ=' },
      { type: 'audio', data: 'BQY=' }, { type: 'end' },
    ]);
  }
});

test('a missing resume cancels rather than counting a previous recording', () => {
  const app = phone();
  app.save(local, 'Bearer demo');
  const first = app.start();
  app.emit('audiostreamstop');
  app.command(1, undefined, 1);
  first.receive({ type: 'done', heard: false });
  app.messages.shift().ack();

  const socket = app.start();
  app.emit('audiostreamstop');
  app.command(1, undefined, 2);
  app.fireTimer(5000);
  assert.deepEqual(socket.sent.slice(1), [{ type: 'cancel' }]);
  assert.match(app.messages[0].STREAM_ERROR, /Not sent/);
});

test('a missing stop cancels with a tagged error instead of sending partial audio', () => {
  const app = phone();
  app.save(local, 'Bearer demo');
  const socket = app.start();
  app.command(1);
  app.emit('audiostream', { data: 'AQI=' });
  app.fireTimer(5000);
  assert.equal(socket.closed, true);
  assert.deepEqual(socket.sent.slice(1), [{ type: 'audio', data: 'AQI=' }, { type: 'cancel' }]);
  assert.equal(app.messages[0].STREAM_SESSION, 100001);
  assert.match(app.messages[0].STREAM_ERROR, /Not sent/);
  app.emit('audiostreamstop');
  assert.equal(socket.sent.at(-1).type, 'cancel');
});

test('stale commands and retries cannot affect a second recording', () => {
  const app = phone();
  app.save(local, 'Bearer demo');
  const first = app.start();
  first.receive({ type: 'delta', text: 'first' });
  const preview = app.messages.shift();
  assert.equal(preview.STREAM_SESSION, 100001);
  preview.nack();
  app.command(1);
  app.command(2);
  app.emit('audiostreamstop');
  const second = app.begin();
  app.emit('audiostreamstart');
  second.onopen();
  second.receive({ type: 'ready', version: 2 });
  app.fireTimer(500);
  for (const cmd of [3, 1, 2]) app.command(cmd, 100001);
  app.command(3);
  app.emit('appmessage', { payload: { STREAM_CMD: 1 } });
  app.emit('audiostreamstop');
  assert.equal(app.sockets.length, 2);
  assert.equal(app.messages.length, 0);
  assert.equal(second.sent.at(-1).type, 'hello');
  second.receive({ type: 'delta', text: 'second' });
  assert.equal(app.messages[0].STREAM_SESSION, 100002);
  assert.equal(app.messages[0].STREAM_APPEND, 'second');
  app.command(1);
  assert.equal(second.sent.at(-1).type, 'end');
});

test('startup queue overflow never sends a truncated recording', () => {
  for (const beforeStart of [false, true]) {
    const app = phone();
    app.save(local, 'Bearer demo');
    app.emit('audiostreamstart');
    if (!beforeStart) app.begin().onopen();
    for (let i = 0; i < 101; i++) app.emit('audiostream', { data: 'AQI=' });
    if (beforeStart) app.begin();
    app.emit('audiostreamstop');
    app.command(1);
    assert.equal(app.messages[0].STREAM_SESSION, 100001);
    assert.match(app.messages[0].STREAM_ERROR, /Not sent/);
    assert.ok(app.sockets.every(s => s.closed && s.sent.every(m => m.type === 'hello')));
  }
});

test('stop clears the drain deadline even when the server is still starting', () => {
  const app = phone();
  app.save(local, 'Bearer demo');
  const socket = app.begin();
  socket.onopen();
  app.emit('audiostreamstart');
  app.command(1);
  app.emit('audiostreamstop');
  app.fireTimer(15000);
  assert.equal(socket.closed, true);
  assert.match(app.messages[0].STREAM_ERROR, /No answer/);
});

test('recording and notification pauses have no inactivity deadline', () => {
  for (const offline of [false, true]) {
    const app = phone();
    app.save(local, 'Bearer demo');
    const socket = app.start();
    if (offline) {
      socket.receive({ type: 'transcription_unavailable' });
      app.messages.shift().ack();
    }
    assert.deepEqual(app.pendingTimeouts(), []);
    app.emit('audiostream', { data: 'AQI=' });
    assert.deepEqual(app.pendingTimeouts(), []);
    app.emit('audiostreamstop');
    assert.deepEqual(app.pendingTimeouts(), []);
    app.emit('audiostreamstart');
    assert.deepEqual(app.pendingTimeouts(), []);
    app.emit('audiostream', { data: 'AwQ=' });
    app.emit('audiostreamstop');
    app.command(1);
    assert.deepEqual(socket.sent.slice(1), [
      { type: 'audio', data: 'AQI=' }, { type: 'audio', data: 'AwQ=' }, { type: 'end' },
    ]);
    assert.deepEqual(app.pendingTimeouts(), [15000]);
    socket.receive({ type: 'done', heard: true, deferred: offline });
    assert.deepEqual(app.pendingTimeouts(), []);
    assert.equal(app.messages[0].STREAM_DONE, offline ? 2 : 1);
  }
});

test('a missing phone handshake still times out', () => {
  const app = phone();
  app.save(local, 'Bearer demo');
  const socket = app.begin();
  socket.onopen();
  app.fireTimer(15000);
  assert.equal(socket.closed, true);
  assert.match(app.messages[0].STREAM_ERROR, /No answer/);
});
