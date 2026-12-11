/* RNNoise 0.2 includes "os_support.h" (an Opus header) from vec.h / vec_neon.h but does
   not ship it. Map the few Opus helpers it uses onto RNNoise's own equivalents. */
#ifndef EARGASM_OS_SUPPORT_SHIM_H
#define EARGASM_OS_SUPPORT_SHIM_H

#include "common.h"

#define OPUS_CLEAR(dst, n) RNN_CLEAR(dst, n)
#define OPUS_COPY(dst, src, n) RNN_COPY(dst, src, n)
#define OPUS_MOVE(dst, src, n) RNN_MOVE(dst, src, n)

#endif
