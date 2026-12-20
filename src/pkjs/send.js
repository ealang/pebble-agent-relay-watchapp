// The phone posts a completed Pebble dictation. A Bluetooth acknowledgement
// only means the text reached this script; report the HTTP result separately.
var TIMEOUT_MS = 8000;
var pending = {};
var acceptedStamp;

function answer(stamp, error) {
  var message = { SEND_STAMP: stamp };
  if (error) message.SEND_ERROR = error;
  Pebble.sendAppMessage(message, null, function () {
    Pebble.sendAppMessage(message, null, function () {});
  });
}

// Permit plain HTTP only to a server on this phone.
function validUrl(url) {
  if (/[\s\\#]/.test(url)) return false;
  return /^https:\/\/[^/?@]+(?:[/?]|$)/i.test(url) ||
      /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:[/?]|$)/i.test(url);
}

function post(text, stamp, settings) {
  // A watch retry can arrive before the first POST finishes or after its
  // reply went missing. Neither case needs a second POST.
  if (pending[stamp]) return;
  if (stamp === acceptedStamp) {
    answer(stamp);
    return;
  }
  var url = (settings.WEBHOOK_URL || '').trim();
  var token = (settings.WEBHOOK_TOKEN || '').trim();
  if (!url) return answer(stamp, 'Set a webhook URL in settings');
  if (!validUrl(url)) return answer(stamp, 'Use HTTPS or a local webhook URL');

  pending[stamp] = finish;
  function finish(error) {
    if (pending[stamp] !== finish) return;
    delete pending[stamp];
    if (!error) acceptedStamp = stamp;
    answer(stamp, error);
  }

  try {
    var xhr = new XMLHttpRequest();
    xhr.open('POST', url);
    if (token) xhr.setRequestHeader('Authorization', 'Bearer ' + token);
    xhr.setRequestHeader('Content-Type', 'application/x-www-form-urlencoded');
    xhr.timeout = TIMEOUT_MS;
    xhr.onload = function () {
      if (xhr.status >= 200 && xhr.status < 300) {
        finish();
      } else if (xhr.status === 401 || xhr.status === 403) {
        finish('Check the webhook token');
      } else {
        finish('Webhook: HTTP ' + xhr.status);
      }
    };
    xhr.onerror = function () { finish('Cannot reach the webhook'); };
    xhr.ontimeout = function () { finish('Webhook did not answer'); };
    xhr.send('transcription=' + encodeURIComponent(text) +
        '&recordedAt=' + (stamp * 1000) + '&client=pebble-watch');
  } catch (e) {
    finish('Check the webhook settings');
  }
}

module.exports = post;
