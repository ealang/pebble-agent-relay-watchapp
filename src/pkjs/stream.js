// The watch's microphone, passed on to the companion app. The watch streams
// to this JS (16 kHz mono pcm16le, one `audiostream` event per ~100 ms); it
// goes straight out again on a WebSocket to the companion app on this phone,
// which does the transcribing and sends back new words as they arrive.
// Previews are optional: the same stream keeps carrying audio when live
// text stops. Only the companion queues the result (final text or audio).
//
// The messages are described in the companion's StreamSocket.

var VERSION = 2;
var streamUrl = null;
var token = '';
// The companion's listener drops a connection that is silent for 5 s.
var PING_MS = 2000;
// Bound setup and submission, never recording or notification pauses.
var RESPONSE_MS = 15000;
// Select and the last microphone packets travel independently.
var DRAIN_MS = 5000;
// Audio held while the connection opens: 10 s of it.
var MAX_WAITING = 100;
// The most text the watch is sent in one message, in bytes of UTF-8; its
// inbox has room for a little more.
var MAX_CHUNK = 240;
// Bound unacknowledged preview text (JS code units) if the watch stalls.
var MAX_PENDING = 8192;
// How long before a message the watch did not take is tried again.
var RETRY_MS = 500;
var UNREACHABLE = 'Cannot reach the phone app. Is its server on?';
var CMD_END = 1;
var CMD_CANCEL = 2;
var CMD_START = 3;
var DONE_EMPTY = 0;
var DONE_TEXT = 1;
var DONE_AUDIO = 2;

var socket = null;     // the recording's connection
var ready = false;     // the companion accepted the token
var ended = false;     // Select received
var endSent = false;   // all audio forwarded, waiting for the queue result
var mic = 'idle';      // idle, active, or stopped (also during focus loss)
var micStarts = 0;
var expectedStarts = 0;
var waiting = [];      // audio that arrived before `ready`
var pingTimer = null;
var deadline = null;

// Only the unacknowledged text is kept here. Offsets count bytes of preview
// delivered, even when the watch drops its oldest words.
var pending = '';
var offset = 0;
var offline = false;   // sticky until the next recording
var offlinePending = false;
var closing = null;    // the message that ends the recording on the watch
var sending = false;
var session = 0;       // watch-supplied ID, also guards late callbacks
var lastSession = 0;   // never reopen an old recording on a delayed START

// Accept either the local server or the /index URL copied from Android.
// Store just the address. Leave invalid input editable but never connect to it.
function configure(url, newToken) {
  var match = /^http:\/\/(?:127\.0\.0\.1|localhost):(\d{1,5})(?:\/index)?\/?$/i.exec(url);
  var port = match && Number(match[1]);
  if (!port || port > 65535) {
    streamUrl = null;
    token = '';
    return url;
  }
  streamUrl = 'ws://127.0.0.1:' + port + '/stream';
  token = newToken;
  return 'http://127.0.0.1:' + port;
}

// --- To the watch -------------------------------------------------------------

// Take at most MAX_CHUNK UTF-8 bytes, without splitting a character.
function chunk(text) {
  var i = 0;
  var bytes = 0;
  while (i < text.length) {
    var c = text.charCodeAt(i);
    var pair = c >= 0xd800 && c < 0xdc00;
    var size = c < 0x80 ? 1 : c < 0x800 ? 2 : pair ? 4 : 3;
    if (bytes + size > MAX_CHUNK) break;
    bytes += size;
    i += pair ? 2 : 1;
  }
  return { text: text.slice(0, i), bytes: bytes };
}

function forget() {
  session = 0;
  pending = '';
  offset = 0;
  offline = offlinePending = false;
  closing = null;
  sending = false;
}

// Send one piece at a time. Until the acknowledgement arrives, a retry
// starts at the same offset. Drain the final words before showing Sent, but
// do not let a failed preview transmission suppress the queue result.
function pump() {
  if (!session || sending || (!closing && !offlinePending && !pending)) return;
  var mine = session;
  // Never race an in-flight append. The final reply carries its own result,
  // so a missed offline notice cannot delay or swallow the acknowledgment.
  var notice = offlinePending && !closing;
  var piece = pending && (!closing || closing.flush) ? chunk(pending) : null;
  var payload = notice ? { STREAM_OFFLINE: 1 }
      : piece ? { STREAM_APPEND: piece.text, STREAM_OFFSET: offset } : closing.payload;
  payload.STREAM_SESSION = mine;
  sending = true;
  Pebble.sendAppMessage(payload, function () {
    if (mine !== session) {
      return;
    }
    sending = false;
    if (notice) {
      offlinePending = false;
    } else if (piece) {
      pending = pending.slice(piece.text.length);
      offset += piece.bytes;
    } else {
      forget();
      return;
    }
    pump();
  }, function () {
    if (mine !== session) {
      return;
    }
    if (piece && closing) closing.flush = false;
    if (!notice && !piece && --closing.retries < 0) {
      forget();
      return;
    }
    setTimeout(function () {
      if (mine === session) {
        sending = false;
        pump();
      }
    }, RETRY_MS);
  });
}

function fail(why) {
  console.log('[stream] ' + why);
  closing = { payload: { STREAM_ERROR: why.slice(0, 90) }, retries: 2 };
  pump();
}

// --- The connection -----------------------------------------------------------

function clearTimers() {
  clearInterval(pingTimer);
  clearTimeout(deadline);
  pingTimer = deadline = null;
}

function drop() {
  clearTimers();
  var old = socket;
  socket = null;
  ready = false;
  waiting = [];
  mic = 'idle';
  micStarts = expectedStarts = 0;
  endSent = false;
  ended = false;
  if (old) {
    try { old.close(); } catch (e) { /* already closed */ }
  }
}

function say(message) {
  socket.send(JSON.stringify(message));
}

// Select can overtake a resumed stream. An earlier notification stop
// isn't the last stop until we've seen all the starts counted by the watch.
function audioDrained() {
  return mic === 'stopped' && micStarts >= expectedStarts;
}

function updateDeadline() {
  clearTimeout(deadline);
  deadline = null;
  if (ready && !ended) return;
  var draining = ended && !audioDrained();
  deadline = setTimeout(function () {
    if (socket && ready) say({ type: 'cancel' });
    var error = draining ? 'Microphone did not finish. Not sent.'
        : socket ? 'No answer from the phone app' : null;
    drop();
    if (error) fail(error);
  }, draining ? DRAIN_MS : RESPONSE_MS);
}

// Wait for all three in any order. A stop without Select can be a
// notification; Select without a stop can still have audio in flight.
function finishIfReady() {
  if (!ended || endSent || !audioDrained() || !ready) return;
  endSent = true;
  say({ type: 'end' });
  updateDeadline();
}

function open() {
  if (typeof WebSocket === 'undefined') {
    drop();
    fail('This Pebble app cannot stream audio');
    return;
  }
  var mine;
  try {
    mine = new WebSocket(streamUrl);
  } catch (e) {
    drop();
    fail(UNREACHABLE);
    return;
  }
  socket = mine;
  ready = false;
  updateDeadline();
  var opened = false;

  mine.onopen = function () {
    if (socket !== mine) {
      return;
    }
    opened = true;
    say({ type: 'hello', version: VERSION, token: token });
    pingTimer = setInterval(function () {
      if (socket === mine) {
        say({ type: 'ping' });
      }
    }, PING_MS);
  };

  mine.onmessage = function (event) {
    if (socket !== mine) {
      return;
    }
    var message;
    try {
      message = JSON.parse(event.data);
    } catch (e) {
      return;
    }
    switch (message.type) {
      case 'ready':
        if (message.version !== VERSION) {
          fail('Update the phone app');
          drop();
          return;
        }
        ready = true;
        if (!ended) updateDeadline();
        waiting.forEach(function (data) { say({ type: 'audio', data: data }); });
        waiting = [];
        finishIfReady();
        break;
      case 'transcription_unavailable':
        if (!offline) {
          offline = offlinePending = true;
          pending = '';
          pump();
        }
        break;
      case 'delta':
        if (offline) break;
        pending += message.text;
        if (pending.length > MAX_PENDING) {
          // Preserve the entire possibly in-flight chunk for ACKs and retries.
          // Only shorten the watch preview, never the companion's message.
          var tail = pending.length - 1800;
          if ((pending.charCodeAt(tail) & 0xfc00) === 0xdc00) tail++;
          pending = chunk(pending).text + ' ... ' + pending.slice(tail);
        }
        pump();
        break;
      case 'done':
        var result = message.deferred ? DONE_AUDIO : message.heard ? DONE_TEXT : DONE_EMPTY;
        closing = { payload: { STREAM_DONE: result }, retries: 3, flush: result === DONE_TEXT };
        pump();
        drop();
        break;
      case 'error':
        fail('Phone app: ' + message.message);
        drop();
        break;
    }
  };

  mine.onclose = function (event) {
    if (socket !== mine) {
      return;
    }
    drop();
    if (!opened) {
      fail(UNREACHABLE);
    } else {
      fail('Lost the phone app (' + event.code + ')');
    }
  };
  // An error is always followed by a close, which reports it.
  mine.onerror = function () {};
}

// --- The watch's stream -------------------------------------------------------

function toBase64(data) {
  if (typeof data === 'string') {
    // The Pebble app hands the audio over already encoded.
    return data;
  }
  var bytes = data instanceof ArrayBuffer ? new Uint8Array(data)
      : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  var binary = '';
  for (var i = 0; i < bytes.length; i += 0x2000) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x2000));
  }
  return btoa(binary);
}

// The first microphone packets can beat the watch's START command.
// Keep them in the same bounded queue used during the server handshake.
Pebble.addEventListener('audiostreamstart', function () {
  if (endSent) return;
  micStarts++;
  mic = 'active';
  if (!socket) updateDeadline();  // Discard early audio if START never arrives.
});

Pebble.addEventListener('audiostream', function (e) {
  if (mic !== 'active' || !waiting || !e || !e.data) return;
  if (ready) {
    say({ type: 'audio', data: toBase64(e.data) });
  } else if (waiting.length < MAX_WAITING) {
    waiting.push(toBase64(e.data));
  } else if (!socket) {
    // Even START itself is late. Remember the overflow until we have an
    // ID to report it against, rather than sending a truncated recording.
    waiting = null;
  } else {
    drop();
    fail('Phone app took too long to start. Not sent.');
  }
});

Pebble.addEventListener('audiostreamstop', function () {
  if (mic !== 'active') return;
  mic = 'stopped';
  if (ended && audioDrained() && !ready) updateDeadline();  // Waiting for the server, not the mic.
  finishIfReady();
});

Pebble.addEventListener('appmessage', function (e) {
  var p = e && e.payload;
  var id = p && p.STREAM_SESSION;
  if (id !== (id | 0) || id <= 0) return;
  if (p.STREAM_CMD === CMD_START) {
    if (id <= lastSession) return;
    if (socket) drop();
    forget();
    lastSession = session = id;
    if (!waiting) {
      drop();
      fail('Recording started too late. Not sent.');
      return;
    }
    if (!streamUrl || !token) {
      drop();
      fail(!streamUrl ? 'Check the server URL in settings' : 'Set the bearer header in settings');
      return;
    }
    open();
    return;
  }
  if (id !== session || !socket) return;
  if (p.STREAM_CMD === CMD_END && !ended) {
    expectedStarts = p.STREAM_STARTS || 1;
    ended = true;
    updateDeadline();
    finishIfReady();
  } else if (p.STREAM_CMD === CMD_CANCEL) {
    if (ready) say({ type: 'cancel' });
    forget();
    drop();
  }
});

module.exports = { configure: configure };
