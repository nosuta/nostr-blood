#!/bin/sh
# Phase 0 CI-style gate: native check/test, then wasip1 + unknown-unknown
# wasm builds of nostr.spike_check, each smoked under Node (run.mjs).
#
# Wasm builds need the wasi-sdk env (see AGENTS.md):
#   source ~/.local/wasi-sdk-env.sh
# SKIP_WASM=1 skips the wasm targets (native only).
set -eu
cd "$(dirname "$0")/.."

echo "== native: blood check =="
( unset BLOOD_CC; blood check )
echo "== native: blood test =="
( unset BLOOD_CC; blood test )

if [ "${SKIP_WASM:-0}" = "1" ]; then
    echo "== wasm skipped (SKIP_WASM=1) =="
    exit 0
fi

if [ ! -f "$HOME/.local/wasi-sdk-env.sh" ]; then
    echo "error: ~/.local/wasi-sdk-env.sh not found; install wasi-sdk or set SKIP_WASM=1" >&2
    exit 1
fi
# Exports BLOOD_CC (wasi clang) and BLOOD_WASM_LD.
. "$HOME/.local/wasi-sdk-env.sh"

echo "== wasm32-wasip1: build + node smoke =="
BLOOD_CC="$WASI_SDK/bin/clang" \
    blood build nostr.spike_check --target wasm32-wasip1 --emit cdylib -o spike_wasi.wasm
node run.mjs spike_wasi.wasm

echo "== wasm32-unknown-unknown: build (BLOOD_CC=wasmwrap/clang) + node smoke =="
BLOOD_CC="$PWD/wasmwrap/clang" \
    blood build nostr.spike_check --target wasm32-unknown-unknown --emit cdylib -o spike_unknown.wasm
node run.mjs spike_unknown.wasm

echo "all targets passed"
