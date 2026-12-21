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
    setTimeout() {}, clearTimeout() {}, setInterval() {}, clearInterval() {},
  });
  emit('ready');
  return {
    emit, messages, sockets,
    save(url, header) {
      const settings = { WEBHOOK_URL: { value: url }, WEBHOOK_TOKEN: { value: header } };
      emit('webviewclosed', { response: encodeURIComponent(JSON.stringify(settings)) });
    },
    start() {
      emit('audiostreamstart');
      const socket = sockets.at(-1);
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
    cleared.emit('audiostreamstart');
    assert.match(cleared.messages[0].STREAM_ERROR, /bearer header/);
    assert.equal(cleared.sockets.length, 0);
  }
});

test('invalid or remote URLs never get audio or the bearer token', () => {
  for (const url of ['', 'https://example.invalid/index', 'http://example.invalid:8911',
    'http://127.0.0.1:8911@other.invalid', 'http://127.0.0.1:0', local + 'x', 'http://127.0.0.1:65536/index']) {
    const app = phone();
    app.save(url, 'Bearer demo');
    app.emit('audiostreamstart');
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
  app.emit('appmessage', { payload: { STREAM_CMD: 1 } });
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
  app.emit('appmessage', { payload: { STREAM_CMD: 2 } });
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
  app.emit('audiostreamstart');
  app.emit('audiostream', { data: 'AwQ=' });
  socket.receive({ type: 'transcription_unavailable' });
  socket.receive({ type: 'delta', text: 'stale' });
  assert.equal(app.messages.length, 0);
  app.emit('appmessage', { payload: { STREAM_CMD: 1 } });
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
  app.emit('appmessage', { payload: { STREAM_CMD: 2 } });
  assert.equal(socket.sent.at(-1).type, 'cancel');
  assert.equal(socket.closed, true);
  const next = app.start();
  notice.ack();
  socket.receive({ type: 'done', heard: true, deferred: true });
  next.receive({ type: 'delta', text: 'fresh' });
  assert.equal(app.messages.length, 1);
  assert.equal(app.messages[0].STREAM_APPEND, 'fresh');
});
