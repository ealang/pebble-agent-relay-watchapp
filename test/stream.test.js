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
  vm.runInNewContext(source, {
    module: {},
    localStorage: { getItem: () => '1' },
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
  handlers.audiostreamstart();
  socket.onopen();
  assert.equal(socket.last.version, 2);
  receive({ type: 'ready', version });
  return {
    messages,
    delta(text) { receive({ type: 'delta', text }); },
    retry() { retries.shift()(); },
    done(heard) {
      handlers.appmessage({ payload: { STREAM_CMD: 1 } });
      assert.equal(socket.last.type, 'end');
      receive({ type: 'done', heard });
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

test('the queue result takes priority over outstanding preview text', () => {
  for (const heard of [true, false]) {
    const { delta, done, messages } = recording();
    delta('one');
    delta(' two');
    done(heard);
    messages.shift().ack();
    const result = messages.shift();
    assert.equal(result.STREAM_DONE, heard ? 1 : 0);
    result.ack();
    assert.equal(messages.length, 0);
  }
});

test('an older companion is rejected before streaming audio', () => {
  assert.match(recording(1).messages[0].STREAM_ERROR, /Update the phone app/);
});
