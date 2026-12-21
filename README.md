# Agent Relay

A streamlined Pebble watchapp for sending a dictated message to a single AI
agent over Telegram. Inspired by the [Pebble Index](https://repebble.com/index).

This branch is for watches with microphone streaming (emery, flint and
gabbro, firmware 4.43 or later). The `legacy` branch uses Pebble dictation.

## Using it

In [Agent Relay for Android](https://github.com/ealang/pebble-agent-relay-android),
choose a Telegram chat, set up live transcription and enable the webhook server.
In the watchapp settings, paste Android's webhook URL into **Server URL** and
copy the **Bearer header** value. The watchapp accepts the base address
(e.g. `http://127.0.0.1:8911`) or the full URL ending in `/index`. It uses
the local server's `/stream` endpoint. The microphone requires permission
in the Pebble app.

- **Listening:** speak and scroll through the live text. Select finishes and
  sends; Back cancels. Scroll to the bottom to follow new words again.
- **Sending:** the phone finishes transcribing and queues the message.
- **Sent:** the phone has accepted the message for delivery, not necessarily
  delivered it to Telegram. Scroll to review, press Select to close or Back
  to start another recording.

The watch retains the most recent part of long previews. Trimming the preview
does not shorten the message on the phone. Live transcription needs an internet
connection; once queued, delivery can retry if the phone goes offline.

## Building

Requires the [Pebble SDK](https://developer.repebble.com/sdk/) with microphone
streaming support (tested with 4.44).

```
npm ci
pebble build
node --test
pebble install --phone <phone-ip>
```
