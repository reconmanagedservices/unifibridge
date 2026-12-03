// Thin C ABI over libde265 for the UniFi Protect Video Bridge WASM decoder.
//
// Copyright (C) 2026 UniFi Protect Video Bridge contributors
// SPDX-License-Identifier: GPL-3.0-or-later
//
// libde265 itself is LGPL-3.0-or-later; see THIRD_PARTY_NOTICES.md.
//
// The JavaScript side drives the decoder with length-stripped NAL units
// (no start codes), then pulls decoded pictures and copies their planes out
// of linear memory before calling any further decoder function.

#include <stdint.h>
#include <stdlib.h>
#include "libde265/de265.h"

#define EXPORT(name) __attribute__((export_name(#name)))

extern "C" {

EXPORT(ub_malloc) void* ub_malloc(uint32_t n) { return malloc(n); }
EXPORT(ub_free) void ub_free(void* p) { free(p); }

EXPORT(ub_version) const char* ub_version() { return de265_get_version(); }

EXPORT(ub_new) de265_decoder_context* ub_new() {
  de265_set_verbosity(0);
  de265_decoder_context* ctx = de265_new_decoder();
  // Single-threaded build: libde265 decodes on the calling thread when no
  // worker threads are started. Parallelism comes from one WASM instance per
  // Web Worker instead.
  return ctx;
}

EXPORT(ub_delete) void ub_delete(de265_decoder_context* ctx) {
  if (ctx) de265_free_decoder(ctx);
}

// Push one NAL unit (without start code or length prefix).
EXPORT(ub_push_nal) int ub_push_nal(de265_decoder_context* ctx, const uint8_t* data,
                                    int length, double pts) {
  return (int)de265_push_NAL(ctx, data, length, (de265_PTS)pts, nullptr);
}

// Signal that all NALs of the current access unit have been pushed.
EXPORT(ub_end_of_frame) void ub_end_of_frame(de265_decoder_context* ctx) {
  de265_push_end_of_frame(ctx);
}

EXPORT(ub_flush) int ub_flush(de265_decoder_context* ctx) {
  return (int)de265_flush_data(ctx);
}

EXPORT(ub_reset) void ub_reset(de265_decoder_context* ctx) { de265_reset(ctx); }

// Run the decoder until a picture is ready or more input is needed.
// Returns 1 when a picture can be fetched, 0 when the decoder needs input
// (or is fully drained), and a negative de265_error code on a fatal error.
EXPORT(ub_decode) int ub_decode(de265_decoder_context* ctx) {
  for (int guard = 0; guard < 100000; guard++) {
    if (de265_peek_next_picture(ctx)) return 1;
    int more = 0;
    de265_error err = de265_decode(ctx, &more);
    if (err == DE265_ERROR_WAITING_FOR_INPUT_DATA) {
      return de265_peek_next_picture(ctx) ? 1 : 0;
    }
    if (!de265_isOK(err)) return -(int)err;
    if (!more) return de265_peek_next_picture(ctx) ? 1 : 0;
  }
  return -9999;  // runaway guard; treated as fatal by the caller
}

// Drain warnings so they can be surfaced in diagnostics. 0 = none.
EXPORT(ub_warning) int ub_warning(de265_decoder_context* ctx) {
  return (int)de265_get_warning(ctx);
}

EXPORT(ub_peek) const de265_image* ub_peek(de265_decoder_context* ctx) {
  return de265_peek_next_picture(ctx);
}

EXPORT(ub_release) void ub_release(de265_decoder_context* ctx) {
  de265_release_next_picture(ctx);
}

EXPORT(ub_img_width) int ub_img_width(const de265_image* img, int c) {
  return de265_get_image_width(img, c);
}
EXPORT(ub_img_height) int ub_img_height(const de265_image* img, int c) {
  return de265_get_image_height(img, c);
}
EXPORT(ub_img_bpp) int ub_img_bpp(const de265_image* img, int c) {
  return de265_get_bits_per_pixel(img, c);
}
EXPORT(ub_img_chroma) int ub_img_chroma(const de265_image* img) {
  return (int)de265_get_chroma_format(img);
}
EXPORT(ub_img_plane) const uint8_t* ub_img_plane(const de265_image* img, int c) {
  int stride = 0;
  return de265_get_image_plane(img, c, &stride);
}
EXPORT(ub_img_stride) int ub_img_stride(const de265_image* img, int c) {
  int stride = 0;
  de265_get_image_plane(img, c, &stride);
  return stride;
}
EXPORT(ub_img_pts) double ub_img_pts(const de265_image* img) {
  return (double)de265_get_image_PTS(img);
}
EXPORT(ub_img_full_range) int ub_img_full_range(const de265_image* img) {
  return de265_get_image_full_range_flag(img);
}
EXPORT(ub_img_matrix) int ub_img_matrix(const de265_image* img) {
  return de265_get_image_matrix_coefficients(img);
}

}  // extern "C"

// libc++ in the WASI sysroot references these from operator new; the decoder
// is built with -fno-exceptions, so allocation failure aborts the instance.
extern "C" void* __cxa_allocate_exception(unsigned long) { abort(); }
extern "C" void __cxa_throw(void*, void*, void (*)(void*)) { abort(); }
