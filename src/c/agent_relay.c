#include <pebble.h>

#define STATUS_MAX 96

// How long the review screen waits before sending on its own, in seconds.
// Set from the phone's settings page and persisted on the watch. 0 sends
// without showing the review; REVIEW_DELAY_MANUAL never sends on its own.
#define REVIEW_DELAY_DEFAULT_S 2
#define REVIEW_DELAY_MAX_S 5
#define REVIEW_DELAY_MANUAL 255
// Keys 1 and 2 were used by earlier builds and are not reused.
#define PERSIST_KEY_REVIEW_DELAY 3
#define PERSIST_KEY_SENT_SCREEN 4
#define PERSIST_KEY_STREAMING 5
// The microphone stream exists only in the current SDK; the older watches'
// SDK is frozen without it, and they keep the firmware's dictation.
#if !defined(PBL_SDK_FROZEN)
#define STREAM_BUILD 1
#else
#define STREAM_BUILD 0
#endif
// A streamed recording shows its last 300 words or so; older text goes as
// newer arrives. A dictated transcript is the firmware's, and shorter.
#define TRANSCRIPT_MAX (STREAM_BUILD ? 1800 : 512)
// How much goes at once when the oldest text has to make room, so that the
// start of the text does not move with every new word.
#define TRANSCRIPT_DROP 200
// The most text the phone sends in one message, in bytes.
#define STREAM_CHUNK_MAX 256
// Starting the stream is retried while the window is still sliding in, and
// while the phone's JavaScript, which receives the audio, is still starting.
#define STREAM_START_TRIES 12
#define STREAM_RETRY_MS 500
// What the watch tells the phone's JavaScript about the recording.
#define STREAM_CMD_END 1
#define STREAM_CMD_CANCEL 2
#define IDLE_EXIT_MS 30000
// How many times a transcript is sent before the phone's silence is reported.
// The firmware gives each send 10 s for the phone's Ack.
#define SEND_ATTEMPTS 2
// How long the phone has, once it has the transcript, to say whether the
// companion app took it.
#define SEND_ANSWER_MS 15000
// The footer is a black strip along the bottom of the review screen:
// "Not yet sent", "Sending..." or "Sent".
#define FOOTER_HEIGHT 20
// The countdown is a rounded bar in the style of the firmware's progress bar,
// drawn over the text just above the footer. It takes the same share of the
// screen's width at its height on every watch, and the system progress bar's
// height.
#define BAR_TICK_MS 50
#define BAR_GAP 4
#define BAR_WIDTH_PERCENT 60
#define BAR_HEIGHT PBL_IF_COLOR_ELSE(6, 7)
// Round screens leave a blank margin above the text so the first line is not
// cut by the curve. The firmware's dictation review uses the status bar height
// there; without a clock, chalk fits a line more with 8 px less, while gabbro
// gains nothing short of a cramped first line.
#define TOP_MARGIN PBL_PLATFORM_SWITCH(PBL_PLATFORM_TYPE_CURRENT, 0, 0, 16, 0, 0, 0, STATUS_BAR_LAYER_HEIGHT)
// On round screens the footer sits this far above the bottom, where the screen
// is wide enough for its text, and the black runs on down to the edge.
#define FOOTER_LIFT PBL_IF_ROUND_ELSE(12, 0)
// Height of the box the transcript is measured in; comfortably more than
// TRANSCRIPT_MAX characters can fill at the largest font on the narrowest screen.
#define TEXT_MAX_HEIGHT 8000

static Window *s_window;
// Shown first when the phone launches the app; see prv_gate_push.
static Window *s_gate_window;
static TextLayer *s_gate_text;
static TextLayer *s_status_layer;
static ScrollLayer *s_scroll_layer;
static TextLayer *s_transcript_layer;
// Draws the footer strip and the countdown bar; see prv_footer_update.
static Layer *s_footer_layer;
// A microphone in the middle of the screen: listening, nothing heard yet.
static Layer *s_mic_layer;
// The countdown bar, and the top of the footer strip, in s_footer_layer's
// coordinates.
static GRect s_bar;
static int16_t s_footer_y;
// The standard action bar, as on the firmware's dictation review, with that
// screen's own icons recoloured black. Its background is clear, so it is
// invisible except for icons, which appear only for what the buttons do.
static ActionBarLayer *s_action_bar;
static GBitmap *s_icon_check;
static GBitmap *s_icon_up;
static GBitmap *s_icon_down;

static char s_status_text[STATUS_MAX];
static char s_transcript[TRANSCRIPT_MAX];

// One line of the chosen font, measured at load. Everything sized to the text
// (status box, descender padding, scroll step) derives from this.
static int16_t s_line_height;

static uint32_t s_review_delay_s = REVIEW_DELAY_DEFAULT_S;

// Every screen is the same window: either centered status text, or the
// review screen, which is the scrollable transcript with the action bar and
// a strip along the bottom. What the window shows is derived in prv_render
// from three pieces of state: the screen, the send, and the countdown.
typedef enum {
  // "Loading..." under the firmware's dictation UI. Back exits.
  ScreenLoading,
  // Dictation heard nothing: a placeholder. Back records again, Select exits.
  ScreenNoSpeech,
  // Why dictation failed. Back exits.
  ScreenDictationFailed,
  // The transcript. The footer shows the send's state; Select sends, or
  // stops a running countdown; Back records again, abandoning any send.
  ScreenReview,
  // Why the send failed. Any button returns to the review, to send again.
  ScreenSendFailed,
  // The microphone is streaming to the phone. It looks like the review: the
  // text is what the phone has heard so far, kept scrolled to its end, and
  // the footer says whether it is listening. Select ends the recording, and
  // the phone sends what it heard; Back discards it and exits.
  ScreenStream,
} Screen;

static Screen s_screen;

// The send: NotSent until prv_send, InFlight until the phone answers, Sent
// once it says the companion app has the transcript. The transcript goes to
// the app's JavaScript on the phone, which posts it to the companion app and
// answers with the transcript's stamp, and an error if there was one. A
// failure shows ScreenSendFailed and the state goes back to NotSent on the
// way out of it.
typedef enum {
  SendNotSent,
  SendInFlight,
  SendSent,
} SendState;

static SendState s_send;
// How many times the current send has been put in the outbox.
static uint8_t s_send_attempts;
// A send the user chose with Select needs no more confirmation, so the app
// exits on the Ack. An auto-send stays up as the sent screen if that
// setting is on.
static bool s_send_exit_on_ack;
// The outbox callbacks carry nothing that says which send they are for. Each
// send gets a token, and the token of the message in the outbox is kept; a
// callback whose token is stale belongs to a send that was abandoned by Back,
// and only frees the outbox for the current one. A send cannot be cancelled,
// so an abandoned one may still reach the phone.
static uint8_t s_send_token;
static uint8_t s_outbox_token;
// When the transcript was captured, sent with it as the companion's dedupe
// key: every attempt to send the same transcript carries the same value, and
// the phone's answer carries it back.
static uint32_t s_recorded_at;
// Runs out if the phone has the transcript and never answers.
static AppTimer *s_answer_timer;

// The countdown: a timer that calls prv_send once when the bar fills, and is
// cancelled by any input. It is measured from the clock rather than counted
// in ticks, so timer latency does not stretch it. Its length is fixed when it
// starts, so a setting saved meanwhile cannot change it partway through.
static AppTimer *s_bar_timer;
static uint64_t s_bar_start_ms;
static uint32_t s_bar_total_ms;
// Whether an unconfirmed send (countdown ran out, or no review at all) leaves
// the transcript up. Set from the phone's settings page.
static bool s_sent_screen_enabled = true;
// Closes the app after IDLE_EXIT_MS without input where nothing is about to
// happen: a paused or sent review, or no speech. Nothing is sent. Failures
// stay up until a button so they can be read.
static AppTimer *s_idle_timer;
// Set once the app has asked to close, so a callback that lands during the
// exit animation does not touch layers that are being torn down.
static bool s_exiting;

// The icons currently on the action bar, so an unchanged icon is not
// animated in again.
static const GBitmap *s_bar_icons[NUM_BUTTONS];

static DictationSession *s_dictation;

// Whether to stream the microphone to the phone instead of using dictation.
// Set by the phone once a companion token is saved in the settings.
static bool s_streaming;
// The watch's microphone is running.
static bool s_stream_started;
// Bytes of text taken in since the phone last replaced it; where the next
// piece is expected to start.
static uint32_t s_stream_received;
// The newest words are kept in view; off while the user has scrolled back.
static bool s_stream_follow;
// The transcript is being laid out, which moves the scroll offset itself.
static bool s_laying_out;
// The recording has been ended with Select; the phone is finishing the text
// and sending it, and will say when it has.
static bool s_stream_ended;
#if STREAM_BUILD
// The stream is to be started again when the app regains focus.
static bool s_stream_resume;
static uint8_t s_stream_tries;
static AppTimer *s_stream_timer;
#endif
// A control message, not a transcript, is in the outbox.
static bool s_outbox_control;

// The firmware's body text font for the watch's Text Size setting, as used
// by notifications and its own dictation screen (TextStyleFont_Body). Medium
// is bold there too. Extra Large uses Gothic 36, which apps cannot load, so
// it falls back to the Large font.
static GFont prv_content_font(void) {
  switch (preferred_content_size()) {
    case PreferredContentSizeSmall:
      return fonts_get_system_font(FONT_KEY_GOTHIC_18);
    case PreferredContentSizeMedium:
      return fonts_get_system_font(FONT_KEY_GOTHIC_24_BOLD);
    default:
      return fonts_get_system_font(FONT_KEY_GOTHIC_28);
  }
}

static int16_t prv_measure_line_height(GFont font) {
  return graphics_text_layout_get_content_size("Ag", font, GRect(0, 0, 1000, 1000),
                                               GTextOverflowModeWordWrap, GTextAlignmentLeft).h;
}

// The current time in milliseconds, for timing the countdown.
static uint64_t prv_now_ms(void) {
  time_t seconds;
  uint16_t ms;
  time_ms(&seconds, &ms);
  return (uint64_t) seconds * 1000 + ms;
}

static void prv_exit(bool animated) {
  s_exiting = true;
  window_stack_pop_all(animated);
}

static void prv_idle_exit(void *context) {
  prv_exit(false);
}

static bool prv_counting(void) {
  return s_bar_timer != NULL;
}

static void prv_countdown_cancel(void) {
  if (s_bar_timer) {
    app_timer_cancel(s_bar_timer);
    s_bar_timer = NULL;
  }
}

static void prv_cancel_idle(void) {
  if (s_idle_timer) {
    app_timer_cancel(s_idle_timer);
    s_idle_timer = NULL;
  }
}

// Starts the idle timeout over; called on every state change and input.
static void prv_restart_idle(void) {
  prv_cancel_idle();
  bool idle_review = s_screen == ScreenReview && !prv_counting() && s_send != SendInFlight;
  bool idle_stream = s_screen == ScreenStream && s_stream_ended;
  if (idle_review || idle_stream || s_screen == ScreenNoSpeech) {
    s_idle_timer = app_timer_register(IDLE_EXIT_MS, prv_idle_exit, NULL);
  }
}

static void prv_set_bar_icon(ButtonId button, const GBitmap *icon) {
  if (s_bar_icons[button] == icon) {
    return;
  }
  s_bar_icons[button] = icon;
  if (icon) {
    action_bar_layer_set_icon_animated(s_action_bar, button, icon, true);
  } else {
    action_bar_layer_clear_icon(s_action_bar, button);
  }
}

// The check appears only when Select would send: a paused review, not the
// countdown or once a send is under way. The countdown shows no icons at
// all, since every button there only stops it. Otherwise Up/Down arrows
// appear when there is more text that way.
static void prv_update_action_bar(void) {
  bool can_send = (s_screen == ScreenReview && s_send == SendNotSent) ||
                  (s_screen == ScreenStream && !s_stream_ended);
  prv_set_bar_icon(BUTTON_ID_SELECT, can_send ? s_icon_check : NULL);
  GPoint offset = scroll_layer_get_content_offset(s_scroll_layer);
  int16_t visible_h = layer_get_bounds(scroll_layer_get_layer(s_scroll_layer)).size.h;
  int16_t content_h = scroll_layer_get_content_size(s_scroll_layer).h;
  prv_set_bar_icon(BUTTON_ID_UP, offset.y < 0 ? s_icon_up : NULL);
  prv_set_bar_icon(BUTTON_ID_DOWN, offset.y + content_h > visible_h ? s_icon_down : NULL);
}

// The strip's text on the review screen; the countdown draws its bar above it.
static const char *prv_footer_text(void) {
  if (s_screen == ScreenStream) {
    // Listening has no words for it: the microphone drawing, then the text.
    return s_stream_ended ? "Sending..." : s_stream_started ? NULL : "Connecting...";
  }
  if (s_screen != ScreenReview) {
    return NULL;
  }
  switch (s_send) {
    case SendNotSent:
      return "Not yet sent";
    case SendInFlight:
      return "Sending...";
    case SendSent:
      return "Sent";
  }
  return NULL;
}

// Brings the window into line with the state. Nothing else touches what the
// layers show, so every transition is a state change followed by this.
static void prv_render(void) {
  bool review = s_screen == ScreenReview || s_screen == ScreenStream;
  layer_set_hidden(text_layer_get_layer(s_status_layer), review);
  layer_set_hidden(scroll_layer_get_layer(s_scroll_layer), !review);
  layer_set_hidden(action_bar_layer_get_layer(s_action_bar), !review);
  layer_set_hidden(s_footer_layer, !review);
  layer_mark_dirty(s_footer_layer);
  layer_set_hidden(s_mic_layer, !(s_screen == ScreenStream && s_stream_started &&
                                  !s_stream_ended && s_transcript[0] == '\0'));
  prv_update_action_bar();
  prv_restart_idle();
}

static void prv_set_screen(Screen screen) {
  s_screen = screen;
  prv_render();
}

static void prv_show_status(Screen screen, const char *text) {
  strncpy(s_status_text, text, STATUS_MAX - 1);
  s_status_text[STATUS_MAX - 1] = '\0';
  text_layer_set_text(s_status_layer, s_status_text);
  prv_set_screen(screen);
}

// Every failure ends here: a double vibe, and the reason stays on screen
// until a button so it can actually be read. Each message names one
// condition.
static void prv_fail(Screen screen, const char *text) {
  vibes_double_pulse();
  prv_show_status(screen, text);
}

// Any interaction cancels the auto-send.
static void prv_pause_review(void) {
  if (prv_counting()) {
    prv_countdown_cancel();
    prv_render();
  }
}

// Also reached by a touch drag, which moves the content without any click:
// that stops a countdown, and resets the idle timeout, like Up/Down do.
static void prv_scroll_offset_changed(ScrollLayer *scroll_layer, void *context) {
  GPoint offset = scroll_layer_get_content_offset(scroll_layer);
  if (offset.y != 0) {
    prv_pause_review();
  }
  if (s_screen == ScreenStream && !s_laying_out) {
    // Scrolled back, the text stays put as more arrives; back at the end,
    // it follows again.
    int16_t visible_h = layer_get_bounds(scroll_layer_get_layer(scroll_layer)).size.h;
    s_stream_follow = offset.y + scroll_layer_get_content_size(scroll_layer).h <= visible_h;
  }
  prv_restart_idle();
  prv_update_action_bar();
}

// --- Send --------------------------------------------------------------------

static const char *prv_app_message_text(AppMessageResult result) {
  static char buf[32];
  switch (result) {
    case APP_MSG_SEND_TIMEOUT:
      return "No reply from phone";
    case APP_MSG_SEND_REJECTED:
      return "Phone rejected the message";
    case APP_MSG_NOT_CONNECTED:
      return "Not sent: phone not connected";
    case APP_MSG_APP_NOT_RUNNING:
      return "Phone app not running";
    case APP_MSG_BUFFER_OVERFLOW:
      return "Message too large";
    default:
      snprintf(buf, sizeof(buf), "AppMessage error %d", (int) result);
      return buf;
  }
}

static void prv_answer_cancel(void) {
  if (s_answer_timer) {
    app_timer_cancel(s_answer_timer);
    s_answer_timer = NULL;
  }
}

static void prv_send_failed(const char *text) {
  prv_answer_cancel();
  s_send = SendNotSent;
  prv_fail(ScreenSendFailed, text);
}

// Puts the transcript in the outbox. If an abandoned send is still waiting
// for its answer, the outbox is busy; its callback starts this one.
static void prv_send_now(void) {
  DictionaryIterator *out;
  AppMessageResult result = app_message_outbox_begin(&out);
  if (result == APP_MSG_BUSY) {
    return;
  }
  if (result != APP_MSG_OK) {
    prv_send_failed(prv_app_message_text(result));
    return;
  }
  if (dict_write_cstring(out, MESSAGE_KEY_TRANSCRIPT, s_transcript) != DICT_OK ||
      dict_write_uint32(out, MESSAGE_KEY_RECORDED_AT, s_recorded_at) != DICT_OK) {
    prv_send_failed("Transcript too large");
    return;
  }
  result = app_message_outbox_send();
  if (result != APP_MSG_OK) {
    prv_send_failed(prv_app_message_text(result));
    return;
  }
  s_outbox_token = s_send_token;
  s_send_attempts++;
}

// Starts sending the transcript on screen. The review stays up, its footer
// reading "Sending...".
static void prv_send(bool chosen_with_select) {
  s_send = SendInFlight;
  s_send_token++;
  s_send_attempts = 0;
  s_send_exit_on_ack = chosen_with_select || !s_sent_screen_enabled;
  prv_answer_cancel();
  prv_countdown_cancel();
  prv_render();
  prv_send_now();
}

// Forgets the send in progress, if any: its outbox callback is then stale.
static void prv_send_abandon(void) {
  prv_answer_cancel();
  s_send = SendNotSent;
  s_send_token++;
}

// The outbox is free again after an abandoned send. If the current one was
// waiting for it, it goes now.
static void prv_stale_outbox_done(void) {
  if (s_send == SendInFlight) {
    prv_send_now();
  }
}

static void prv_answer_timeout(void *context) {
  s_answer_timer = NULL;
  if (s_send == SendInFlight) {
    prv_send_failed("No answer from the phone app");
  }
}

// The phone's answer to the send in progress. The companion app has the
// transcript durably queued; a short vibe confirms it without looking.
static void prv_send_answered(const char *error) {
  if (error) {
    prv_send_failed(error);
    return;
  }
  prv_answer_cancel();
  vibes_short_pulse();
  if (s_send_exit_on_ack) {
    prv_exit(false);
    return;
  }
  s_send = SendSent;
  prv_render();
}

// The phone has the transcript; its answer says what became of it. The
// answer can overtake this callback, and then there is nothing to wait for.
static void prv_outbox_sent(DictionaryIterator *iter, void *context) {
  if (s_exiting) {
    return;
  }
  if (s_outbox_control) {
    s_outbox_control = false;
    return;
  }
  if (s_outbox_token != s_send_token) {
    prv_stale_outbox_done();
    return;
  }
  if (s_send == SendInFlight && !s_answer_timer) {
    s_answer_timer = app_timer_register(SEND_ANSWER_MS, prv_answer_timeout, NULL);
  }
}

// The phone's silence is the one failure worth another go: the message or
// its Ack can be lost, or the phone's handlers can take longer than the
// firmware's 10 s to come up. The companion app ignores a repeat.
static void prv_outbox_failed(DictionaryIterator *iter, AppMessageResult reason, void *context) {
  if (s_exiting) {
    return;
  }
  if (s_outbox_control) {
    s_outbox_control = false;
    if (s_screen == ScreenStream) {
      prv_fail(ScreenDictationFailed, prv_app_message_text(reason));
    }
    return;
  }
  if (s_outbox_token != s_send_token) {
    prv_stale_outbox_done();
    return;
  }
  if (reason == APP_MSG_SEND_TIMEOUT && s_send_attempts < SEND_ATTEMPTS) {
    prv_send_now();
    return;
  }
  prv_send_failed(prv_app_message_text(reason));
}

// --- Review screen -----------------------------------------------------------

#if defined(PBL_ROUND)
static int32_t prv_isqrt(int32_t n) {
  int32_t x = 0;
  while ((x + 1) * (x + 1) <= n) {
    x++;
  }
  return x;
}
#endif

// Milliseconds since the countdown started, capped at its length.
static uint32_t prv_bar_elapsed_ms(void) {
  uint64_t elapsed = prv_now_ms() - s_bar_start_ms;
  return elapsed < s_bar_total_ms ? (uint32_t) elapsed : s_bar_total_ms;
}

static void prv_footer_update(Layer *layer, GContext *ctx) {
  GRect bounds = layer_get_bounds(layer);
  const char *footer = prv_footer_text();
  if (footer) {
    GRect strip = GRect(0, s_footer_y, bounds.size.w, bounds.size.h - s_footer_y);
    graphics_context_set_fill_color(ctx, GColorBlack);
    graphics_fill_rect(ctx, strip, 0, GCornerNone);
    graphics_context_set_text_color(ctx, GColorWhite);
    strip.origin.y += 1;
    strip.size.h = FOOTER_HEIGHT;
    graphics_draw_text(ctx, footer, fonts_get_system_font(FONT_KEY_GOTHIC_14_BOLD), strip,
                       GTextOverflowModeFill, GTextAlignmentCenter, NULL);
  }
  if (!prv_counting()) {
    return;
  }
  // Colours as on the firmware's dictation screen: black on dark grey, or an
  // outlined white track on black-and-white watches.
  GRect bar = s_bar;
  const int16_t radius = bar.size.h / 2;
  graphics_context_set_fill_color(ctx, PBL_IF_COLOR_ELSE(GColorDarkGray, GColorWhite));
  graphics_fill_rect(ctx, bar, radius, GCornersAll);
  graphics_context_set_fill_color(ctx, GColorBlack);
  GRect filled = bar;
  filled.size.w = bar.size.w * prv_bar_elapsed_ms() / s_bar_total_ms;
  if (filled.size.w > 0) {
    graphics_fill_rect(ctx, filled, filled.size.w < 2 * radius ? filled.size.w / 2 : radius,
                       GCornersAll);
  }
#if !defined(PBL_COLOR)
  graphics_context_set_stroke_color(ctx, GColorBlack);
  graphics_draw_round_rect(ctx, bar, radius);
#endif
}

// A capsule in a cradle on a stand, centred on the screen.
static void prv_mic_update(Layer *layer, GContext *ctx) {
  GPoint c = grect_center_point(&GRect(0, 0, layer_get_bounds(layer).size.w,
                                       layer_get_bounds(layer).size.h));
  graphics_context_set_fill_color(ctx, GColorBlack);
  graphics_context_set_stroke_color(ctx, GColorBlack);
  graphics_context_set_stroke_width(ctx, 3);
  graphics_fill_rect(ctx, GRect(c.x - 8, c.y - 24, 16, 30), 8, GCornersAll);
  graphics_draw_arc(ctx, GRect(c.x - 14, c.y - 16, 28, 28), GOvalScaleModeFitCircle,
                    DEG_TO_TRIGANGLE(90), DEG_TO_TRIGANGLE(270));
  graphics_draw_line(ctx, GPoint(c.x, c.y + 12), GPoint(c.x, c.y + 21));
  graphics_draw_line(ctx, GPoint(c.x - 7, c.y + 21), GPoint(c.x + 7, c.y + 21));
}

static void prv_bar_tick(void *context) {
  if (prv_bar_elapsed_ms() >= s_bar_total_ms) {
    s_bar_timer = NULL;
    prv_send(false);
    return;
  }
  layer_mark_dirty(s_footer_layer);
  s_bar_timer = app_timer_register(BAR_TICK_MS, prv_bar_tick, NULL);
}

static void prv_countdown_start(uint32_t total_ms) {
  s_bar_start_ms = prv_now_ms();
  s_bar_total_ms = total_ms;
  s_bar_timer = app_timer_register(BAR_TICK_MS, prv_bar_tick, NULL);
  prv_render();
}

typedef enum {
  ScrollToStart,
  ScrollToEnd,
  // Where it was, as far as the new text allows.
  ScrollKept,
} ScrollTo;

// Lays out the transcript in the scrollable area.
static void prv_layout_transcript(ScrollTo scroll_to) {
  s_laying_out = true;
  int16_t kept = scroll_layer_get_content_offset(s_scroll_layer).y;
  text_layer_set_text(s_transcript_layer, s_transcript);

  // The firmware measures text within the layer's current bounds, so grow the
  // layer back to its full measuring height first; otherwise a retake that is
  // longer than the previous transcript is clipped to the old size.
  GRect frame = layer_get_frame(text_layer_get_layer(s_transcript_layer));
  text_layer_set_size(s_transcript_layer, GSize(frame.size.w, TEXT_MAX_HEIGHT));
  GSize content = text_layer_get_content_size(s_transcript_layer);
  content.w = frame.size.w;
  // Paging rounds the scroll range up to whole pages, so on round screens
  // any room added under the text can tip it onto a blank extra page; the
  // pages already keep every line whole.
  int16_t scroll_h = frame.origin.y + content.h + PBL_IF_ROUND_ELSE(0, s_line_height / 2 + 4);
  content.h += s_line_height / 2;  // room for the last line's descenders
  text_layer_set_size(s_transcript_layer, content);
  scroll_layer_set_content_size(s_scroll_layer, GSize(content.w, scroll_h));
  int16_t visible_h = layer_get_bounds(scroll_layer_get_layer(s_scroll_layer)).size.h;
  int16_t end = 0;
  if (scroll_h > visible_h) {
    // Round screens scroll by whole pages; the last one holds the end.
    end = PBL_IF_ROUND_ELSE(-((scroll_h - 1) / visible_h) * visible_h, visible_h - scroll_h);
  }
  int16_t offset = scroll_to == ScrollToStart ? 0
                   : scroll_to == ScrollToEnd || kept < end ? end : kept;
  scroll_layer_set_content_offset(s_scroll_layer, GPoint(0, offset), false);
  s_laying_out = false;
}

// Shows the review of a finished transcript.
static void prv_show_transcript(void) {
  prv_layout_transcript(ScrollToStart);
  prv_set_screen(ScreenReview);
}

// Copies text into the transcript; if it is too long, its end is kept, cut
// between characters.
static void prv_set_transcript(const char *text) {
  size_t length = strlen(text);
  if (length > TRANSCRIPT_MAX - 1) {
    text += length - (TRANSCRIPT_MAX - 1);
    while ((*text & 0xC0) == 0x80) {
      text++;
    }
  }
  strncpy(s_transcript, text, TRANSCRIPT_MAX - 1);
  s_transcript[TRANSCRIPT_MAX - 1] = '\0';
}

static void prv_start_dictation(void);
static void prv_record(void);
static void prv_stream_end(void);
static void prv_stream_cancel(void);

// Returns from a send failure to the review, to try again or record again.
static void prv_leave_send_failed(void) {
  prv_set_screen(ScreenReview);
}

// Up and Down scroll like the firmware's scrolling screens; during the
// countdown they only stop it.
static void prv_scroll_click(ClickRecognizerRef recognizer, ClickHandler scroll) {
  switch (s_screen) {
    case ScreenStream:
      scroll(recognizer, s_scroll_layer);
      return;
    case ScreenReview:
      // During the countdown this pauses it and scrolls in the same press.
      prv_pause_review();
      prv_restart_idle();
      scroll(recognizer, s_scroll_layer);
      return;
    case ScreenSendFailed:
      prv_leave_send_failed();
      return;
    default:
      return;
  }
}

static void prv_up_click(ClickRecognizerRef recognizer, void *context) {
  prv_scroll_click(recognizer, scroll_layer_scroll_up_click_handler);
}

static void prv_down_click(ClickRecognizerRef recognizer, void *context) {
  prv_scroll_click(recognizer, scroll_layer_scroll_down_click_handler);
}

// Select pauses a running countdown like Up and Down; on a paused review it
// sends. Once sent, and on the no-speech screen, it just closes the app.
static void prv_select_click(ClickRecognizerRef recognizer, void *context) {
  switch (s_screen) {
    case ScreenReview:
      // During the countdown this sends at once rather than pausing.
      if (s_send == SendNotSent) {
        prv_send(true);
      } else if (s_send == SendSent) {
        prv_exit(false);
      }
      break;
    case ScreenSendFailed:
      prv_leave_send_failed();
      break;
    case ScreenNoSpeech:
      prv_exit(false);
      break;
    case ScreenStream:
      // Once ended, the phone's answer is what closes the screen.
      if (!s_stream_ended) {
        prv_stream_end();
      }
      break;
    default:
      break;
  }
}

// Back records again wherever there is a transcript to replace, even while
// it is still being sent, and otherwise exits.
static void prv_back_click(ClickRecognizerRef recognizer, void *context) {
  switch (s_screen) {
    case ScreenReview:
    case ScreenNoSpeech:
      prv_record();
      break;
    case ScreenSendFailed:
      prv_leave_send_failed();
      break;
    case ScreenStream:
      prv_stream_cancel();
      prv_exit(true);
      break;
    default:
      prv_exit(true);
      break;
  }
}

static void prv_click_config(void *context) {
  window_single_repeating_click_subscribe(BUTTON_ID_UP, 100, prv_up_click);
  window_single_repeating_click_subscribe(BUTTON_ID_DOWN, 100, prv_down_click);
  window_single_click_subscribe(BUTTON_ID_SELECT, prv_select_click);
  window_single_click_subscribe(BUTTON_ID_BACK, prv_back_click);
}

// --- Dictation and AppMessage ------------------------------------------------

// One message per firmware status, so a report from the field pins down
// which step failed. System error dialogs are off, so the first error ends
// the session instead of the firmware's own retry loop.
static const char *prv_dictation_failure_text(DictationSessionStatus status) {
  static char buf[32];
  switch (status) {
    case DictationSessionStatusFailureTranscriptionRejectedWithError:
      return "Exited after error";
    case DictationSessionStatusFailureSystemAborted:
      return "Dictation error";
    case DictationSessionStatusFailureConnectivityError:
      return "No connection";
    case DictationSessionStatusFailureDisabled:
      return "Voice disabled in phone app";
    case DictationSessionStatusFailureInternalError:
      return "Dictation internal error";
    case DictationSessionStatusFailureRecognizerError:
      return "Speech not recognized";
    default:
      snprintf(buf, sizeof(buf), "Dictation status %d", (int) status);
      return buf;
  }
}

static bool prv_is_blank(const char *text) {
  for (; text && *text; text++) {
    if (*text != ' ' && *text != '\n' && *text != '\t') {
      return false;
    }
  }
  return true;
}

// Nothing to send is not a failure: no vibe, and a placeholder, so Back
// records again and Select closes.
static void prv_no_speech(void) {
  prv_show_status(ScreenNoSpeech, "[No speech detected]");
}

static void prv_dictation_callback(DictationSession *session, DictationSessionStatus status,
                                   char *transcription, void *context) {
  if (s_exiting) {
    return;
  }
  if (status == DictationSessionStatusSuccess) {
    if (prv_is_blank(transcription)) {
      prv_no_speech();
      return;
    }
    strncpy(s_transcript, transcription, TRANSCRIPT_MAX - 1);
    s_transcript[TRANSCRIPT_MAX - 1] = '\0';
    s_recorded_at = (uint32_t) time(NULL);
    // The one place the review delay is read: it decides how the review
    // starts, and nothing after this differs between the settings.
    prv_show_transcript();
    if (s_review_delay_s == 0) {
      prv_send(false);
    } else if (s_review_delay_s != REVIEW_DELAY_MANUAL) {
      prv_countdown_start(s_review_delay_s * 1000);
    }
    return;
  }
  if (status == DictationSessionStatusFailureNoSpeechDetected) {
    prv_no_speech();
    return;
  }
  if (status == DictationSessionStatusFailureTranscriptionRejected) {
    // The user backed out; nothing to report.
    prv_exit(false);
    return;
  }
  prv_fail(ScreenDictationFailed, prv_dictation_failure_text(status));
}

// Shows our placeholder, then asks the firmware to push its voice screen on
// top. If that refuses (Bluetooth down at this instant), no callback ever
// comes, so the refusal is reported here rather than left as "Loading...".
static void prv_start_dictation(void) {
  prv_send_abandon();
  prv_countdown_cancel();
  prv_show_status(ScreenLoading, "Loading...");
  DictationSessionStatus status = dictation_session_start(s_dictation);
  if (status != DictationSessionStatusSuccess) {
    prv_fail(ScreenDictationFailed, prv_dictation_failure_text(status));
  }
}

// --- Microphone stream ---------------------------------------------------------

// The watch streams its microphone to the phone, where the app's JavaScript
// passes it to the companion app; what the companion has heard so far comes
// back as text and is shown as it arrives.

// Tells the phone's JavaScript the recording is over or abandoned.
static void prv_stream_command(uint8_t command) {
  DictionaryIterator *out;
  if (app_message_outbox_begin(&out) != APP_MSG_OK) {
    return;
  }
  dict_write_uint8(out, MESSAGE_KEY_STREAM_CMD, command);
  if (app_message_outbox_send() == APP_MSG_OK) {
    s_outbox_control = true;
  }
}

#if STREAM_BUILD

// The stream calls arrived in firmware 4.43; on anything older they would
// jump off the end of the firmware's function table.
static bool prv_stream_available(void) {
  WatchInfoVersion v = watch_info_get_firmware_version();
  return v.major > 4 || (v.major == 4 && v.minor >= 43);
}

static void prv_stream_cancel_timer(void) {
  if (s_stream_timer) {
    app_timer_cancel(s_stream_timer);
    s_stream_timer = NULL;
  }
}

static void prv_stream_try(void *context);

// Tries again shortly, or reports why the stream cannot run.
static void prv_stream_retry(const char *what, int code) {
  if (s_stream_tries < STREAM_START_TRIES) {
    s_stream_tries++;
    s_stream_timer = app_timer_register(STREAM_RETRY_MS, prv_stream_try, NULL);
    return;
  }
  static char buf[40];
  snprintf(buf, sizeof(buf), "%s (%d)", what, code);
  prv_fail(ScreenDictationFailed, buf);
}

static void prv_stream_started(void *context) {
  if (s_exiting || s_screen != ScreenStream || s_stream_ended) {
    return;
  }
  s_stream_tries = 0;
  s_stream_started = true;
  prv_render();
}

static void prv_stream_stopped(MicStreamStopReason reason, void *context) {
  if (s_exiting || s_screen != ScreenStream || s_stream_ended) {
    return;
  }
  s_stream_started = false;
  prv_render();
  if (reason == MicStreamStopReasonFocusLost) {
    // A notification took the screen; carry on when it goes.
    s_stream_resume = true;
    return;
  }
  // The phone refuses a stream until the app's JavaScript is running.
  prv_stream_retry("Microphone stream stopped", (int) reason);
}

static void prv_stream_try(void *context) {
  s_stream_timer = NULL;
  if (s_exiting || s_screen != ScreenStream || s_stream_ended) {
    return;
  }
  MicStreamStartResult result = mic_stream_to_phone_start(
      (MicStreamHandlers){.started = prv_stream_started, .stopped = prv_stream_stopped}, NULL);
  if (result == MicStreamStartOk) {
    return;
  }
  if (result == MicStreamStartErrNotForeground || result == MicStreamStartErrBusy) {
    prv_stream_retry("Microphone busy", (int) result);
    return;
  }
  static char buf[40];
  snprintf(buf, sizeof(buf), "Microphone stream failed (%d)", (int) result);
  prv_fail(ScreenDictationFailed, buf);
}

static void prv_stream_focus(bool in_focus) {
  if (in_focus && s_stream_resume) {
    s_stream_resume = false;
    s_stream_tries = 0;
    prv_stream_try(NULL);
  }
}

static void prv_stream_begin(void) {
  prv_send_abandon();
  prv_countdown_cancel();
  prv_stream_cancel_timer();
  s_stream_started = false;
  s_stream_ended = false;
  s_stream_resume = false;
  s_stream_tries = 0;
  s_stream_follow = true;
  s_transcript[0] = '\0';
  s_stream_received = 0;
  prv_layout_transcript(ScrollToStart);
  prv_set_screen(ScreenStream);
  prv_stream_try(NULL);
}

static void prv_stream_halt(void) {
  prv_stream_cancel_timer();
  s_stream_resume = false;
  mic_stream_to_phone_stop();
}

#else

static bool prv_stream_available(void) { return false; }
static void prv_stream_begin(void) {}
static void prv_stream_halt(void) {}

#endif

// Select: the recording is over. The phone finishes the text, sends it, and
// answers with STREAM_DONE; see prv_stream_done.
static void prv_stream_end(void) {
  prv_stream_halt();
  s_stream_started = false;
  s_stream_ended = true;
  prv_stream_command(STREAM_CMD_END);
  prv_render();
}

// Back: nothing is kept. After Select this still stops the send, if the
// phone has not finished the text yet.
static void prv_stream_cancel(void) {
  prv_stream_halt();
  prv_stream_command(STREAM_CMD_CANCEL);
}

static void prv_stream_show(void) {
  prv_layout_transcript(s_stream_follow ? ScrollToEnd : ScrollKept);
  prv_render();
}

// The text so far, in place of whatever is shown: the start of a recording,
// or the phone putting right a copy it no longer trusts.
static void prv_stream_text(const char *text) {
  prv_set_transcript(text);
  s_stream_received = strlen(text);
  prv_stream_show();
}

// Adds to the end of the transcript, the oldest text making room.
static void prv_append_transcript(const char *text) {
  size_t have = strlen(s_transcript);
  size_t add = strlen(text);
  if (add > TRANSCRIPT_MAX - 1 - 3) {
    prv_set_transcript(text);
    return;
  }
  if (have + add > TRANSCRIPT_MAX - 1) {
    size_t drop = have + add + 3 - (TRANSCRIPT_MAX - 1) + TRANSCRIPT_DROP;
    if (drop > have) {
      drop = have;
    }
    // On to the start of a word, which is also never inside a character.
    while (drop < have && s_transcript[drop] != ' ') {
      drop++;
    }
    if (drop < have) {
      drop++;
    }
    memmove(s_transcript + 3, s_transcript + drop, have - drop + 1);
    memcpy(s_transcript, "...", 3);
    have = have - drop + 3;
  }
  memcpy(s_transcript + have, text, add + 1);
}

// More of what the phone has heard, starting `offset` bytes into the text.
// A message the phone sends again, not knowing it arrived, adds nothing
// twice: only what lies past the text already here is taken.
static void prv_stream_append(const char *text, uint32_t offset) {
  size_t length = strlen(text);
  if (offset > s_stream_received || offset + length <= s_stream_received) {
    return;
  }
  text += s_stream_received - offset;
  s_stream_received = offset + length;
  prv_append_transcript(text);
  prv_stream_show();
}

// The phone has the finished text and has queued it to be sent: the same
// short vibe and exit as a send chosen with Select. If it heard nothing,
// nothing was sent.
static void prv_stream_done(bool heard) {
  prv_stream_halt();
  if (!heard) {
    prv_no_speech();
    return;
  }
  vibes_short_pulse();
  prv_exit(false);
}

// Starts a recording, by whichever means this watch is set to use.
static void prv_record(void) {
  if (s_streaming && prv_stream_available()) {
    prv_stream_begin();
  } else {
    prv_start_dictation();
  }
}

// --- Settings ----------------------------------------------------------------

static bool prv_review_delay_is_valid(int32_t seconds) {
  return (seconds >= 0 && seconds <= REVIEW_DELAY_MAX_S) || seconds == REVIEW_DELAY_MANUAL;
}

static void prv_load_settings(void) {
  s_streaming = persist_read_bool(PERSIST_KEY_STREAMING);
  if (persist_exists(PERSIST_KEY_SENT_SCREEN)) {
    s_sent_screen_enabled = persist_read_bool(PERSIST_KEY_SENT_SCREEN);
  }
  if (persist_exists(PERSIST_KEY_REVIEW_DELAY)) {
    int32_t stored = persist_read_int(PERSIST_KEY_REVIEW_DELAY);
    if (prv_review_delay_is_valid(stored)) {
      s_review_delay_s = stored;
    }
  }
}

// The phone pushes the settings whenever they are saved. A value is written
// only when it changed, or was never stored (so a later change of default
// cannot override the user's choice).
static void prv_inbox_received(DictionaryIterator *iter, void *context) {
  Tuple *streaming = dict_find(iter, MESSAGE_KEY_STREAMING);
  if (streaming) {
    bool enabled = streaming->value->int32 != 0;
    if (enabled != s_streaming) {
      s_streaming = enabled;
      persist_write_bool(PERSIST_KEY_STREAMING, enabled);
    }
  }
  if (s_screen == ScreenStream && s_window && !s_exiting) {
    Tuple *error = dict_find(iter, MESSAGE_KEY_STREAM_ERROR);
    Tuple *done = dict_find(iter, MESSAGE_KEY_STREAM_DONE);
    Tuple *text = dict_find(iter, MESSAGE_KEY_STREAM_TEXT);
    Tuple *more = dict_find(iter, MESSAGE_KEY_STREAM_APPEND);
    Tuple *offset = dict_find(iter, MESSAGE_KEY_STREAM_OFFSET);
    if (error) {
      prv_stream_halt();
      prv_fail(ScreenDictationFailed, error->value->cstring);
    } else if (done) {
      prv_stream_done(done->value->int32 != 0);
    } else if (text) {
      prv_stream_text(text->value->cstring);
    } else if (more && offset) {
      prv_stream_append(more->value->cstring, offset->value->uint32);
    }
  }
  Tuple *stamp = dict_find(iter, MESSAGE_KEY_SEND_STAMP);
  if (stamp && s_send == SendInFlight && stamp->value->uint32 == s_recorded_at && !s_exiting) {
    Tuple *error = dict_find(iter, MESSAGE_KEY_SEND_ERROR);
    prv_send_answered(error ? error->value->cstring : NULL);
  }
  Tuple *sent_screen = dict_find(iter, MESSAGE_KEY_SENT_SCREEN);
  if (sent_screen) {
    bool enabled = sent_screen->value->int32 != 0;
    if (enabled != s_sent_screen_enabled || !persist_exists(PERSIST_KEY_SENT_SCREEN)) {
      s_sent_screen_enabled = enabled;
      persist_write_bool(PERSIST_KEY_SENT_SCREEN, enabled);
    }
  }
  Tuple *tuple = dict_find(iter, MESSAGE_KEY_REVIEW_DELAY);
  if (!tuple) {
    return;
  }
  int32_t seconds = tuple->value->int32;
  if (!prv_review_delay_is_valid(seconds)) {
    return;
  }
  if ((uint32_t)seconds != s_review_delay_s || !persist_exists(PERSIST_KEY_REVIEW_DELAY)) {
    s_review_delay_s = seconds;
    persist_write_int(PERSIST_KEY_REVIEW_DELAY, seconds);
  }
}

// --- Window ------------------------------------------------------------------

static void prv_window_load(Window *window) {
  Layer *root = window_get_root_layer(window);
  GRect bounds = layer_get_bounds(root);
  GFont font = prv_content_font();
  s_line_height = prv_measure_line_height(font);

  // Up to four lines of status text, centered on screen; failure messages
  // can run long. Round screens inset further so the outer lines fit.
  int16_t status_h = s_line_height * 4;
  int16_t status_inset = PBL_IF_ROUND_ELSE(18, 4);
  s_status_layer = text_layer_create(
      GRect(status_inset, (bounds.size.h - status_h) / 2,
            bounds.size.w - 2 * status_inset, status_h));
  text_layer_set_text_alignment(s_status_layer, GTextAlignmentCenter);
  text_layer_set_font(s_status_layer, font);
  text_layer_set_background_color(s_status_layer, GColorClear);
  layer_add_child(root, text_layer_get_layer(s_status_layer));

  // The transcript sits beside the action bar as on the firmware's dictation
  // review: a 4 px margin, left-aligned on rectangular screens and
  // right-aligned against the curved bar on round ones. The bar is invisible,
  // so on rectangular screens the text runs up to just short of its icons.
  int16_t text_w = PBL_IF_ROUND_ELSE(bounds.size.w - 8 - ACTION_BAR_WIDTH - 10,
                                     bounds.size.w - 4 - (ACTION_BAR_WIDTH - 6));
  // The text area runs from the top margin down to the footer strip; the
  // countdown bar floats over its bottom edge.
  int16_t footer_top = bounds.size.h - FOOTER_LIFT - FOOTER_HEIGHT;
  s_scroll_layer = scroll_layer_create(
      GRect(0, TOP_MARGIN, bounds.size.w, footer_top - TOP_MARGIN));
  scroll_layer_set_shadow_hidden(s_scroll_layer, true);
  scroll_layer_set_callbacks(s_scroll_layer, (ScrollLayerCallbacks) {
    .content_offset_changed_handler = prv_scroll_offset_changed,
  });
  s_transcript_layer = text_layer_create(GRect(4, -6, text_w, TEXT_MAX_HEIGHT));
  text_layer_set_font(s_transcript_layer, font);
  text_layer_set_background_color(s_transcript_layer, GColorClear);
  text_layer_set_text_alignment(s_transcript_layer,
                                PBL_IF_ROUND_ELSE(GTextAlignmentRight, GTextAlignmentLeft));
  scroll_layer_add_child(s_scroll_layer, text_layer_get_layer(s_transcript_layer));
  layer_set_hidden(scroll_layer_get_layer(s_scroll_layer), true);
  layer_add_child(root, scroll_layer_get_layer(s_scroll_layer));
#if defined(PBL_ROUND)
  // Text flow needs the layer to be in the window hierarchy already.
  scroll_layer_set_paging(s_scroll_layer, true);
  text_layer_enable_screen_text_flow_and_paging(s_transcript_layer, 8);
#endif

  // The action bar is invisible down there, so the footer spans the screen.
  // On round screens the bar is sized to the circle's width just above the
  // footer.
  int16_t screen_w = bounds.size.w;
#if defined(PBL_ROUND)
  int32_t r = bounds.size.w / 2;
  int32_t dy = footer_top - BAR_GAP - bounds.size.h / 2;
  screen_w = 2 * prv_isqrt(r * r - dy * dy);
#endif
  int16_t bar_w = screen_w * BAR_WIDTH_PERCENT / 100;
  int16_t layer_top = footer_top - BAR_GAP - BAR_HEIGHT;
  s_footer_y = footer_top - layer_top;
  s_bar = GRect((bounds.size.w - bar_w) / 2, 0, bar_w, BAR_HEIGHT);
  s_footer_layer = layer_create(GRect(0, layer_top, bounds.size.w, bounds.size.h - layer_top));
  layer_set_update_proc(s_footer_layer, prv_footer_update);
  layer_set_hidden(s_footer_layer, true);
  layer_add_child(root, s_footer_layer);

  s_mic_layer = layer_create(bounds);
  layer_set_update_proc(s_mic_layer, prv_mic_update);
  layer_set_hidden(s_mic_layer, true);
  layer_add_child(root, s_mic_layer);

  s_icon_check = gbitmap_create_with_resource(RESOURCE_ID_ICON_CHECK);
  s_icon_up = gbitmap_create_with_resource(RESOURCE_ID_ICON_UP);
  s_icon_down = gbitmap_create_with_resource(RESOURCE_ID_ICON_DOWN);
  s_action_bar = action_bar_layer_create();
  action_bar_layer_set_click_config_provider(s_action_bar, prv_click_config);
  action_bar_layer_set_icon_press_animation(s_action_bar, BUTTON_ID_UP,
                                            ActionBarLayerIconPressAnimationMoveUp);
  action_bar_layer_set_icon_press_animation(s_action_bar, BUTTON_ID_DOWN,
                                            ActionBarLayerIconPressAnimationMoveDown);
  action_bar_layer_set_background_color(s_action_bar, GColorClear);
  action_bar_layer_add_to_window(s_action_bar, window);
  layer_set_hidden(action_bar_layer_get_layer(s_action_bar), true);
}

static void prv_window_unload(Window *window) {
  prv_cancel_idle();
  prv_answer_cancel();
  prv_countdown_cancel();
  action_bar_layer_destroy(s_action_bar);
  gbitmap_destroy(s_icon_check);
  gbitmap_destroy(s_icon_up);
  gbitmap_destroy(s_icon_down);
  layer_destroy(s_mic_layer);
  layer_destroy(s_footer_layer);
  text_layer_destroy(s_transcript_layer);
  scroll_layer_destroy(s_scroll_layer);
  text_layer_destroy(s_status_layer);
}

// Pushes the transcript window and starts recording.
static void prv_start(void) {
  s_window = window_create();
  window_set_window_handlers(s_window, (WindowHandlers){
    .load = prv_window_load,
    .unload = prv_window_unload,
  });
  window_stack_push(s_window, true);

  s_dictation = dictation_session_create(0, prv_dictation_callback, NULL);
  if (s_dictation) {
    // Our review screen replaces the system's confirmation and error dialogs.
    dictation_session_enable_confirmation(s_dictation, false);
    dictation_session_enable_error_dialogs(s_dictation, false);
  }
  if (s_streaming && prv_stream_available()) {
    prv_stream_begin();
  } else if (s_dictation) {
    prv_start_dictation();
  } else if (!connection_service_peek_pebble_app_connection()) {
    // The firmware refuses to create a session unless a phone app that
    // supports app dictation is connected; this is the common reason.
    prv_fail(ScreenDictationFailed, "Phone not connected");
  } else {
    // The SDK lists several causes (no voice support in the phone app, no
    // voice on this platform, internal error) and gives no way to tell.
    prv_fail(ScreenDictationFailed, "Dictation unavailable");
  }
}

// --- Phone launch -------------------------------------------------------------

// The phone launches the app to open its settings page, and also from
// "Start app" and on install, with no way to tell these apart. So a phone
// launch waits for a button before recording; settings saved meanwhile
// apply to that recording. On touch watches a tap or swipe arrives as a
// button, since this page has no widgets of its own.

static void prv_gate_continue(ClickRecognizerRef recognizer, void *context) {
  // Push first: removing the only window would end the app.
  prv_start();
  window_stack_remove(s_gate_window, false);
}

static void prv_gate_click_config(void *context) {
  window_single_click_subscribe(BUTTON_ID_UP, prv_gate_continue);
  window_single_click_subscribe(BUTTON_ID_SELECT, prv_gate_continue);
  window_single_click_subscribe(BUTTON_ID_DOWN, prv_gate_continue);
}

static void prv_gate_window_load(Window *window) {
  Layer *root = window_get_root_layer(window);
  GRect bounds = layer_get_bounds(root);
  GFont font = prv_content_font();
  int16_t h = prv_measure_line_height(font) * 2;
  int16_t inset = PBL_IF_ROUND_ELSE(18, 4);
  s_gate_text = text_layer_create(
      GRect(inset, (bounds.size.h - h) / 2, bounds.size.w - 2 * inset, h));
  text_layer_set_text(s_gate_text, "Press to continue");
  text_layer_set_text_alignment(s_gate_text, GTextAlignmentCenter);
  text_layer_set_font(s_gate_text, font);
  layer_add_child(root, text_layer_get_layer(s_gate_text));
}

static void prv_gate_window_unload(Window *window) {
  text_layer_destroy(s_gate_text);
}

static void prv_gate_push(void) {
  s_gate_window = window_create();
  window_set_click_config_provider(s_gate_window, prv_gate_click_config);
  window_set_window_handlers(s_gate_window, (WindowHandlers){
    .load = prv_gate_window_load,
    .unload = prv_gate_window_unload,
  });
  window_stack_push(s_gate_window, true);
}

static void prv_init(void) {
  // Third-party apps are left out of the firmware's touch navigation unless
  // they ask: dragging scrolls the transcript, and the action bar's icons
  // can be tapped, as on the system screens. Needs SDK 4.33 or later.
  app_touch_navigation_enable(true);
  prv_load_settings();

  app_message_register_inbox_received(prv_inbox_received);
  app_message_register_outbox_sent(prv_outbox_sent);
  app_message_register_outbox_failed(prv_outbox_failed);
  // Room for a piece of text from the phone; the settings need far less.
  app_message_open(STREAM_BUILD ? STREAM_CHUNK_MAX + 64 : 256, app_message_outbox_size_maximum());
#if STREAM_BUILD
  app_focus_service_subscribe(prv_stream_focus);
#endif

  if (launch_reason() == APP_LAUNCH_PHONE) {
    prv_gate_push();
  } else {
    prv_start();
  }
}

static void prv_deinit(void) {
  prv_stream_halt();
  if (s_dictation) {
    dictation_session_destroy(s_dictation);
  }
  if (s_window) {
    window_destroy(s_window);
  }
  if (s_gate_window) {
    window_destroy(s_gate_window);
  }
}

int main(void) {
  prv_init();
  app_event_loop();
  prv_deinit();
}
