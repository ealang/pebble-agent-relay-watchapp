// Run after pebble build. Exercise the packaged JavaScript, including Clay.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { test } = require('node:test');
const vm = require('node:vm');
const bundle = fs.readFileSync(require.resolve('../build/pebble-js-app.js'), 'utf8');

function phone(storage = {}) {
  const events = {};
  const messages = [];
  const requests = [];
  const emit = (name, data) => events[name].forEach(fn => fn(data));
  vm.runInNewContext(bundle, {
    localStorage: {
      getItem(key) { return storage[key] ?? null; },
      setItem(key, value) { storage[key] = value; },
    },
    Pebble: {
      getAccountToken: () => '',
      getWatchToken: () => '',
      addEventListener(name, fn) { (events[name] ??= []).push(fn); },
      sendAppMessage(message) { messages.push({ ...message }); },
    },
    XMLHttpRequest: class {
      open(method, url) { this.method = method; this.url = url; this.headers = {}; }
      setRequestHeader(key, value) { this.headers[key] = value; }
      send(body) { this.body = body; requests.push(this); }
      reply(status) { this.status = status; this.onload(); }
    },
  });
  emit('ready');
  return {
    requests, messages,
    save(url, token = '', delay = '2', sent = true) {
      const settings = {
        WEBHOOK_URL: { value: url }, WEBHOOK_TOKEN: { value: token },
        REVIEW_DELAY: { value: delay }, SENT_SCREEN: { value: sent },
      };
      emit('webviewclosed', { response: encodeURIComponent(JSON.stringify(settings)) });
    },
    dictate(text, stamp = 123) {
      emit('appmessage', { payload: { TRANSCRIPT: text, RECORDED_AT: stamp } });
    },
  };
}

const local = 'http://127.0.0.1:8911/index';
const remote = 'https://example.invalid/receive';

test('Clay persists the destination but sends only review settings to the watch', () => {
  const storage = {};
  const first = phone(storage);
  first.save(local, 'test', '255', false);
  const second = phone(storage);
  for (const app of [first, second]) {
    assert.deepEqual(app.messages, [{ REVIEW_DELAY: 255, SENT_SCREEN: 0 }]);
  }
  second.dictate('café & tea + 10%');
  const [request] = second.requests;
  assert.equal(request.method, 'POST');
  assert.equal(request.url, local);
  assert.equal(request.headers.Authorization, 'Bearer test');
  assert.equal(request.headers['Content-Type'], 'application/x-www-form-urlencoded');
  assert.deepEqual(Object.fromEntries(new URLSearchParams(request.body)), {
    transcription: 'café & tea + 10%', recordedAt: '123000', client: 'pebble-watch',
  });
  assert.equal(second.messages.length, 1);
  request.reply(200);
  assert.deepEqual(second.messages.at(-1), { SEND_STAMP: 123 });
});

test('paste the Android header, save, restart and send without a second Bearer prefix', () => {
  for (const input of ['Bearer demo', '  bearer   demo  ', 'demo']) {
    const storage = {};
    phone(storage).save(local, input);
    const app = phone(storage);
    assert.equal(JSON.parse(storage['clay-settings']).WEBHOOK_TOKEN, 'Bearer demo');
    app.dictate('test');
    assert.equal(app.requests[0].headers.Authorization, 'Bearer demo');
  }
});

test('an older stored token is upgraded, and clearing the field stays cleared', () => {
  const storage = { 'clay-settings': JSON.stringify({ WEBHOOK_URL: local, WEBHOOK_TOKEN: 'demo' }) };
  const app = phone(storage);
  app.dictate('first');
  assert.equal(app.requests[0].headers.Authorization, 'Bearer demo');
  app.save(local, '');
  const reopened = phone(storage);
  reopened.dictate('second');
  assert.equal(reopened.requests[0].headers.Authorization, undefined);
});

test('an HTTPS webhook without authentication accepts any 2xx reply', () => {
  const app = phone();
  app.save(remote);
  app.dictate('first');
  assert.equal(app.requests[0].url, remote);
  assert.equal(app.requests[0].headers.Authorization, undefined);
  app.requests[0].reply(204);
  assert.deepEqual(app.messages.at(-1), { SEND_STAMP: 123 });
});

test('a repeated stamp during or after a successful POST does not send twice', () => {
  const app = phone();
  app.save(local, 'test');
  app.dictate('first');
  app.dictate('first');
  app.requests[0].reply(200);
  app.dictate('first');
  assert.equal(app.requests.length, 1);
  assert.deepEqual(app.messages.slice(1), [{ SEND_STAMP: 123 }, { SEND_STAMP: 123 }]);
  app.dictate('second', 234);
  assert.equal(app.requests.length, 2);
});

test('errors allow retry and stale callbacks cannot complete the new request', () => {
  const app = phone();
  app.save(remote);
  for (const reason of [401, 500, 'ontimeout', 'onerror']) {
    app.dictate('retry');
    const request = app.requests.at(-1);
    if (typeof reason === 'number') request.reply(reason);
    else request[reason]();
    assert.equal(app.messages.at(-1).SEND_STAMP, 123);
    assert.ok(app.messages.at(-1).SEND_ERROR);
  }
  app.dictate('retry');
  assert.equal(app.requests.length, 5);
  app.requests[3].reply(200);
  assert.equal(app.messages.length, 5);
  app.requests[4].reply(202);
  assert.deepEqual(app.messages.at(-1), { SEND_STAMP: 123 });
});

test('missing settings or a nonlocal HTTP URL never starts a request', () => {
  const app = phone();
  app.dictate('test');
  assert.match(app.messages.at(-1).SEND_ERROR, /settings/);
  for (const url of ['http://example.invalid/', 'http://localhost.example.invalid/', 'file:///tmp']) {
    app.save(url, 'test');
    app.dictate('test');
    assert.match(app.messages.at(-1).SEND_ERROR, /HTTPS/);
  }
  assert.equal(app.requests.length, 0);
});
