# Agent Relay

A streamlined Pebble watchapp for sending a dictated message to a single AI
agent over Telegram. Inspired by the [Pebble Index](https://repebble.com/index).

Install the [pebble app](https://apps.repebble.com/69bcd8669ec641129e098dd3).

Requires the companion app:
[Agent Relay for Android](https://github.com/ealang/pebble-agent-relay-android).
Switch on its webhook server and copy the server's token into the watchapp's
settings.

## Using it

Open the app, speak, done. On watches that can stream their microphone
(emery, flint, gabbro) the Android app transcribes as you speak and the text
appears on the watch; Select sends it and Back discards it. Other watches use
the watch's own dictation. The agent's reply arrives as a standard Pebble
notification from Telegram. The Android app queues messages on the phone, so
a dictation sent while offline is delivered once the phone reconnects.

## Building

Requires the [Pebble SDK](https://developer.repebble.com/sdk/) 4.33 or later:

```
npm install
pebble build
pebble install --phone <phone-ip>
```

Targets every platform with a microphone (basalt, chalk, diorite, emery,
flint, gabbro).
