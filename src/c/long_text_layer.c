#include "long_text_layer.h"

// Store the top of each block and its start in a private copy.
typedef struct {
  uint16_t offset;
  int16_t top;
} Block;

struct LongTextLayer {
  ScrollLayer *scroll;
  Layer *canvas;
  Layer *indicator;
  AppTimer *hide_timer;
  int last_offset;
  GFont font;
  char *text;
  Block *blocks;
  int count;
  int width;
  int inset, lines;
  size_t bytes;
};

enum { DEFAULT_LINES = 2, MAX_HEIGHT = 30000, DESCENDERS = 8 };

static GFont default_font(void) {
  switch (preferred_content_size()) {
    case PreferredContentSizeSmall: return fonts_get_system_font(FONT_KEY_GOTHIC_14_BOLD);
    case PreferredContentSizeLarge: return fonts_get_system_font(FONT_KEY_GOTHIC_24_BOLD);
    case PreferredContentSizeExtraLarge: return fonts_get_system_font(FONT_KEY_GOTHIC_28_BOLD);
    default: return fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD);
  }
}

static int measure(LongTextLayer *r, const char *text) {
  return graphics_text_layout_get_content_size(text, r->font,
      GRect(0, 0, r->width, MAX_HEIGHT + 1000), GTextOverflowModeWordWrap,
      GTextAlignmentLeft).h;
}

// Probe word ends in batches. Let Pebble decide what fits, including hyphenation.
// Never split a UTF-8 sequence or insert a break inside a long unspaced token.
static char *block_end(LongTextLayer *r, char *start, int target, int *height) {
  char *cursor = start, *best = NULL;
  while (true) {
    char *ends[16];
    int n = 0;
    do {
      // Never offer an empty prefix as a break (e.g. indented text).
      while (*cursor == ' ') ++cursor;
      while (*cursor && *cursor != ' ' && *cursor != '\n') ++cursor;
      ends[n++] = cursor;
      if (*cursor != ' ') break;
      ++cursor;
    } while (n < (int)ARRAY_LENGTH(ends));

    // Try the whole batch first, then bisect only on overflow.
    int lo = 0, hi = n;
    while (lo < hi) {
      int i = hi == n ? n - 1 : (lo + hi) / 2;
      char saved = *ends[i];
      *ends[i] = '\0';
      int h = measure(r, start);
      *ends[i] = saved;
      if (h <= target || (!best && i == 0)) {
        best = ends[i];
        *height = h;
        lo = i + 1;
      } else {
        hi = i;
      }
    }
    if (best != ends[n - 1] || *best != ' ' || *height > target) return best;
  }
}

static bool index_text(LongTextLayer *r, int *total) {
  int line = measure(r, "M");
  int top = r->inset;
  char *part = r->text;
  // An incoming fragment can finish a word in the last block. Earlier
  // blocks are already full or ended at an explicit line break.
  if (r->count) {
    Block last = r->blocks[--r->count];
    top = last.top;
    part += last.offset;
  }
  while (*part) {
    if (*part == '\n') {
      top += line;
      ++part;
      continue;
    }
    if (r->count % 32 == 0) {
      Block *more = realloc(r->blocks, (r->count + 32) * sizeof(Block));
      if (!more) return false;
      r->blocks = more;
    }
    int height = 0;
    char *end = block_end(r, part, line * r->lines, &height);
    if (height <= 0 || top + height > MAX_HEIGHT) return false;
    r->blocks[r->count++] = (Block){ .offset = part - r->text, .top = top };
    top += height;
    if (!*end) break;
    part = end + 1;
  }
  *total = top + DESCENDERS + r->inset;
  return *total <= MAX_HEIGHT;
}

static void draw(Layer *canvas, GContext *ctx) {
  LongTextLayer *r = *(LongTextLayer **)layer_get_data(canvas);
  int first = -scroll_layer_get_content_offset(r->scroll).y;
  int last = first + layer_get_frame(scroll_layer_get_layer(r->scroll)).size.h;
  int bottom = layer_get_bounds(canvas).size.h;
  graphics_context_set_text_color(ctx, GColorBlack);
  for (int i = 0; i < r->count; ++i) {
    int y = r->blocks[i].top;
    if (y >= last) break;
    int end = i + 1 < r->count ? r->blocks[i + 1].top + DESCENDERS : bottom;
    if (end <= first) continue;
    // Keep the original separators for the next append.
    size_t cut = i + 1 < r->count ? r->blocks[i + 1].offset - 1u : r->bytes;
    char saved = r->text[cut];
    r->text[cut] = '\0';
    graphics_draw_text(ctx, r->text + r->blocks[i].offset, r->font,
        GRect(0, y, r->width, end - y),
        GTextOverflowModeWordWrap, GTextAlignmentLeft, NULL);
    r->text[cut] = saved;
  }
}

static void hide_indicator(void *context) {
  LongTextLayer *r = context;
  r->hide_timer = NULL;
  layer_mark_dirty(r->indicator);
}

// A fixed sibling of the moving content. Observe the painted offset rather
// than taking over the host's ScrollLayer callbacks or touch handlers.
static void draw_indicator(Layer *layer, GContext *ctx) {
  LongTextLayer *r = *(LongTextLayer **)layer_get_data(layer);
  GRect bounds = layer_get_bounds(layer);
  int width = bounds.size.w, height = bounds.size.h;
  int total = scroll_layer_get_content_size(r->scroll).h;
  int range = total - height;
  if (range <= 0 || height < 16) return;
  int y = -scroll_layer_get_content_offset(r->scroll).y;
  if (y < 0) y = 0;
  if (y > range) y = range;
  if (y != r->last_offset) {
    r->last_offset = y;
    if (r->hide_timer) app_timer_reschedule(r->hide_timer, 1000);
    else r->hide_timer = app_timer_register(1000, hide_indicator, r);
  }
  if (!r->hide_timer) return;

  int thickness = width >= 200 ? 3 : 2;
  graphics_context_set_fill_color(ctx, GColorBlack);
#ifdef PBL_ROUND
  if (width == height) {
    // Follow the right edge from two to four o'clock.
    int track = TRIG_MAX_ANGLE / 6;
    int thumb = track * height / total;
    if (thumb < track / 6) thumb = track / 6;
    int start = TRIG_MAX_ANGLE / 4 - track / 2;
    GRect arc = GRect(1, 1, width - 2, height - 2);
    graphics_context_set_fill_color(ctx, GColorLightGray);
    graphics_fill_radial(ctx, arc, GOvalScaleModeFitCircle, thickness, start, start + track);
    graphics_context_set_fill_color(ctx, GColorBlack);
    start += (track - thumb) * y / range;
    graphics_fill_radial(ctx, arc, GOvalScaleModeFitCircle, thickness, start, start + thumb);
    return;
  }
#endif
  int track = height - 2;
  int thumb = track * height / total;
  if (thumb < 4 * thickness) thumb = 4 * thickness;
  int top = 1 + (track - thumb) * y / range;
  graphics_fill_rect(ctx, GRect(width - thickness - 1, top, thickness, thumb), 1, GCornersAll);
}

LongTextLayer *long_text_layer_create(Window *window, GRect frame, GFont font,
                                      const char *text, uint8_t lines_per_block) {
  if (!window || !text || frame.size.w < 32 || frame.size.h < 1) return NULL;
  size_t bytes = strlen(text);
  if (bytes > UINT16_MAX) return NULL;
  LongTextLayer *r = calloc(1, sizeof(*r));
  if (!r) return NULL;
  int x = PBL_IF_ROUND_ELSE(frame.size.w / 8, 5);
  r->inset = PBL_IF_ROUND_ELSE(frame.size.h / 5, 2);
  r->lines = lines_per_block ? lines_per_block : DEFAULT_LINES;
  r->bytes = bytes;
  r->font = font ? font : default_font();
  r->width = frame.size.w - 2 * x;
  r->text = malloc(bytes + 1);
  if (!r->text) goto fail;
  memcpy(r->text, text, bytes + 1);
  int total;
  if (!index_text(r, &total)) goto fail;
  r->canvas = layer_create_with_data(GRect(x, 0, r->width, total), sizeof(r));
  if (!r->canvas) goto fail;
  *(LongTextLayer **)layer_get_data(r->canvas) = r;
  layer_set_update_proc(r->canvas, draw);
  r->scroll = scroll_layer_create(frame);
  if (!r->scroll) goto fail;
  scroll_layer_set_shadow_hidden(r->scroll, true);
  scroll_layer_add_child(r->scroll, r->canvas);
  scroll_layer_set_content_size(r->scroll, GSize(frame.size.w, total));
  r->indicator = layer_create_with_data(GRect(0, 0, frame.size.w, frame.size.h), sizeof(r));
  if (!r->indicator) goto fail;
  r->last_offset = -1;
  *(LongTextLayer **)layer_get_data(r->indicator) = r;
  layer_set_update_proc(r->indicator, draw_indicator);
  layer_add_child(scroll_layer_get_layer(r->scroll), r->indicator);
  scroll_layer_set_click_config_onto_window(r->scroll, window);
  layer_add_child(window_get_root_layer(window), scroll_layer_get_layer(r->scroll));
  return r;
fail:
  long_text_layer_destroy(r);
  return NULL;
}

static void resize(LongTextLayer *r, int total) {
  GRect frame = layer_get_frame(r->canvas);
  if (frame.size.h != total) {
    frame.size.h = total;
    layer_set_frame(r->canvas, frame);
    GSize size = scroll_layer_get_content_size(r->scroll);
    scroll_layer_set_content_size(r->scroll, GSize(size.w, total));
  }
  layer_mark_dirty(r->canvas);
}

// Index a replacement before releasing the old layout. Font changes
// borrow the existing text; document replacements supply a fresh copy.
static bool replace_layout(LongTextLayer *r, LongTextLayer next) {
  next.blocks = NULL;
  next.count = 0;
  int total;
  if (!index_text(&next, &total)) {
    free(next.blocks);
    return false;
  }
  free(r->blocks);
  if (next.text != r->text) free(r->text);
  *r = next;
  resize(r, total);
  return true;
}

bool long_text_layer_set_text(LongTextLayer *r, const char *text) {
  if (!r || !text) return false;
  LongTextLayer next = *r;
  next.bytes = strlen(text);
  if (next.bytes > UINT16_MAX) return false;
  next.text = malloc(next.bytes + 1);
  if (!next.text) return false;
  memcpy(next.text, text, next.bytes + 1);
  next.last_offset = -1;
  if (!replace_layout(r, next)) {
    free(next.text);
    return false;
  }
  scroll_layer_set_content_offset(r->scroll, GPointZero, false);
  return true;
}

bool long_text_layer_set_font(LongTextLayer *r, GFont font) {
  if (!r) return false;
  if (!font) font = default_font();
  if (font == r->font) return true;
  int top = -scroll_layer_get_content_offset(r->scroll).y;
  int anchor = 0;
  for (int i = 0; i < r->count && r->blocks[i].top <= top; ++i)
    anchor = r->blocks[i].offset;

  LongTextLayer next = *r;
  next.font = font;
  if (!replace_layout(r, next)) return false;
  int y = 0;
  for (int i = 0; i < r->count && r->blocks[i].offset <= anchor; ++i)
    y = r->blocks[i].top - r->inset;
  scroll_layer_set_content_offset(r->scroll, GPoint(0, -y), false);
  return true;
}

bool long_text_layer_append(LongTextLayer *r, const char *fragment) {
  if (!r || !fragment) return false;
  size_t n = strlen(fragment);
  if (!n) return true;
  if (n > UINT16_MAX - r->bytes) return false;
  char *text = realloc(r->text, r->bytes + n + 1);
  if (!text) return false;
  r->text = text;
  memcpy(text + r->bytes, fragment, n + 1);
  int total, previous = r->count;
  if (!index_text(r, &total)) {
    // The reindexed block always begins at its original offset and top.
    r->count = previous;
    text[r->bytes] = '\0';
    return false;
  }
  r->bytes += n;
  resize(r, total);
  return true;
}

ScrollLayer *long_text_layer_get_scroll_layer(LongTextLayer *r) {
  return r->scroll;
}

void long_text_layer_destroy(LongTextLayer *r) {
  if (!r) return;
  if (r->hide_timer) app_timer_cancel(r->hide_timer);
  if (r->indicator) layer_destroy(r->indicator);
  if (r->canvas) layer_destroy(r->canvas);
  if (r->scroll) scroll_layer_destroy(r->scroll);
  free(r->blocks);
  free(r->text);
  free(r);
}
