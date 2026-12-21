var Clay = require('@rebble/clay');
var clayConfig = require('./config.json');
var stream = require('./stream');

// Only the phone uses these settings. Never push a bearer header to the watch.
var clay = new Clay(clayConfig, configurePage, { autoHandleEvents: false });

// The Save button is hidden until a value differs from what the page was
// opened with, so an unsaved change is visible as a button that has
// appeared. Saving closes the page, so the button never needs hiding again.
function configurePage() {
  var clayConfig = this;
  clayConfig.on(clayConfig.EVENTS.AFTER_BUILD, function () {
    var save = clayConfig.getItemsByType('submit')[0];
    var opened = JSON.stringify(clayConfig.serialize());

    function updateSave() {
      if (JSON.stringify(clayConfig.serialize()) === opened) {
        save.hide();
      } else {
        save.show();
      }
    }

    clayConfig.getAllItems().forEach(function (item) {
      item.on('change', updateSave);
      // A text field only reports a change when it loses focus; show the
      // button as soon as something is typed.
      if (item.config.type === 'input') {
        item.on('input', updateSave);
      }
    });
    updateSave();
  });
}

// Upgrade the previous port and bare token in place, including installations
// that saved them separately from Clay. An explicitly cleared field stays clear.
function applySettings() {
  var old;
  try {
    old = JSON.parse(localStorage.getItem('clay-settings')) || {};
  } catch (e) {
    old = {};
  }
  var url = old.WEBHOOK_URL;
  if (url === undefined) {
    var port = old.STREAM_PORT || localStorage.getItem('stream_port') || 8911;
    url = 'http://127.0.0.1:' + String(port).trim();
  }
  var header = old.WEBHOOK_TOKEN;
  if (header === undefined) {
    header = old.STREAM_TOKEN || localStorage.getItem('stream_token') || '';
  }
  var token = String(header).trim().replace(/^Bearer(?:\s+|$)/i, '');
  var settings = {
    // Keep the original storage key so existing installations upgrade in place.
    WEBHOOK_URL: stream.configure(String(url).trim(), token),
    WEBHOOK_TOKEN: token ? 'Bearer ' + token : ''
  };
  var saved = JSON.stringify(settings);
  if (localStorage.getItem('clay-settings') !== saved) {
    localStorage.setItem('clay-settings', saved);
  }
  if (localStorage.getItem('stream_token') !== null) localStorage.removeItem('stream_token');
  if (localStorage.getItem('stream_port') !== null) localStorage.removeItem('stream_port');
}

Pebble.addEventListener('ready', applySettings);
Pebble.addEventListener('showConfiguration', function () {
  Pebble.openURL(clay.generateUrl());
});
Pebble.addEventListener('webviewclosed', function (e) {
  if (!e || !e.response) return;
  clay.getSettings(e.response, false);
  applySettings();
});
