#!/bin/bash
set -eu
cd "$(dirname "$0")/.."
zig cc -target wasm32-wasi -mexec-model=reactor -O3 -msimd128 \
  -Wl,--export=motif_find -Wl,--export=motif_variation -Wl,--export=malloc -Wl,--export=free \
  -Wl,--strip-all Mac/Sources/Motion.c -o Web/motion.wasm
