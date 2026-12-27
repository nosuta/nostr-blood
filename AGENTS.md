# AGENTS.md

Guidance for AI coding agents working in the **nostr-blood** repository.

nostr-blood is a Blood implementation of the Nostr client protocol, replacing
`../nostr` (the client-only Go fork of go-nostr). It is a rewrite, not a fork:
upstream go-nostr changes are ported manually, never merged. The Go repository
in `../nostr` remains the behavioral reference — its tests and `testdata/`
vectors define correctness.

## Ground rules

- **Comments and docs in English**, even if the user writes in another language.
- **Do not commit** unless explicitly asked.
- **Pre-alpha Blood**: pin the toolchain (`toolchain:` in `package.blood`)
  and expect breaking compiler/stdlib changes. Blood crypto and TLS are
  unaudited; never present this library as production-audited.
- `blood check` and `blood test` (run from the repo root; auto-syncs disk)
  must pass before finishing any change. Run `blood guide` / `blood guide std`
  locally for syntax and stdlib signatures instead of guessing.
- Prefer existing Blood packages (`http`, `sql`, `regex`, `md`, `yaml`, …)
  over hand-rolling, but verify a package's capability requirements
  (`blood pkg add` prints the needed `caps`/`Grant` lines).

## Architecture

### Layering (mirrors the Go fork, adapted to Blood services)

1. **Core types** (`nostr` namespace): `Event`, `Filter`, `Tags`, `Pointers`,
   envelopes, kinds. Pure logic, no I/O, no FFI.
2. **Crypto shim** (`csrc/`): vendored `libsecp256k1` C sources (schnorrsig +
   extrakeys modules) compiled via `c_sources`, wrapped in an `extern service`.
   Do **not** use Blood's `pkg/secp256k1`: it is ECDSA-verify/recovery only —
   no BIP340 Schnorr, no secret-key/signing operations, no ECDH, and no
   auto-link on Android/iOS/wasm.
3. **Transport**: sans-I/O state machines (relay, subscription, pool) that
   consume/produce byte or message frames. Concrete I/O lives at the edges:
   native via `http.WsConn` (ws/wss), web via a JS host (see `docs/TODO.md`).
4. **NIP packages**: one Blood package (or namespace module) per NIP,
   mirroring `../nostr/nipXX/` where practical.

### Invariants (do not break)

- **Event serialization is byte-exact.** `Event.Serialize()` output feeds the
  SHA-256 event ID and signature verification. Field order, spacing, and
  escaping must match the Go implementation exactly; hand-roll the serializer
  instead of relying on `@derive(std.Json)` field ordering. Unknown-field
  tolerance on decode matches the Go fork.
- **ECDH shared secret = affine X coordinate (32 bytes, big-endian)** of
  `sk * pubpoint`, exactly as `nip44.computeSharedSecret` in the Go fork.
  libsecp256k1's default ECDH hash is *not* this — the C shim must use a
  custom hash/ECDH path that returns the raw X coordinate. NIP-44 then
  applies HKDF-Extract with info `"nip44-v2"`.
- **Schnorr signing aux randomness comes from the `Random` service** passed
  by the caller. Never sign with a fixed/zero aux outside tests.
- **Secrets are wiped.** Secret keys and derived conversation keys use
  `std.crypto` wipe facilities; never log key material.
- **Transport is sans-I/O.** Relay/pool logic operates on frames/events and
  an injected clock (`std.sys.Clock`), so the same code runs natively and in
  the web worker. Blocking read loops do not exist on wasm (single thread,
  cooperative tasks) — the pool must be drivable by delivery/pump calls.
- **Capability discipline**: functions declare `needs { ... }` for every
  service they use (Fs, Net, Random, Clock, the crypto shim). Frontends
  `provide` concrete layers at the root. No ambient host access.

## FFI / C shim rules (hard-won)

- The shim follows the spike in
  `/private/var/folders/1_/zbft94115878k3br4tk_6wf80000gn/T/opencode/blood-secp`
  (copy it in during scaffolding, then maintain it here): vendored
  `libsecp256k1` sources + `shim.c`, compiled with
  `-DENABLE_MODULE_SCHNORRSIG -DENABLE_MODULE_EXTRAKEYS
  -DECMULT_GEN_PREC_BITS=4 -DECMULT_WINDOW_SIZE=15`.
- Always pass `-DUSE_EXTERNAL_DEFAULT_CALLBACKS` and provide the default
  callbacks in the shim (trap). libsecp256k1's built-in callbacks reference
  `fprintf`/`stderr`/`abort`, which breaks freestanding wasm links; the shim
  additionally defines `__wasm32__`-guarded `fprintf`/`abort`/`stderr` stubs
  for the `VERIFY_CHECK` path.
- Blood rejects absolute paths in `c_flags`; SDK-specific flags (wasi sysroot
  includes) go through a `BLOOD_CC` wrapper named `clang`, never `c_flags`.
- The vendored tree has **no ecdh module**. Upstream master's module does not
  compile against this older core (version mismatch errors). ECDH is
  implemented in the shim (`shim_ecdh`) with public APIs only:
  `ec_pubkey_parse` (0x02||x) → `ec_pubkey_tweak_mul` → x-only serialize,
  which yields the raw affine X coordinate. Verified byte-identical against
  the Go nip04/nip44 vectors.
- Slice ABI reminder: a Blood `[u8]` parameter crosses to C as `(ptr, len)`
  pairs; `@ptr` parameters are a flat pointer. Keep the C signatures and the
  `extern service` declarations in lockstep.

## Build / test

```sh
# Everything (native + wasip1 + unknown-unknown + Node smoke; SKIP_WASM=1 = native only)
sh scripts/check-all.sh

# Native (default)
blood check
blood test

# Wasm targets (needs the wasi-sdk environment)
source ~/.local/wasi-sdk-env.sh   # BLOOD_CC + BLOOD_WASM_LD (see docs/TODO.md)
export BLOOD_CC="$PWD/wasmwrap/clang"   # only for wasm32-unknown-unknown + C sources
blood build nostr.spike_check --target wasm32-wasip1 --emit cdylib -o spike_wasi.wasm
blood build nostr.spike_check --target wasm32-unknown-unknown --emit cdylib -o spike_unknown.wasm
node run.mjs spike_unknown.wasm   # smoke harness: expects spike_check() == 5
# Web shell (unknown-unknown; needs the wasm-ld wrapper for --allow-undefined):
export BLOOD_WASM_LD="$PWD/wasmwrap/wasm-ld"
blood build nostr.transport.nb_init --target wasm32-unknown-unknown --emit cdylib -o nostr-web.wasm
node scripts/web-smoke.mjs nostr-web.wasm        # fake-relay smoke
node scripts/web-browser.mjs                    # real Chrome + local relay (needs Chrome)
```

- For `wasm32-unknown-unknown`, `wasmwrap/clang` substitutes the wasip1
  triple for C compilation (wasi headers reject non-WASI targets). Unset
  `BLOOD_CC` (or use the wrapper's passthrough) for native builds.
- Correctness gates are the Go vectors in `../nostr/testdata/` and the Go
  test suites (event/filter/nip44/nip46/…). Port vectors first, code second.
- Live-relay tests are opt-in and must never run in the default test suite.

## Repo map (target layout)

| path | what it is |
|---|---|
| `csrc/` | vendored libsecp256k1 (schnorrsig+extrakeys) + `shim.c` |
| `*.blood` (root package `nostr`) | core types: event, filter, tags, pointers, envelopes, keys |
| `nipXX/` | per-NIP packages (nip19 bech32, nip44, nip46, …) |
| `transport/` | relay/subscription/pool sans-I/O state machines |
| `web/` | JS host (`host.js`) + browser smoke page — see `docs/WEB_HOST_CONTRACT.md` |
| `wasmwrap/` | `BLOOD_CC` wrapper for wasm C compilation |
| `docs/TODO.md` | phased plan and open decisions |

## Status

Scaffolding phase. See `docs/TODO.md` for the plan; the crypto spike
(BIP340 sign/verify + pubkey via vendored C, verified native and on both
wasm targets) is the starting point.
