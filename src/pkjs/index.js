var Clay = require('@rebble/clay');
var clayConfig = require('./config.json');
var post = require('./send');

// Events are handled here rather than by Clay so the select's string value
// and the toggle's boolean reach the watch as numbers.
var clay = new Clay(clayConfig, configurePage, { autoHandleEvents: false });

// Runs inside the settings page (Clay passes it as source, so it must not
// use anything from this file).
//
// Without a countdown every send is a Select press, so the sent screen
// option would do nothing; hide it.
//
// The Save button is hidden until a value differs from what the page was
// opened with, so an unsaved change is visible as a button that has
// appeared. Saving closes the page, so the button never needs hiding again.
function configurePage() {
  var clayConfig = this;
  clayConfig.on(clayConfig.EVENTS.AFTER_BUILD, function () {
    var delay = clayConfig.getItemByMessageKey('REVIEW_DELAY');
    var sentScreen = clayConfig.getItemByMessageKey('SENT_SCREEN');
    var url = clayConfig.getItemByMessageKey('WEBHOOK_URL');
    var header = clayConfig.getItemByMessageKey('WEBHOOK_TOKEN');
    var destination = url.get().trim();
    var save = clayConfig.getItemsByType('submit')[0];
    var opened = JSON.stringify(clayConfig.serialize());

    function updateSentScreen() {
      if (delay.get() === '255') {
        sentScreen.hide();
      } else {
        sentScreen.show();
      }
    }
    function updateSave() {
      if (JSON.stringify(clayConfig.serialize()) === opened) {
        save.hide();
      } else {
        save.show();
      }
    }

    // Never carry a saved bearer token over to a different destination.
    url.on('input change', function () {
      var next = url.get().trim();
      if (next !== destination) {
        destination = next;
        header.set('');
      }
    });
    delay.on('change', updateSentScreen);
    clayConfig.getAllItems().forEach(function (item) {
      item.on('change', updateSave);
      // A text field only reports a change when it loses focus; show the
      // button as soon as something is typed.
      if (item.config.type === 'input') {
        item.on('input', updateSave);
      }
    });
    updateSentScreen();
    updateSave();
  });
}

// Keep the original setting key so existing installs retain their token.
function savedSettings() {
  try {
    return JSON.parse(localStorage.getItem('clay-settings')) || {};
  } catch (e) {
    return {};
  }
}

// Store the header as shown in the Android app. Earlier versions asked for
// just the token, so accept that too and show the full value when reopened.
function applySettings() {
  var settings = savedSettings();
  if (settings.WEBHOOK_TOKEN) {
    var token = settings.WEBHOOK_TOKEN.trim().replace(/^Bearer(?:\s+|$)/i, '');
    var header = token ? 'Bearer ' + token : '';
    if (header !== settings.WEBHOOK_TOKEN) clay.setSettings('WEBHOOK_TOKEN', header);
  }

  // Only review preferences go to the watch. Repeat on startup in case
  // the watch was closed when the user saved.
  if (settings.REVIEW_DELAY === undefined) return;
  var message = {
    REVIEW_DELAY: parseInt(settings.REVIEW_DELAY, 10),
    SENT_SCREEN: settings.SENT_SCREEN ? 1 : 0
  };
  Pebble.sendAppMessage(message, null, function () {});
}

Pebble.addEventListener('ready', applySettings);

Pebble.addEventListener('showConfiguration', function () {
  Pebble.openURL(clay.generateUrl());
});

Pebble.addEventListener('webviewclosed', function (e) {
  if (!e || !e.response) return;
  // getSettings also saves the unwrapped values in clay-settings.
  clay.getSettings(e.response, false);
  applySettings();
});

Pebble.addEventListener('appmessage', function (e) {
  var payload = e && e.payload;
  if (payload && payload.TRANSCRIPT !== undefined && payload.RECORDED_AT !== undefined) {
    post(String(payload.TRANSCRIPT), Number(payload.RECORDED_AT), savedSettings());
  }
});
