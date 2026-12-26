#pragma once
#include <pebble.h>

typedef struct LongTextLayer LongTextLayer;

// Attach a black-on-light reader to window. Copies UTF-8 text.
// NULL font follows the watch text size. Use 0 for the default block size. A block boundary is not a page break.
// Returns NULL on invalid input, allocation failure or excessive document size.
LongTextLayer *long_text_layer_create(Window *window, GRect frame, GFont font,
                                      const char *text, uint8_t lines_per_block);
// Append a complete UTF-8 fragment without repositioning the reader.
// On failure, the previous text remains visible.
bool long_text_layer_append(LongTextLayer *reader, const char *fragment);
// Replace the document and scroll to the top. On failure nothing changes.
bool long_text_layer_set_text(LongTextLayer *reader, const char *text);
// NULL restores system sizing. Reflow without losing the top visible block. Keep the old layout on failure.
bool long_text_layer_set_font(LongTextLayer *reader, GFont font);
// Borrowed, for native callbacks, button configuration and scroll position.
ScrollLayer *long_text_layer_get_scroll_layer(LongTextLayer *reader);
void long_text_layer_destroy(LongTextLayer *reader);
