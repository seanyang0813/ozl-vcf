#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WASM_DIR="${ROOT_DIR}/wasm"
BUILD_DIR="${WASM_DIR}/build-openzl"
OUT_DIR="${ROOT_DIR}/packages/ozl-vcf/wasm"

source /home/antigravity/emsdk/emsdk_env.sh

mkdir -p "${OUT_DIR}"

emcmake cmake -S "${ROOT_DIR}/third_party/openzl" -B "${BUILD_DIR}" -G Ninja \
  -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_C_FLAGS="-O3 -msimd128 -ffunction-sections -fdata-sections" \
  -DOPENZL_BUILD_CPP=OFF \
  -DOPENZL_BUILD_TOOLS=OFF \
  -DOPENZL_BUILD_CLI=OFF \
  -DOPENZL_BUILD_CUSTOM_PARSERS=OFF \
  -DOPENZL_BUILD_EXAMPLES=OFF \
  -DOPENZL_BUILD_TESTS=OFF \
  -DOPENZL_BUILD_WASM=OFF \
  -DOPENZL_ALLOW_INTROSPECTION=OFF \
  -DOPENZL_INSTALL=OFF \
  -DZSTD_MULTITHREAD_SUPPORT=OFF

cmake --build "${BUILD_DIR}" --target openzl -j4

# Find zstd and lz4 static archives built alongside openzl
ZSTD_LIB=$(find "${BUILD_DIR}" -name "libzstd.a" | head -n 1 || true)
LZ4_LIB=$(find "${BUILD_DIR}" -name "liblz4.a" | head -n 1 || true)
OPENZL_LIB=$(find "${BUILD_DIR}" -name "libopenzl.a" | head -n 1)

echo "Linking with: ${OPENZL_LIB} ${ZSTD_LIB} ${LZ4_LIB}"

emcc -O3 -msimd128 \
  -I"${ROOT_DIR}/third_party/openzl/include" \
  -I"${BUILD_DIR}/include" \
  "${WASM_DIR}/ozl_wasm_dec.c" \
  "${OPENZL_LIB}" ${ZSTD_LIB} ${LZ4_LIB} \
  -Wl,--gc-sections \
  -sMEMORY64=1 \
  -sWASM_BIGINT=1 \
  -sWASM=1 \
  -sALLOW_MEMORY_GROWTH=1 \
  -sINITIAL_MEMORY=16MB \
  -sMAXIMUM_MEMORY=512MB \
  -sSTACK_SIZE=2MB \
  -sMODULARIZE=1 \
  -sEXPORT_ES6=1 \
  -sEXPORT_NAME=createOzlDecoder \
  -sENVIRONMENT=web,worker,node \
  -sEXPORTED_FUNCTIONS= \
  -sEXPORTED_RUNTIME_METHODS=HEAPU8 \
  -o "${OUT_DIR}/ozl_dec.js"

ls -lh "${OUT_DIR}/ozl_dec.js" "${OUT_DIR}/ozl_dec.wasm"
