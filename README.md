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

- **Listening:** speak and scroll through the live text. Select finishes and
  sends; Back cancels. Scroll to the bottom to follow new words again.
- **Offline (Transcription unavailable):** the notice replaces the live preview.
  Keep speaking. The phone continues recording; Select submits and Back cancels.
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
