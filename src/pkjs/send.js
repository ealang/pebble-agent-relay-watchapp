// A transcript the watch dictated itself, passed on to the companion app.
// The watch puts it in an AppMessage; it is posted to the companion's
// webhook on this phone, and the watch is told whether the companion queued
// it. The companion delivers it from there.
//
// The watch sends the same transcript again when it hears nothing, with the
// same stamp. The companion admits a stamp once, so a repeat is safe.

var stream = require('./stream');

var TIMEOUT_MS = 8000;
var CLIENT = 'pebble-watch';

// The stamps of the posts in the air; a repeat of one waits for its answer.
var posting = {};

function answer(stamp, error) {
  var message = { SEND_STAMP: stamp };
  if (error) {
    console.log('[send] ' + error);
    message.SEND_ERROR = error.slice(0, 90);
  }
  Pebble.sendAppMessage(message, null, function () {
    Pebble.sendAppMessage(message, null, function () {});
  });
}

function post(text, stamp) {
  if (!stream.enabled()) {
    answer(stamp, 'Set the companion token in settings');
    return;
  }
  if (posting[stamp]) {
    return;
  }
  posting[stamp] = true;
  var settled = false;
  var settle = function (error) {
    if (!settled) {
      settled = true;
      delete posting[stamp];
      answer(stamp, error);
    }
  };
  try {
    var xhr = new XMLHttpRequest();
    xhr.open('POST', 'http://127.0.0.1:' + stream.port() + '/index');
    xhr.setRequestHeader('Authorization', 'Bearer ' + stream.token());
    xhr.setRequestHeader('Content-Type', 'application/x-www-form-urlencoded');
    xhr.timeout = TIMEOUT_MS;
    xhr.onload = function () {
      if (xhr.status === 200) {
        settle(null);
      } else if (xhr.status === 401) {
        settle('Phone app refused the token');
      } else {
        settle('Phone app: HTTP ' + xhr.status);
      }
    };
    xhr.onerror = function () { settle('Cannot reach the phone app. Is its server on?'); };
    xhr.ontimeout = function () { settle('Phone app did not answer'); };
    xhr.send('transcription=' + encodeURIComponent(text) +
        '&recordedAt=' + (stamp * 1000) +
        '&client=' + CLIENT);
  } catch (e) {
    settle('Could not post: ' + e);
  }
}

Pebble.addEventListener('appmessage', function (e) {
  var payload = e && e.payload;
  if (payload && payload.TRANSCRIPT !== undefined) {
    post(String(payload.TRANSCRIPT), Number(payload.RECORDED_AT) || 0);
  }
});
