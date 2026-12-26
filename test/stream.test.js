// Run with node --test. Simulate the companion socket and Pebble acknowledgements.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require.resolve('../src/pkjs/stream'), 'utf8');

function recording(version = 2) {
  const handlers = {};
  const messages = [];
  const retries = [];
  let socket;
  const stream = {};
  vm.runInNewContext(source, {
    module: stream,
    Pebble: {
      addEventListener(name, handler) { handlers[name] = handler; },
      sendAppMessage(payload, ack, nack) { messages.push({ ...payload, ack, nack }); },
    },
    WebSocket: class {
      constructor() { socket = this; }
      send(data) { this.last = JSON.parse(data); }
      close() {}
    },
    setTimeout(fn, ms) { if (ms === 500) retries.push(fn); },
    clearTimeout() {}, setInterval() {}, clearInterval() {},
  });
  function receive(message) { socket.onmessage({ data: JSON.stringify(message) }); }
  stream.exports.configure('http://127.0.0.1:8911/index', 'demo');
  handlers.audiostreamstart();
  handlers.appmessage({ payload: { STREAM_CMD: 3, STREAM_SESSION: 101 } });
  socket.onopen();
  assert.equal(socket.last.version, 2);
  receive({ type: 'ready', version });
  return {
    messages, receive,
    delta(text) { receive({ type: 'delta', text }); },
    retry() { retries.shift()(); },
    done(heard, deferred) {
      handlers.audiostreamstop();
      handlers.appmessage({ payload: { STREAM_CMD: 1, STREAM_SESSION: 101 } });
      assert.equal(socket.last.type, 'end');
      receive({ type: 'done', heard, deferred });
    },
  };
}

test('a lost acknowledgement retries from the same byte, even with new words', () => {
  const { delta, messages, retry } = recording();
  delta('café');
  delta(' ');
  assert.equal(messages.length, 1);
  const first = messages.shift();
  assert.equal(first.STREAM_OFFSET, 0);
  assert.equal(first.STREAM_APPEND, 'café');
  first.nack();
  retry();
  const again = messages.shift();
  assert.equal(again.STREAM_OFFSET, 0);
  assert.equal(again.STREAM_APPEND, 'café ');
  again.ack();
  delta('au lait');
  assert.equal(messages[0].STREAM_OFFSET, 6);
  assert.equal(messages[0].STREAM_APPEND, 'au lait');
});

test('long previews never split a character or reset the byte offset', () => {
  const { delta, messages } = recording();
  const text = 'a'.repeat(239) + '🌍 café 你好 '.repeat(500);
  delta(text);
  let preview = '';
  while (messages.length) {
    assert.equal(messages.length, 1);
    const piece = messages.shift();
    assert.equal(piece.STREAM_OFFSET, Buffer.byteLength(preview));
    assert.ok(Buffer.byteLength(piece.STREAM_APPEND) <= 240);
    preview += Buffer.from(piece.STREAM_APPEND).toString();
    piece.ack();
  }
  assert.equal(preview, text);
});

test('a stalled watch keeps the in-flight prefix and newest preview on retry', () => {
  const { delta, messages, retry, done } = recording();
  delta('café');
  const first = messages.shift();
  delta('x'.repeat(10000) + '🌍' + 'y'.repeat(1796) + 'end');
  first.nack();
  retry();
  done(true);
  let preview = '';
  while (messages[0].STREAM_APPEND) {
    const piece = messages.shift();
    assert.equal(piece.STREAM_OFFSET, Buffer.byteLength(preview));
    preview += piece.STREAM_APPEND;
    piece.ack();
  }
  assert.ok(preview.startsWith(first.STREAM_APPEND));
  assert.ok(preview.length < 2100);
  assert.ok(preview.endsWith(' ... ' + 'y'.repeat(1796) + 'end'));
  assert.equal(messages.shift().STREAM_DONE, 1);
});

test('Sent follows the last preview words; silence skips pending text', () => {
  for (const heard of [true, false]) {
    const { delta, done, messages } = recording();
    delta('one');
    delta(' two');
    done(heard);
    messages.shift().ack();
    if (heard) {
      const last = messages.shift();
      assert.equal(last.STREAM_APPEND, ' two');
      assert.equal(last.STREAM_OFFSET, 3);
      last.ack();
    }
    const result = messages.shift();
    assert.equal(result.STREAM_DONE, heard ? 1 : 0);
    result.ack();
    assert.equal(messages.length, 0);
  }
});

test('an older companion is rejected before streaming audio', () => {
  assert.match(recording(1).messages[0].STREAM_ERROR, /Update the phone app/);
});

test('failed preview delivery cannot hold the Sent result hostage', () => {
  const { delta, done, messages, retry } = recording();
  delta('last');
  done(true);
  messages.shift().nack();
  retry();
  assert.equal(messages.shift().STREAM_DONE, 1);
});

test('offline notice follows an in-flight preview but drops the entire backlog', () => {
  const { delta, messages, receive, done } = recording();
  delta('in flight');
  delta(' waiting');
  receive({ type: 'transcription_unavailable' });
  delta('stale');
  assert.equal(messages.length, 1);
  messages.shift().ack();
  const notice = messages.shift();
  assert.equal(notice.STREAM_OFFLINE, 1);
  done(true, true);
  assert.equal(messages.length, 0);
  notice.ack();
  assert.equal(messages.shift().STREAM_DONE, 2);
});

test('a lost offline notification retries but never blocks the queue result', () => {
  const { messages, receive, done, retry } = recording();
  receive({ type: 'transcription_unavailable' });
  messages.shift().nack();
  retry();
  const notice = messages.shift();
  assert.equal(notice.STREAM_OFFLINE, 1);
  done(true, true);
  notice.nack();
  retry();
  const queued = messages.shift();
  assert.equal(queued.STREAM_DONE, 2);
  queued.nack();
  retry();
  assert.equal(messages.shift().STREAM_DONE, 2);
});

test('deferred completion supersedes pending text even without an offline notice', () => {
  const { delta, messages, done } = recording();
  delta('early');
  delta(' and late');
  done(true, true);
  messages.shift().ack();
  assert.equal(messages.shift().STREAM_DONE, 2);
});

test('silence and terminal phone errors are not mistaken for queued audio', () => {
  for (const error of [false, true]) {
    const { receive, messages, done } = recording();
    receive({ type: 'transcription_unavailable' });
    if (error) receive({ type: 'error', message: 'Storage full' });
    else done(false);
    messages.shift().ack();
    const result = messages.shift();
    if (error) assert.match(result.STREAM_ERROR, /Storage full/);
    else assert.equal(result.STREAM_DONE, 0);
  }
});
