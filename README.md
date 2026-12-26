# Agent Relay

A streamlined Pebble watchapp for sending a dictated message to a single AI
agent over Telegram. Inspired by the [Pebble Index](https://repebble.com/index).

This branch is for watches with microphone streaming (emery, flint and
gabbro, firmware 4.43 or later). The `legacy` branch uses Pebble dictation.

## Using it

In [Agent Relay for Android](https://github.com/ealang/pebble-agent-relay-android),
choose a Telegram chat, set up live transcription and enable the webhook server.
In the watchapp settings, paste the Agent Relay **Server URL** (e.g.
`http://127.0.0.1:8911`) and **Bearer header**. Existing addresses ending
in `/index` are normalized to the base address. The watchapp uses
the local server's `/stream` endpoint. The microphone requires permission
in the Pebble app.

- **Listening:** the live text rolls forward one screen at a time. Select
  finishes and sends; Back cancels.
- **Offline mode:** the dictation microphone and **Recording** footer replace
  the live preview. Keep speaking; Select submits and Back cancels.
- **Sending:** the phone queues either the completed text or the full recording.
- **Sent:** the phone has accepted the message for delivery, not necessarily
  delivered it to Telegram. Scroll to review, press Select to close or Back
  to start another recording.
- **Queued:** the phone has saved the recording to transcribe and send later.
  You can close with Select or start another recording with Back.

**Sent**, **Queued**, and **(no speech)** close after 30 seconds of inactivity.
Scrolling restarts the timer. Errors stay visible until dismissed.

Offline recording requires a companion build that supports deferred transcription.
Keep the watch connected to the phone until it confirms submission. This is
not a fallback for a lost phone connection.

The watch keeps a 1 KiB live preview and up to 1,799 bytes for post-send
review. Trimming previews never shortens the message sent by Android.
Live transcription needs an internet connection; once queued, delivery can
retry if the phone goes offline.

The preview adapts Live Speech's layout; review uses Long Text Layer from
[the shared components](https://github.com/ealang/pebble-live-transcription-demo/tree/0fe2d9d0bc9e6d4f34ef9caaf5c1ea6d2c7ee41a).

## Building

Requires the [Pebble SDK](https://developer.repebble.com/sdk/) with microphone
streaming support (tested with 4.44).

```
npm ci
pebble build
node --test
pebble install --phone <phone-ip>
```
