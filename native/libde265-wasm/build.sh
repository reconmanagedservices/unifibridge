#!/usr/bin/env bash
# Build libde265 (LGPL-3.0-or-later) to a standalone WASM module using plain
# clang + the WASI sysroot. No Emscripten required.
#
# Requirements (Debian/Ubuntu):
#   apt-get install clang lld wasi-libc libc++-18-dev-wasm32 \
#                   libc++abi-18-dev-wasm32 libclang-rt-18-dev-wasm32
#
# Output: src/public/wasm/libde265{,-simd}.wasm
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
LIBDE265_REPO="https://github.com/strukturag/libde265.git"
LIBDE265_TAG="v1.0.16"
LIBDE265_COMMIT="7ba65889d3d6d8a0d99b5360b028243ba843be3a"
SRC="${LIBDE265_SRC:-$ROOT/.cache/libde265}"
OUT="$ROOT/src/public/wasm"
BUILD="$ROOT/.cache/libde265-build"
CXX="${CXX_WASM:-clang++}"
CC="${CC_WASM:-clang}"

if [ ! -d "$SRC/.git" ]; then
  git clone --depth 1 --branch "$LIBDE265_TAG" "$LIBDE265_REPO" "$SRC"
fi
actual="$(git -C "$SRC" rev-parse HEAD)"
if [ "$actual" != "$LIBDE265_COMMIT" ]; then
  echo "libde265 commit mismatch: expected $LIBDE265_COMMIT, got $actual" >&2
  exit 1
fi

mkdir -p "$BUILD/libde265" "$OUT"
cat > "$BUILD/config.h" <<'EOF'
#define HAVE_POSIX_MEMALIGN 1
#define HAVE_STDINT_H 1
#define HAVE_STDBOOL_H 1
EOF
sed -e 's/@NUMERIC_VERSION@/0x01001000/' -e 's/@PACKAGE_VERSION@/1.0.16/' \
  "$SRC/libde265/de265-version.h.in" > "$BUILD/libde265/de265-version.h"

# Decoder sources only (no encoder, no x86/arm assembly).
DEC_SOURCES=(
  alloc_pool bitstream cabac configparam contextmodel de265 deblock decctx dpb
  fallback-dct fallback-motion fallback image intrapred md5 motion nal-parser nal
  pps quality refpic sao scan sei slice sps threads transform util visualize vps vui
)

COMMON_FLAGS=(
  --target=wasm32-wasi --sysroot=/usr
  -O3 -DNDEBUG -fno-exceptions -ffunction-sections -fdata-sections
  -DHAVE_CONFIG_H -DLIBDE265_STATIC_BUILD -D_WASI_EMULATED_SIGNAL
  -include "$HERE/stub/ub_compat.h" -I"$HERE/stub" -I"$BUILD" -I"$SRC" -I"$SRC/libde265"
  -Wno-everything
)

build_variant() {
  local name="$1"; shift
  local extra=("$@")
  local objdir="$BUILD/obj-$name"
  mkdir -p "$objdir"
  local objs=()
  for s in "${DEC_SOURCES[@]}"; do
    "$CXX" "${COMMON_FLAGS[@]}" "${extra[@]}" -std=c++11 -c "$SRC/libde265/$s.cc" -o "$objdir/$s.o"
    objs+=("$objdir/$s.o")
  done
  "$CXX" "${COMMON_FLAGS[@]}" "${extra[@]}" -std=c++11 -c "$HERE/bridge.cc" -o "$objdir/bridge.o"
  objs+=("$objdir/bridge.o")
  "$CXX" "${COMMON_FLAGS[@]}" "${extra[@]}" -mexec-model=reactor \
    -Wl,--gc-sections -Wl,--strip-all -Wl,-z,stack-size=1048576 \
    -Wl,--initial-memory=33554432 -Wl,--max-memory=1073741824 \
    "${objs[@]}" -lwasi-emulated-signal -o "$OUT/$name.wasm"
  echo "built $OUT/$name.wasm ($(wc -c < "$OUT/$name.wasm") bytes)"
}

build_variant libde265
build_variant libde265-simd -msimd128

# Record provenance next to the binaries (LGPL source offer).
cat > "$OUT/libde265.SOURCE.txt" <<EOF
libde265 $LIBDE265_TAG ($LIBDE265_COMMIT)
Source: $LIBDE265_REPO
License: GNU Lesser General Public License v3.0 or later
Built with: $("$CXX" --version | head -1)
Wrapper: native/libde265-wasm/bridge.cc
Rebuild: native/libde265-wasm/build.sh
EOF
