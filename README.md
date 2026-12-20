# Agent Relay (system dictation)

Dictate a message on a Pebble and send the transcript to a webhook. This
version uses Pebble's system dictation, not microphone streaming. It has
its own watchapp ID and settings, so it can run alongside the streaming version of Agent Relay.

## Setup

Install the `legacy` branch’s `.pbw` and open **Agent Relay** settings in the
Pebble phone app. Choose a destination:

- **[Agent Relay for Android](https://github.com/ealang/pebble-agent-relay-android):**
  enable its webhook server. Keep `http://127.0.0.1:8911/index` unless you
  changed the port. Copy the **header value** from Android and paste it
  into **Bearer header**, including the word `Bearer`.
- **Another webhook:** use its full HTTPS URL. Leave the header blank if the
  endpoint does not require bearer authentication. HTTP is allowed only
  for a server on the phone itself.

Save the settings. The header stays visible when you reopen the form and
is sent to the configured URL, even if you change it. Both values stay in the
phone app's local settings and are not copied to the watch. System dictation
must work on the paired phone; the Agent Relay Android app is optional.

## Using it

Open the watchapp and dictate. By default the message goes out after a
two-second review. Up or Down stops the countdown and scrolls. Select sends
immediately. Back starts a new dictation; it cannot recall a pending POST.

In settings you can change the delay, skip review, or require Select for
every send. Automatic sends can leave the transcript on screen. A short
vibration means the webhook accepted the message, not that a downstream
service delivered it. On a send error, press a button to return to review.
Select retries the same transcript.

## Webhook contract

The phone sends a POST with `Content-Type: application/x-www-form-urlencoded`
and, if configured, `Authorization: Bearer <token>`. The form fields are:

- `transcription`: the dictated text
- `recordedAt`: capture time in Unix milliseconds, with one-second precision
- `client`: `pebble-watch`

Return HTTP 2xx within eight seconds to acknowledge receipt. The response
body is ignored. A timeout does not prove the request failed. Receivers
should deduplicate retries using the client, timestamp and text.

## Building and testing

With the [Pebble SDK](https://developer.repebble.com/sdk/) and Node.js:

```
npm ci
pebble build
node --test
pebble install --phone <phone-ip>
```

The tests run the built phone JavaScript with simulated watch and HTTP
events. The bundle targets basalt, chalk, diorite, emery, flint and gabbro.
