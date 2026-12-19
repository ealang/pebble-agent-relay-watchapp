// The watch's microphone, passed on to the companion app. The watch streams
// to this JS (16 kHz mono pcm16le, one `audiostream` event per ~100 ms); it
// goes straight out again on a WebSocket to the companion app on this phone,
// which does the transcribing and sends back the text so far for the watch
// to show. Nothing is kept or decided here: the connection is the recording,
// and the companion sends the finished transcript on once the watch ends it.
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
// What the watch has room to show, in bytes of UTF-8; longer text loses its
// beginning.
var MAX_TEXT = 500;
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

var latest = null;     // the newest message the watch has not been sent
var sending = false;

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

function utf8Length(text) {
  var bytes = 0;
  for (var i = 0; i < text.length; i++) {
    var c = text.charCodeAt(i);
    // A surrogate pair is four bytes, counted as two and two.
    bytes += c < 0x80 ? 1 : c < 0x800 ? 2 : c >= 0xd800 && c < 0xe000 ? 2 : 3;
  }
  return bytes;
}

// The end of the text, where the newest words are, cut at a word if it has
// to be cut.
function tail(text) {
  if (utf8Length(text) <= MAX_TEXT) {
    return text;
  }
  var room = MAX_TEXT - 3;
  var start = text.length;
  while (start > 0) {
    var c = text.charCodeAt(start - 1);
    var size = c < 0x80 ? 1 : c < 0x800 ? 2 : c >= 0xd800 && c < 0xe000 ? 2 : 3;
    if (size > room) {
      break;
    }
    room -= size;
    start--;
  }
  // Not between the halves of a surrogate pair.
  var first = text.charCodeAt(start);
  if (first >= 0xdc00 && first < 0xe000) {
    start++;
  }
  var space = text.indexOf(' ', start);
  if (space >= 0 && space - start < 20) {
    start = space + 1;
  }
  return '...' + text.slice(start);
}

// One message is in the air at a time; whatever is newest goes next. The
// final text is not replaced by anything, and is tried again if it fails.
function pump() {
  if (sending || latest === null) {
    return;
  }
  var message = latest;
  latest = null;
  sending = true;
  Pebble.sendAppMessage(message.payload, function () {
    sending = false;
    pump();
  }, function () {
    sending = false;
    if (message.retries > 0 && latest === null) {
      message.retries--;
      latest = message;
    }
    pump();
  });
}

function showText(text) {
  if (latest && latest.final) {
    return;
  }
  latest = { payload: { STREAM_TEXT: tail(text) }, retries: 0 };
  pump();
}

// The recording is finished and the companion has queued it. The watch gets
// the text even when it is empty: that is how it learns nothing was heard.
function showDone(text) {
  latest = { payload: { STREAM_DONE: tail(text) }, retries: 2, final: true };
  pump();
}

function fail(why) {
  console.log('[stream] ' + why);
  latest = { payload: { STREAM_ERROR: why.slice(0, 90) }, retries: 1, final: true };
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

// The WebSocket did not work. Whether plain HTTP reaches the companion says
// if it is the socket or the address that is refused.
function reportUnreachable(what) {
  var settled = false;
  var report = function (http) {
    if (!settled) {
      settled = true;
      fail(what + '. HTTP: ' + http);
    }
  };
  try {
    var xhr = new XMLHttpRequest();
    xhr.open('GET', 'http://127.0.0.1:' + port() + '/stream');
    xhr.setRequestHeader('Authorization', 'Bearer ' + token());
    xhr.timeout = 4000;
    xhr.onload = function () { report(String(xhr.status)); };
    xhr.onerror = function () { report('failed'); };
    xhr.ontimeout = function () { report('timed out'); };
    xhr.send();
  } catch (e) {
    report('threw ' + e);
  }
}

function open() {
  if (typeof WebSocket === 'undefined') {
    reportUnreachable('No WebSocket here');
    return;
  }
  var mine;
  try {
    mine = new WebSocket('ws://127.0.0.1:' + port() + '/stream');
  } catch (e) {
    reportUnreachable('WebSocket threw ' + e);
    return;
  }
  socket = mine;
  ready = false;
  over = false;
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
      reportUnreachable('WebSocket did not open (' + event.code + ')');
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
  if (!socket) {
    open();
  }
  if (socket) {
    latest = null;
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
