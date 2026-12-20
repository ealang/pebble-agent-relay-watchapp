// The watch's microphone, passed on to the companion app. The watch streams
// to this JS (16 kHz mono pcm16le, one `audiostream` event per ~100 ms); it
// goes straight out again on a WebSocket to the companion app on this phone,
// which does the transcribing and sends back the text so far; the watch is
// passed what is new in it. Nothing is decided here: the connection is the
// recording, and the companion sends the finished transcript on once the
// watch ends it.
//
// The messages are described in the companion's StreamSocket.

var TOKEN_KEY = 'stream_token';
var PORT_KEY = 'stream_port';
var DEFAULT_PORT = 8911;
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
// The most the watch is given when it has to start its text again: what it
// keeps, less room for the words that follow.
var MAX_RESTART = 1500;
// How long before a message the watch did not take is tried again.
var RETRY_MS = 500;
var UNREACHABLE = 'Cannot reach the phone app. Is its server on?';
var CMD_END = 1;
var CMD_CANCEL = 2;

var socket = null;     // the recording's connection
var ready = false;     // the companion accepted the token
var over = false;      // ended or cancelled: a close is expected
var ended = false;     // the watch ended the recording; `done` is awaited
var waiting = [];      // audio that arrived before `ready`
var endWaiting = false;
var pingTimer = null;
var idleTimer = null;

// The watch keeps its own copy of the text and is sent only what is new. The
// companion's text only ever grows at its end, and each piece says where in
// the watch's copy it starts, so one that is sent twice is taken once. Should
// the text ever differ from what the watch was given, the watch starts again
// from the text as it now is.
var target = '';       // everything heard so far, from the companion
var given = 0;         // how far into `target` the watch has been given
var agreed = '';       // `target` up to `given`, as it was when given
var count = 0;         // bytes in the watch's copy, as the watch counts them
var restart = true;    // the watch's copy is not to be added to
var closing = null;    // the message that ends the recording on the watch
var sending = false;
var session = 0;       // answers to an earlier recording's messages are ignored

function port() {
  return parseInt(localStorage.getItem(PORT_KEY), 10) || DEFAULT_PORT;
}

function token() {
  return localStorage.getItem(TOKEN_KEY) || '';
}

function enabled() {
  return !!token();
}

// Keeps what the settings page saved; returns whether streaming is on.
function configure(newToken, newPort) {
  if (newToken !== undefined) {
    localStorage.setItem(TOKEN_KEY, String(newToken).trim());
  }
  if (newPort !== undefined) {
    localStorage.setItem(PORT_KEY, String(newPort).trim());
  }
  return enabled();
}

// --- To the watch -------------------------------------------------------------

function size(text, i) {
  var c = text.charCodeAt(i);
  // A surrogate pair is four bytes, counted as two and two.
  return c < 0x80 ? 1 : c < 0x800 ? 2 : c >= 0xd800 && c < 0xe000 ? 2 : 3;
}

function utf8Length(text) {
  var bytes = 0;
  for (var i = 0; i < text.length; i++) {
    bytes += size(text, i);
  }
  return bytes;
}

function lowSurrogate(text, i) {
  var c = text.charCodeAt(i);
  return c >= 0xdc00 && c < 0xe000;
}

// Where a piece starting at `start` ends, to be at most `room` bytes.
function pieceEnd(text, start, room) {
  var end = start;
  while (end < text.length && size(text, end) <= room) {
    room -= size(text, end);
    end++;
  }
  // Not between the halves of a surrogate pair.
  if (end < text.length && end > start && lowSurrogate(text, end)) {
    end--;
  }
  return end;
}

// Where the last `room` bytes of the text start, moved on to a word.
function tailStart(text, room) {
  var start = text.length;
  while (start > 0 && size(text, start - 1) <= room) {
    room -= size(text, start - 1);
    start--;
  }
  if (start === 0) {
    return 0;
  }
  if (lowSurrogate(text, start)) {
    start++;
  }
  var space = text.indexOf(' ', start);
  return space >= 0 && space - start < 20 ? space + 1 : start;
}

function forget() {
  session++;
  target = agreed = '';
  given = count = 0;
  restart = true;
  closing = null;
  sending = false;
}

// The next message for the watch, with what to note once the watch has it.
function next() {
  if (closing) {
    return { payload: closing.payload, closes: true };
  }
  if (!restart && target.slice(0, given) !== agreed) {
    restart = true;
  }
  if (restart) {
    var from = tailStart(target, MAX_RESTART);
    var lead = from > 0 ? '...' : '';
    var first = pieceEnd(target, from, MAX_CHUNK - lead.length);
    var text = lead + target.slice(from, first);
    return { payload: { STREAM_TEXT: text }, given: first, count: utf8Length(text) };
  }
  if (given >= target.length) {
    return null;
  }
  var end = pieceEnd(target, given, MAX_CHUNK);
  var piece = target.slice(given, end);
  return {
    payload: { STREAM_APPEND: piece, STREAM_OFFSET: count },
    given: end,
    count: count + utf8Length(piece)
  };
}

// One message is in the air at a time. Text that comes meanwhile goes in the
// next one, all together; a message the watch did not take is made again
// from the text as it is by then.
function pump() {
  if (sending) {
    return;
  }
  var message = next();
  if (!message) {
    return;
  }
  var mine = session;
  var text = target;
  sending = true;
  Pebble.sendAppMessage(message.payload, function () {
    if (mine !== session) {
      return;
    }
    sending = false;
    if (message.closes) {
      closing = null;
      return;
    }
    restart = false;
    given = message.given;
    count = message.count;
    agreed = text.slice(0, given);
    pump();
  }, function () {
    if (mine !== session) {
      return;
    }
    if (message.closes && closing && --closing.retries < 0) {
      closing = null;
    }
    setTimeout(function () {
      if (mine === session) {
        sending = false;
        pump();
      }
    }, RETRY_MS);
  });
}

function showText(text) {
  target = text;
  pump();
}

// The recording is finished and the companion has queued it, or heard
// nothing: the watch is told which.
function showDone(text) {
  closing = { payload: { STREAM_DONE: text ? 1 : 0 }, retries: 3 };
  pump();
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
    mine = new WebSocket('ws://127.0.0.1:' + port() + '/stream');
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
    say({ type: 'hello', token: token() });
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
        ready = true;
        waiting.forEach(function (data) { say({ type: 'audio', data: data }); });
        waiting = [];
        if (endWaiting) {
          say({ type: 'end' });
        }
        break;
      case 'text':
        showText(String(message.text));
        break;
      case 'done':
        over = true;
        showDone(String(message.text));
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
  if (!enabled()) {
    fail('Set the companion token in settings');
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
    drop();
  }
});

module.exports = { configure: configure, enabled: enabled, port: port, token: token };
