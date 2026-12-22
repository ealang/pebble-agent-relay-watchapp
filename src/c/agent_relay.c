#include <pebble.h>

#define STATUS_MAX 96
// The watch keeps a scrollable tail of roughly 300 words; the phone has it all.
#define TRANSCRIPT_MAX 1800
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
#define STREAM_CMD_START 3
// STREAM_DONE distinguishes a completed transcript from deferred audio.
#define STREAM_DONE_EMPTY 0
#define STREAM_DONE_TEXT 1
#define STREAM_DONE_AUDIO 2
// Allow time for the phone to finish transcription and acknowledge the queue.
#define SEND_TIMEOUT_MS 30000
#define IDLE_EXIT_MS 30000
#define FOOTER_HEIGHT 20
#define TOP_MARGIN PBL_IF_ROUND_ELSE(STATUS_BAR_LAYER_HEIGHT, 0)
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
static Layer *s_footer_layer;
// Only scroll arrows are visible; Select still sends without an icon.
static ActionBarLayer *s_action_bar;
static GBitmap *s_icon_up;
static GBitmap *s_icon_down;

static char s_status_text[STATUS_MAX];
static char s_transcript[TRANSCRIPT_MAX];

// One line of the chosen font, used to pad the end of the transcript.
static int16_t s_line_height;

// The microphone and buttons have the same lifecycle with or without live text.
// Only Sending accepts a completion, and only Listening can initiate a send.
typedef enum {
  ScreenConnecting,
  ScreenListening,
  ScreenSending,
  ScreenSent,
  ScreenNoSpeech,
  ScreenFailed,
} Screen;

static Screen s_screen;
// Losing the live preview does not stop the microphone or end the session.
static bool s_offline;
static bool s_exiting;
static const GBitmap *s_bar_icons[NUM_BUTTONS];
static AppTimer *s_answer_timer;
static AppTimer *s_idle_timer;
// Bytes received this recording, including any discarded to make room.
static uint32_t s_stream_received;
// The newest words are kept in view; off while the user has scrolled back.
static bool s_stream_follow;
// The transcript is being laid out, which moves the scroll offset itself.
static bool s_laying_out;
// The stream is to be started again when the app regains focus.
static bool s_stream_resume;
static uint8_t s_stream_tries;
static AppTimer *s_stream_timer;
// One ID per recording, including across focus interruptions.
static uint32_t s_session;
static bool s_announced;
static bool s_start_pending;

static bool prv_recording(void) {
  return s_screen == ScreenConnecting || s_screen == ScreenListening;
}

static bool prv_showing_result(void) {
  return s_screen == ScreenSent || s_screen == ScreenNoSpeech;
}

static bool prv_showing_transcript(void) {
  return !s_offline && (prv_recording() || s_screen == ScreenSending || s_screen == ScreenSent);
}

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

static void prv_exit(bool animated) {
  s_exiting = true;
  window_stack_pop_all(animated);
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

static void prv_update_action_bar(void) {
  GPoint offset = scroll_layer_get_content_offset(s_scroll_layer);
  int16_t visible_h = layer_get_bounds(scroll_layer_get_layer(s_scroll_layer)).size.h;
  int16_t content_h = scroll_layer_get_content_size(s_scroll_layer).h;
  prv_set_bar_icon(BUTTON_ID_UP, offset.y < 0 ? s_icon_up : NULL);
  prv_set_bar_icon(BUTTON_ID_DOWN, offset.y + content_h > visible_h ? s_icon_down : NULL);
}

static const char *prv_footer_text(void) {
  switch (s_screen) {
    case ScreenConnecting: return "Connecting...";
    case ScreenListening: return "Listening";
    case ScreenSending: return "Sending...";
    case ScreenSent: return s_offline ? "Queued" : "Sent";
    default: return NULL;
  }
}

static void prv_render(void) {
  bool review = prv_showing_transcript();
  layer_set_hidden(text_layer_get_layer(s_status_layer), review);
  layer_set_hidden(scroll_layer_get_layer(s_scroll_layer), !review);
  layer_set_hidden(action_bar_layer_get_layer(s_action_bar), !review);
  layer_set_hidden(s_footer_layer, prv_footer_text() == NULL);
  layer_mark_dirty(s_footer_layer);
  prv_update_action_bar();
}

static void prv_idle_exit(void *context) {
  s_idle_timer = NULL;
  if (!s_exiting && prv_showing_result()) {
    prv_exit(false);
  }
}

static void prv_cancel_idle(void) {
  if (s_idle_timer) {
    app_timer_cancel(s_idle_timer);
    s_idle_timer = NULL;
  }
}

// Sent (including offline Queued) and no speech close after idle time.
// Never time out a recording or dismiss a failure.
static void prv_restart_idle(void) {
  if (s_idle_timer) {
    app_timer_reschedule(s_idle_timer, IDLE_EXIT_MS);
  } else if (!s_exiting && prv_showing_result()) {
    s_idle_timer = app_timer_register(IDLE_EXIT_MS, prv_idle_exit, NULL);
  }
}

static void prv_set_screen(Screen screen) {
  prv_cancel_idle();
  s_screen = screen;
  prv_render();
  prv_restart_idle();
}

// The launch prompt, offline notice, no-speech result and errors all use
// the transcript font. Only the available area changes when there is a footer.
static TextLayer *prv_create_status(Layer *parent, GFont font) {
  TextLayer *label = text_layer_create(layer_get_bounds(parent));
  text_layer_set_font(label, font);
  text_layer_set_text_alignment(label, GTextAlignmentCenter);
  text_layer_set_background_color(label, GColorClear);
  layer_add_child(parent, text_layer_get_layer(label));
  return label;
}

static void prv_layout_status(TextLayer *label, GRect area, const char *text) {
  int16_t inset = PBL_IF_ROUND_ELSE(18, 4);
  area.origin.x += inset;
  area.size.w -= 2 * inset;

  // Measure with the entire available height, not the last message's frame.
  Layer *layer = text_layer_get_layer(label);
  layer_set_frame(layer, area);
  text_layer_set_text(label, text);
  int16_t height = text_layer_get_content_size(label).h;
  if (height < area.size.h) {
    int16_t top = (area.size.h - height) / 2;
    // The Gothic fonts have more space above the glyphs than below them.
    // Lift the visible text without moving a long message above the screen.
    top = top > 5 ? top - 5 : 0;
    area.origin.y += top;
    area.size.h -= top;  // leave room for descenders on the last line
    layer_set_frame(layer, area);
  }
}

static void prv_offline(void) {
  if (s_offline) return;
  s_offline = true;
  s_transcript[0] = '\0';
  prv_layout_status(s_status_layer, layer_get_frame(scroll_layer_get_layer(s_scroll_layer)),
                    "Offline\n(Transcription unavailable)");
  prv_render();
}

static void prv_show_status(Screen screen, const char *text) {
  strncpy(s_status_text, text, STATUS_MAX - 1);
  s_status_text[STATUS_MAX - 1] = '\0';
  prv_layout_status(s_status_layer, layer_get_bounds(window_get_root_layer(s_window)), s_status_text);
  prv_set_screen(screen);
}

static void prv_answer_cancel(void) {
  if (s_answer_timer) {
    app_timer_cancel(s_answer_timer);
    s_answer_timer = NULL;
  }
}

static void prv_stream_halt(void);

static void prv_fail(const char *text) {
  prv_answer_cancel();
  prv_stream_halt();
  vibes_double_pulse();
  prv_show_status(ScreenFailed, text);
}

// Touch drags and button scrolling both suspend following until the end.
static void prv_scroll_offset_changed(ScrollLayer *scroll_layer, void *context) {
  if (!s_laying_out) {
    prv_restart_idle();
    GPoint offset = scroll_layer_get_content_offset(scroll_layer);
    int16_t visible_h = layer_get_bounds(scroll_layer_get_layer(scroll_layer)).size.h;
    s_stream_follow = offset.y + scroll_layer_get_content_size(scroll_layer).h <= visible_h;
  }
  prv_update_action_bar();
}

// --- Transcript ---------------------------------------------------------------

static void prv_footer_update(Layer *layer, GContext *ctx) {
  const char *footer = prv_footer_text();
  if (!footer) {
    return;
  }
  GRect strip = layer_get_bounds(layer);
  graphics_context_set_fill_color(ctx, GColorBlack);
  graphics_fill_rect(ctx, strip, 0, GCornerNone);
  graphics_context_set_text_color(ctx, GColorWhite);
  strip.origin.y += 1;
  strip.size.h = FOOTER_HEIGHT;
  graphics_draw_text(ctx, footer, fonts_get_system_font(FONT_KEY_GOTHIC_14_BOLD), strip,
                     GTextOverflowModeFill, GTextAlignmentCenter, NULL);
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

// Adds to the end of the transcript, the oldest text making room.
static void prv_append_transcript(const char *text) {
  size_t have = strlen(s_transcript);
  size_t add = strlen(text);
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
  if (length > STREAM_CHUNK_MAX || offset > s_stream_received ||
      offset + length <= s_stream_received) {
    return;
  }
  text += s_stream_received - offset;
  s_stream_received = offset + length;
  prv_append_transcript(text);
  prv_layout_transcript(s_stream_follow ? ScrollToEnd : ScrollKept);
  prv_render();
}

// --- Microphone and phone -----------------------------------------------------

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
static AppMessageResult prv_stream_command(uint8_t command);
static const char *prv_app_message_text(AppMessageResult result);

// Tries again shortly, or reports why the stream cannot run.
static void prv_stream_retry(const char *message) {
  if (s_stream_tries < STREAM_START_TRIES) {
    s_stream_tries++;
    s_stream_timer = app_timer_register(STREAM_RETRY_MS, prv_stream_try, NULL);
    return;
  }
  prv_fail(message);
}

static void prv_stream_started(void *context) {
  if (s_exiting || !prv_recording()) {
    return;
  }
  // The phone has accepted the mic, so its JavaScript is running. Don't
  // delay capture waiting for an AppMessage round trip on launch.
  if (!s_announced) {
    AppMessageResult result = prv_stream_command(STREAM_CMD_START);
    if (result != APP_MSG_OK) {
      prv_fail(prv_app_message_text(result));
      return;
    }
    s_announced = s_start_pending = true;
  }
  s_stream_tries = 0;
  prv_set_screen(ScreenListening);
}

static void prv_stream_stopped(MicStreamStopReason reason, void *context) {
  if (s_exiting || !prv_recording()) {
    return;
  }
  prv_set_screen(ScreenConnecting);
  if (reason == MicStreamStopReasonFocusLost) {
    // A notification took the screen; carry on when it goes.
    s_stream_resume = true;
    return;
  }
  // A phone refusal at startup can mean a missing grant or JS still loading.
  prv_stream_retry(!s_announced && reason == MicStreamStopReasonPhone
      ? "Can't start recording. Check microphone permission in the Pebble app."
      : "Microphone interrupted. Try again.");
}

static void prv_stream_try(void *context) {
  s_stream_timer = NULL;
  if (s_exiting || !prv_recording()) {
    return;
  }
  MicStreamStartResult result = mic_stream_to_phone_start(
      (MicStreamHandlers){.started = prv_stream_started, .stopped = prv_stream_stopped}, NULL);
  if (result == MicStreamStartOk) {
    return;
  }
  if (result == MicStreamStartErrNotForeground || result == MicStreamStartErrBusy) {
    prv_stream_retry("Microphone busy. Try again.");
    return;
  }
  prv_fail("Can't start the microphone. Try again.");
}

static void prv_stream_focus(bool in_focus) {
  if (in_focus && s_stream_resume) {
    s_stream_resume = false;
    s_stream_tries = 0;
    prv_stream_try(NULL);
  }
}

static void prv_stream_halt(void) {
  prv_stream_cancel_timer();
  s_stream_resume = false;
  if (prv_stream_available()) {
    mic_stream_to_phone_stop();
  }
}

static void prv_stream_begin(void) {
  if (!prv_stream_available()) {
    prv_fail("Update watch firmware to stream audio");
    return;
  }
  prv_stream_cancel_timer();
  s_session++;
  s_announced = s_start_pending = false;
  s_stream_resume = false;
  s_stream_tries = 0;
  s_offline = false;
  s_stream_follow = true;
  s_transcript[0] = '\0';
  s_stream_received = 0;
  prv_layout_transcript(ScrollToStart);
  prv_set_screen(ScreenConnecting);
  prv_stream_try(NULL);
}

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

// Credentials stay on the phone. Tag both directions, including cancellation.
static AppMessageResult prv_stream_command(uint8_t command) {
  DictionaryIterator *out;
  AppMessageResult result = app_message_outbox_begin(&out);
  if (result != APP_MSG_OK) {
    return result;
  }
  if (dict_write_uint8(out, MESSAGE_KEY_STREAM_CMD, command) != DICT_OK ||
      dict_write_uint32(out, MESSAGE_KEY_STREAM_SESSION, s_session) != DICT_OK) {
    return APP_MSG_BUFFER_OVERFLOW;
  }
  return app_message_outbox_send();
}

static void prv_answer_timeout(void *context) {
  s_answer_timer = NULL;
  if (!s_exiting && s_screen == ScreenSending) {
    prv_fail("No answer from phone");
  }
}

static void prv_send_end(void) {
  AppMessageResult result = prv_stream_command(STREAM_CMD_END);
  if (result != APP_MSG_OK) {
    prv_fail(prv_app_message_text(result));
    return;
  }
  s_answer_timer = app_timer_register(SEND_TIMEOUT_MS, prv_answer_timeout, NULL);
}

static void prv_stream_end(void) {
  prv_set_screen(ScreenSending);
  prv_stream_halt();
  // A quick Select can beat the start command's acknowledgement.
  if (!s_start_pending) prv_send_end();
}

static bool prv_current_session(DictionaryIterator *iter) {
  Tuple *id = dict_find(iter, MESSAGE_KEY_STREAM_SESSION);
  return id && id->length == sizeof(s_session) && id->value->uint32 == s_session;
}

static void prv_outbox_sent(DictionaryIterator *iter, void *context) {
  if (!s_exiting && s_start_pending && prv_current_session(iter)) {
    s_start_pending = false;
    if (s_screen == ScreenSending) prv_send_end();
  }
}

static void prv_outbox_failed(DictionaryIterator *iter, AppMessageResult reason, void *context) {
  if (!s_exiting && (prv_recording() || s_screen == ScreenSending) && prv_current_session(iter)) {
    prv_fail(prv_app_message_text(reason));
  }
}

static void prv_inbox_received(DictionaryIterator *iter, void *context) {
  if (s_exiting || !s_window || (!prv_recording() && s_screen != ScreenSending) ||
      !prv_current_session(iter)) {
    return;
  }
  Tuple *error = dict_find(iter, MESSAGE_KEY_STREAM_ERROR);
  Tuple *done = dict_find(iter, MESSAGE_KEY_STREAM_DONE);
  Tuple *more = dict_find(iter, MESSAGE_KEY_STREAM_APPEND);
  Tuple *offset = dict_find(iter, MESSAGE_KEY_STREAM_OFFSET);
  if (error) {
    prv_fail(error->value->cstring);
    return;
  }
  if (dict_find(iter, MESSAGE_KEY_STREAM_OFFLINE)) {
    prv_offline();
  }
  if (!s_offline && more && offset) {
    prv_stream_append(more->value->cstring, offset->value->uint32);
  }
  if (done && s_screen == ScreenSending) {
    prv_answer_cancel();
    switch (done->value->uint8) {
      case STREAM_DONE_EMPTY:
        prv_show_status(ScreenNoSpeech, "(no speech)");
        return;
      case STREAM_DONE_AUDIO:
        // A timeout can cause fallback after Select, before any notice arrives.
        prv_offline();
        break;
      case STREAM_DONE_TEXT:
        s_offline = false;
        break;
      default:
        prv_fail("Unknown result from phone");
        return;
    }
    // Both results mean durable acceptance, not Telegram delivery.
    prv_set_screen(ScreenSent);
    vibes_short_pulse();
  }
}

// --- Buttons -----------------------------------------------------------------

static void prv_up_click(ClickRecognizerRef recognizer, void *context) {
  if (prv_showing_transcript()) {
    prv_restart_idle();
    scroll_layer_scroll_up_click_handler(recognizer, s_scroll_layer);
  }
}

static void prv_down_click(ClickRecognizerRef recognizer, void *context) {
  if (prv_showing_transcript()) {
    prv_restart_idle();
    scroll_layer_scroll_down_click_handler(recognizer, s_scroll_layer);
  }
}

static void prv_select_click(ClickRecognizerRef recognizer, void *context) {
  if (s_screen == ScreenListening) {
    prv_stream_end();
  } else if (prv_showing_result()) {
    prv_exit(false);
  }
}

static void prv_back_click(ClickRecognizerRef recognizer, void *context) {
  if (prv_showing_result()) {
    prv_stream_begin();
    return;
  }
  if (prv_recording() || s_screen == ScreenSending) {
    prv_stream_halt();
    prv_stream_command(STREAM_CMD_CANCEL);
  }
  prv_exit(true);
}

static void prv_click_config(void *context) {
  window_single_repeating_click_subscribe(BUTTON_ID_UP, 100, prv_up_click);
  window_single_repeating_click_subscribe(BUTTON_ID_DOWN, 100, prv_down_click);
  window_single_click_subscribe(BUTTON_ID_SELECT, prv_select_click);
  window_single_click_subscribe(BUTTON_ID_BACK, prv_back_click);
}

// --- Window ------------------------------------------------------------------

static void prv_window_load(Window *window) {
  Layer *root = window_get_root_layer(window);
  GRect bounds = layer_get_bounds(root);
  GFont font = prv_content_font();
  s_line_height = prv_measure_line_height(font);

  s_status_layer = prv_create_status(root, font);

  // The transcript sits beside the action bar as on the firmware's dictation
  // review: a 4 px margin, left-aligned on rectangular screens and
  // right-aligned against the curved bar on round ones. The bar is invisible,
  // so on rectangular screens the text runs up to just short of its icons.
  int16_t text_w = PBL_IF_ROUND_ELSE(bounds.size.w - 8 - ACTION_BAR_WIDTH - 10,
                                     bounds.size.w - 4 - (ACTION_BAR_WIDTH - 6));
  // The footer keeps the same space from Connecting through Sent.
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

  s_footer_layer = layer_create(GRect(0, footer_top, bounds.size.w, bounds.size.h - footer_top));
  layer_set_update_proc(s_footer_layer, prv_footer_update);
  layer_set_hidden(s_footer_layer, true);
  layer_add_child(root, s_footer_layer);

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
  s_exiting = true;
  prv_cancel_idle();
  prv_answer_cancel();
  prv_stream_halt();
  action_bar_layer_destroy(s_action_bar);
  gbitmap_destroy(s_icon_up);
  gbitmap_destroy(s_icon_down);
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

  prv_stream_begin();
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
  s_gate_text = prv_create_status(root, prv_content_font());
  prv_layout_status(s_gate_text, layer_get_bounds(root), "Press to continue");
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

  // Seed from the clock so relaunching does not reuse the last recording ID.
  time_t seconds;
  uint16_t ms;
  time_ms(&seconds, &ms);
  s_session = 0x10000 + (((uint32_t)seconds * 1000 + ms) & 0x3fffffff);
  app_message_register_inbox_received(prv_inbox_received);
  app_message_register_outbox_sent(prv_outbox_sent);
  app_message_register_outbox_failed(prv_outbox_failed);
  app_message_open(STREAM_CHUNK_MAX + 64, 64);
  app_focus_service_subscribe(prv_stream_focus);

  if (launch_reason() == APP_LAUNCH_PHONE) {
    prv_gate_push();
  } else {
    prv_start();
  }
}

static void prv_deinit(void) {
  app_focus_service_unsubscribe();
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
