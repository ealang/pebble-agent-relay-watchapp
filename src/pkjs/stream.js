// The watch's microphone, passed on to the companion app. The watch streams
// to this JS (16 kHz mono pcm16le, one `audiostream` event per ~100 ms); it
// goes straight out again on a WebSocket to the companion app on this phone,
// which does the transcribing and sends back the text so far for the watch
// to show. Nothing is kept or decided here: the connection is the recording.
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
// What the watch has room to show.
var MAX_TEXT = 90;
var CMD_END = 1;
var CMD_CANCEL = 2;

var socket = null;     // the recording's connection
var ready = false;     // the companion accepted the token
var over = false;      // ended or cancelled: a close is expected
var waiting = [];      // audio that arrived before `ready`
var endWaiting = false;
var pingTimer = null;
var idleTimer = null;

var latestText = null; // the newest text the watch has not been sent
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

// The watch shows the end of the text, where the newest words are. One
// message is in the air at a time; whatever is newest goes next.
function pumpText() {
  if (sending || latestText === null) {
    return;
  }
  var text = latestText;
  latestText = null;
  sending = true;
  var done = function () {
    sending = false;
    pumpText();
  };
  Pebble.sendAppMessage({ STREAM_TEXT: text }, done, done);
}

function showText(text) {
  latestText = text.length > MAX_TEXT ? '...' + text.slice(3 - MAX_TEXT) : text;
  pumpText();
}

function fail(why) {
  console.log('[stream] ' + why);
  latestText = null;
  Pebble.sendAppMessage({ STREAM_ERROR: why.slice(0, MAX_TEXT) }, null, function () {});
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
    drop();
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
        showText(String(message.text));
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
      touch();
      say({ type: 'end' });
    } else {
      endWaiting = true;
    }
  } else if (command === CMD_CANCEL) {
    if (socket && ready) {
      over = true;
      say({ type: 'cancel' });
    }
    drop();
  }
});

module.exports = { configure: configure, enabled: enabled };
