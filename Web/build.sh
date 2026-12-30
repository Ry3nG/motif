#!/bin/bash
set -eu
cd "$(dirname "$0")/.."
# Zig 0.14.1
zig cc -target wasm32-wasi -mexec-model=reactor -O3 -msimd128 \
  -Wl,--export=motif_find -Wl,--export=motif_variation -Wl,--export=motif_align -Wl,--export=motif_discover -Wl,--export=malloc -Wl,--export=free \
  -Wl,--strip-all Mac/Sources/*.c -o Web/motion.wasm
chmod 644 Web/motion.wasm
