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
// With no audio and no word from the watch for this long, the recording has
// been abandoned (the watchapp was closed), and the connection goes.
var IDLE_MS = 15000;
// Audio held while the connection opens: 10 s of it.
var MAX_WAITING = 100;
// The most text the watch is sent in one message, in bytes of UTF-8; its
// inbox has room for a little more.
var MAX_CHUNK = 240;
// How long before a message the watch did not take is tried again.
var RETRY_MS = 500;
var UNREACHABLE = 'Cannot reach the phone app. Is its server on?';
var CMD_END = 1;
var CMD_CANCEL = 2;
var DONE_EMPTY = 0;
var DONE_TEXT = 1;
var DONE_AUDIO = 2;

var socket = null;     // the recording's connection
var ready = false;     // the companion accepted the token
var over = false;      // ended or cancelled: a close is expected
var ended = false;     // the watch ended the recording; `done` is awaited
var waiting = [];      // audio that arrived before `ready`
var endWaiting = false;
var pingTimer = null;
var idleTimer = null;

// Only the unacknowledged text is kept here. The byte offset counts from
// the start of the recording, even when the watch drops its oldest words.
var pending = '';
var offset = 0;
var offline = false;   // sticky until the next recording
var offlinePending = false;
var closing = null;    // the message that ends the recording on the watch
var sending = false;
var session = 0;       // answers to an earlier recording's messages are ignored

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
  session++;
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
  if (sending || (!closing && !offlinePending && !pending)) return;
  var mine = session;
  // Never race an in-flight append. The final reply carries its own result,
  // so a missed offline notice cannot delay or swallow the acknowledgment.
  var notice = offlinePending && !closing;
  var piece = pending && (!closing || closing.flush) ? chunk(pending) : null;
  var payload = notice ? { STREAM_OFFLINE: 1 }
      : piece ? { STREAM_APPEND: piece.text, STREAM_OFFSET: offset } : closing.payload;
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
  clearTimeout(idleTimer);
  pingTimer = idleTimer = null;
}

function drop() {
  clearTimers();
  var old = socket;
  socket = null;
  ready = false;
  waiting = [];
  endWaiting = false;
  ended = false;
  if (old) {
    try { old.close(); } catch (e) { /* already closed */ }
  }
}

function say(message) {
  socket.send(JSON.stringify(message));
}

function touch() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(function () {
    if (socket && ready) {
      over = true;
      say({ type: 'cancel' });
    }
    var wasEnded = ended;
    drop();
    if (wasEnded) {
      // The watch is waiting to hear that its recording was sent.
      fail('No answer from the phone app');
    } else {
      forget();
    }
  }, IDLE_MS);
}

function open() {
  if (typeof WebSocket === 'undefined') {
    fail('This Pebble app cannot stream audio');
    return;
  }
  var mine;
  try {
    mine = new WebSocket(streamUrl);
  } catch (e) {
    fail(UNREACHABLE);
    return;
  }
  socket = mine;
  ready = false;
  over = false;
  forget();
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
        waiting.forEach(function (data) { say({ type: 'audio', data: data }); });
        waiting = [];
        if (endWaiting) {
          say({ type: 'end' });
        }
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
        pump();
        break;
      case 'done':
        over = true;
        var result = message.deferred ? DONE_AUDIO : message.heard ? DONE_TEXT : DONE_EMPTY;
        closing = { payload: { STREAM_DONE: result }, retries: 3, flush: result === DONE_TEXT };
        pump();
        drop();
        break;
      case 'error':
        over = true;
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
    if (over) {
      return;
    }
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

// The stream can stop and start again within one recording (a notification
// took the screen), so a connection that is still up is carried on with.
Pebble.addEventListener('audiostreamstart', function () {
  if (!streamUrl || !token) {
    fail(!streamUrl ? 'Check the server URL in settings' : 'Set the bearer header in settings');
    return;
  }
  if (socket && ended) {
    // A recording that was ended and never answered; this is a new one.
    if (ready) {
      say({ type: 'cancel' });
    }
    drop();
  }
  if (!socket) {
    open();
  }
  if (socket) {
    touch();
  }
});

Pebble.addEventListener('audiostream', function (e) {
  if (!socket || !e || !e.data) {
    return;
  }
  touch();
  var data = toBase64(e.data);
  if (ready) {
    say({ type: 'audio', data: data });
  } else if (waiting.length < MAX_WAITING) {
    waiting.push(data);
  }
});

Pebble.addEventListener('appmessage', function (e) {
  var command = e && e.payload && e.payload.STREAM_CMD;
  if (command === CMD_END) {
    if (!socket) {
      fail('No connection to the phone app');
    } else if (ready) {
      ended = true;
      touch();
      say({ type: 'end' });
    } else {
      ended = true;
      endWaiting = true;
      touch();
    }
  } else if (command === CMD_CANCEL) {
    if (socket && ready) {
      over = true;
      say({ type: 'cancel' });
    }
    forget();
    drop();
  }
});

module.exports = { configure: configure };
