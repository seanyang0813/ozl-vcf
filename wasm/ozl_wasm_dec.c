#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <emscripten/emscripten.h>
#include "openzl/zl_decompress.h"
#include "openzl/zl_errors.h"

static ZL_DCtx* g_dctx = NULL;

static ZL_DCtx* get_dctx(void) {
    if (!g_dctx) {
        g_dctx = ZL_DCtx_create();
    }
    return g_dctx;
}

EMSCRIPTEN_KEEPALIVE
void* ozl_malloc(size_t n) {
    return malloc(n);
}

EMSCRIPTEN_KEEPALIVE
void ozl_free(void* p) {
    free(p);
}

EMSCRIPTEN_KEEPALIVE
size_t ozl_decompressed_size(const uint8_t* src, size_t src_len) {
    if (!src || src_len == 0) {
        return (size_t)-1;
    }
    ZL_Report r = ZL_getDecompressedSize(src, src_len);
    if (ZL_isError(r)) {
        return (size_t)-1;
    }
    return ZL_validResult(r);
}

EMSCRIPTEN_KEEPALIVE
size_t ozl_decompress_frame(const uint8_t* src, size_t src_len,
                            uint8_t* dst, size_t dst_cap) {
    if (!src || src_len == 0 || !dst || dst_cap == 0) {
        return (size_t)-1;
    }
    ZL_DCtx* dctx = get_dctx();
    if (!dctx) {
        return (size_t)-1;
    }
    ZL_Report r = ZL_DCtx_decompress(dctx, dst, dst_cap, src, src_len);
    if (ZL_isError(r)) {
        return (size_t)-1;
    }
    return ZL_validResult(r);
}
