# nostr-blood TODO

Blood replacement for `../nostr` (client-only Go fork of go-nostr,
~16.4k non-test lines). Behavioral reference: the Go repo's tests and
`testdata/` vectors. Order matters: crypto core first (spike-verified),
then transport, then the long tail of NIPs, web last.

## Phase 0 — Scaffolding

- [x] Copy the verified spike into this repo: `csrc/shim.c` + vendored
      `libsecp256k1` (schnorrsig+extrakeys), `wasmwrap/clang` (BLOOD_CC
      wrapper substituting the wasip1 triple for `wasm32-unknown-unknown`
      C compilation), `run.mjs` Node smoke harness.
      Spike origin: `/private/var/folders/1_/zbft94115878k3br4tk_6wf80000gn/T/opencode/blood-secp`
      (copied 2026-12-28, before that temp dir is reclaimed). The spike
      Blood file lives on as `spike_check.blood` (`nostr.spike_check`,
      5/5 checks) until Phase 2 lands the real key API.
- [x] `package.blood` with pinned `toolchain: "0.0.25"`. Layout decided:
      single `nostr` package — root `*.blood` for core types, `nipXX/`,
      `transport/` and `web/` as namespace subdirectories, no workspace
      and no per-NIP `package.blood` (the FFI `csrc/` shim belongs to the
      one root package).
- [x] wasi env documented (`source ~/.local/wasi-sdk-env.sh`, see
      AGENTS.md "Build / test"); CI-style script `scripts/check-all.sh`
      builds all three targets (native, wasip1, unknown) and runs the
      Node smoke test. `SKIP_WASM=1` runs native only.

## Phase 1 — Core types (pure Blood)

- [x] `Event`, `Filter`, `Tags`, `Pointers`, envelopes, kinds — plus the
      `ID`/`PubKey`/`Sig`/`Timestamp` value types, `normalize_url` /
      `normalize_ok_message`, `is_valid_relay_url`, and event ordering
      helpers (`compare_event`, `is_older`).
- [x] Hand-written `Serialize()` — byte-exact vs Go (field order, escaping),
      verified against Go-measured vectors including control-character
      cases; event ID hashing on top of it. JSON marshaling deliberately
      uses the Go easyjson spellings instead (\b/\f as \u0008/\u000c,
      U+2028/U+2029 escaped), which differ from `Serialize`.
- [x] Port vectors: `../nostr/event_test.go`, `filter_test.go`,
      `envelopes_test.go`, `normalize_test.go`, `tag_test.go`, `types_test.go`
      (as `*_tests.blood`). Gate: identical IDs on every vector, and
      signature *verification* over the vectors passes through the shim.
      Signing/`Generate`/pubkey point-validation are Phase 2 (keys.go);
      `NormalizeHTTPURL` is deferred to Phase 5 (nip05).

## Phase 2 — Keys and crypto core

- [x] `SecretKey`/`PubKey` (hex, bech32 via nip19), BIP340 sign/verify and
      x-only pubkey through the C shim — spike already proves
      sk=1 → generator Gx, sign→verify, tamper rejection. Ported Go
      `keys.go`/`signature.go` semantics with the libsecp256k1 backend as
      the only backend (`Event.sign`, `schnorr_sign`/`schnorr_verify`,
      pubkey point validation via new `shim_pubkey_parse`). `KeySigner`
      (keyer/plain.go) covers signing; its NIP-44 cipher half is Phase 3.
- [x] Secret wiping on all key material paths (`SecretKey.wipe` + `Wipe`
      impl, temp buffers/aux wiped via `std.crypto.Secret`); aux randomness
      from the `std.sys.Random` service.
- [x] nip19 (`nip19/`: bech32 codec + TLV encode/decode for
      npub/nsec/note/nprofile/nevent/naddr, `Pointer` enum dispatch),
      nip13 (`nip13/`: difficulty/check/committed/do_work — single-threaded
      deterministic search instead of Go's goroutine race), timestamp/kind
      helpers (done in Phase 1).

## Phase 3 — ECDH and encrypted NIPs

- [x] **ECDH shim**: shared secret = affine X coordinate (32B BE) of
      `sk * pubpoint` (per Go `nip44.computeSharedSecret` / nip04).
      Route taken: public-API variant of (b) — `shim_ecdh` parses the x-only
      pubkey at even Y, multiplies with `ec_pubkey_tweak_mul`, and serializes
      x-only (the raw X coordinate; never libsecp256k1's default ECDH hash).
      Gate passed: byte-identical shared secrets vs Go vectors for nip04
      (nostr-tools payload) and nip44 (all conversation-key vectors).
- [x] nip44 v2 (HKDF-SHA256 extract/expand + ChaCha20 + HMAC-SHA256,
      padding rules) — all 101 Go vectors from `../nostr/nip44/nip44_test.go`
      ported (the 10MB large-payload test omitted; CryptLong covers 64KiB).
- [x] nip04 (AES-256-CBC implemented in pure Blood — std exposes AES only
      via GCM; FIPS-197 vector + Go nostr-tools vector pass), nip17
      `prepare_message` core + nip59 giftwrap seal/open (`gift_wrap` /
      `gift_unwrap` on KeySigner). Pool publish/listen halves are Phase 4.
- [x] nip49 (`nip49/`: std scrypt confirmed available, XChaCha20-Poly1305
      built on HChaCha20 + std ChaCha20-Poly1305; NFKC via generated
      decomposition tables restricted to < U+3000 + fullwidth, Hangul
      algorithmic) and nip06 (`nip06/`: BIP39 English wordlist generated
      into `wordlist.blood` match tables; BIP32 m/44'/1237'/0/0/0 via
      HMAC-SHA512 + shim `privkey_tweak_add`, vectors measured from Go).

## Phase 4 — Relay transport (native)

- [x] Relay connection state machine over `http.WsConn` (wss via
      `pkg/tls/io`):REQ/EVENT/EOSE/CLOSED/NOTICE/AUTH flows, subscription
      lifecycle, ping/pong, close codes. Sans-I/O core, socket shell.
      Done as `transport/relay_core.blood` (pure RelayCore: feed/pump ->
      actions/outs, ping 19s/800ms×3, fake-EOSE deadlines) +
      `transport/pool_shell.blood` native shell. Note: the Blood http
      shell dials IPv4 only (documented http limitation).
- [x] Pool: multi-relay fan-out, AUTH dedup, cooldowns, filter merging,
      batched fetch — ported from `../nostr/pool*.go` semantics as
      `transport/pool_core.blood` (sans-I/O: usableRelays/settle/cooldown
      snapshots with unix-second persistence shape, publish/subscribe
      fan-out with ID dedup and EOSE aggregation, 5-min AUTH signature
      cache) driven by the synchronous native shell (publish/fetch/
      subscribe+poll). Singleflight AUTH and middleware hooks are not
      ported (the sans-I/O core is single-threaded; hooks return with
      the task-based shell if needed).
- [x] Local-relay integration test (opt-in, not in default suite):
      `transport/live_tests.blood`, enabled by
      `NOSTR_BLOOD_LOCAL_RELAY=ws://127.0.0.1:7777`, verified end-to-end
      (connect → AUTH challenge → publish/OK → REQ fetch/EOSE) against a
      temporary Go relay. The `http` dep (caps Clock/Fs/Net/Process/
      Random/Scheduler) is declared in `package.blood`; its grants live
      in the parent `../workspace.blood` and the lock in
      `../package.lock` (workspace-root files, outside this repo).

## Phase 5 — Remaining NIPs (port in this order)

- [x] nip05 (well-known fetch over http.Client; identifier parse/validate
      pure helpers), nip11 (relay info document parse + fetch), nip42
      (challenge/response helpers incl. validate_auth_event), nip65 (relay
      list parse), nip10/14/22/27/31/40/57/70/73/92/94 (small pure
      helpers; nip73 ExternalPointer joins the root `Pointer` enum).
      nip23 uses the Blood `md` package (GFM, heading ids, raw HTML
      escaped) plus a targeted sanitizer scanner — deviations from
      gomarkdown+bluemonday: no target="_blank", raw-HTML video embeds
      are escaped rather than allowed (documented in nip23.blood).
- [x] nip29 (group metadata/admins/members/roles/livekit events +
      moderation actions prepare/apply), nip34 (repository/state events;
      patch parsing is a gitdiff subset: file headers + email header),
      nip45 (HyperLogLog sketch + filter/event offsets), nip52/53/54
      (calendar/live-event parse + tag serialization with Go quirks
      replicated and commented; nip54 identifier normalization on the
      restricted NFKC tables, article HTML is a documented djot subset).
- [x] nip46: static-key signer (connect/get_public_key/sign_event/
      nip44+nip04 crypt/ping/switch_relays, duplicate suppression,
      nostrconnect URI handling + generation) and a poll-driven bunker
      client over the transport Pool (RPC liveness via ping). The Go
      `Signer` interface and AuthorizeRequest hook are not ported
      (concrete signer type instead); `switch_relays` is implemented
      correctly here where Go discards the result (documented).
- [x] nip77 negentropy (varint encode/decode guards incl. overflow,
      Abort semantics, vector storage with accumulator fingerprints,
      NEG-* envelopes, pool-driven sync returning want/send id sets).
- [x] nip61 (nuts user wallets) and nip60 (Cashu wallet via gonuts):
      **dropped from nostr-blood scope** (decided 2026-12-28): no
      consumer in the Blood stack (concord-blood/blooder do not use
      Cashu), and gonuts has no Blood equivalent — a port means
      reimplementing the mint protocol, token formats and wallet state
      machine (~2.6k lines incl. tests in the Go fork) as a second
      library. Revisit as its own package (e.g. cashu-blood) if a
      consumer appears; the EC point ops it needs (tweak/combine via
      public APIs) are reachable from the shim when that day comes.
- [x] nipb0 blossom: I/O-free BUD-02 types (BlobDescriptor JSON,
      upload URL, extension table) and BUD-11 auth event/header helpers
      only (HTTP client stays frontend-side, as in the Go fork).

## Phase 6 — Web (JS host)

- [x] Web host contract decided (2026-12-28): `docs/WEB_HOST_CONTRACT.md`
      — JS→Blood exports `deliver_open`/`deliver_text`/`deliver_pong`/
      `deliver_close`, `pump(now_ms)`, `complete_fetch`/`fail_fetch`;
      Blood→JS imports `host_open`/`host_send_text`/`host_ping`/
      `host_close`/`host_fetch`/`host_random`/`host_now_ms`. Notable
      decision: browser WebSockets expose no ping API, so `host_ping` is
      a local liveness ack and the core's 3-strike ping close is inert
      on web (close/error events carry liveness).
- [x] JS host implementation (`web/host.js`, single source here) and the
      delivery-driven web pool shell over PoolCore, per the contract
      (done 2026-12-28): `transport/web_shell.blood` (shell + JsHost
      imports + JsRandom layer; queued frames while connecting,
      attach-on-open subscriptions via PoolCore.attach_sub_relay,
      AUTH answering, pool/HTTP fetch state machines), `csrc/host_stub.c`
      native recording stubs, and `transport/web_exports.blood`
      (`nb_*` exports; state persists across calls in a std.hot box
      threaded by the host as an opaque u64). Single-threaded wasm ⇒ no
      blocking reads; pool makes progress inside delivery calls. One
      known cost: none structurally — the box holds the live shell, no
      per-call serialization.
- [x] Re-verify both wasm targets in a real browser harness (done
      2026-12-28): `scripts/web-browser.mjs` drives headless Chrome
      (CDP) through `web/browser_smoke.html` — spike_check() == 5 on
      unknown-unknown and wasip1, then the web module over a real
      WebSocket to a local relay (EVENT/EOSE, signed AUTH answer,
      publish OK, pool + HTTP fetch, close), with relay-side frame
      assertions. The Node fake-relay smoke (`scripts/web-smoke.mjs`,
      incl. the relay_js close-code/reason tables) runs in check-all
      everywhere; the browser step runs when Chrome is present.
- [x] Integration decision with ../blooder: worker entry lives there;
      this repo provides transport + JS host assets. Breaking contract
      changes land in lockstep between the two repos.

## Phase 7 — Interop & parity

- [x] Cross-check done (2026-12-28): the same three fixed events (secret
      key 1; plain, control-char/unicode, and tag-heavy bodies) hash to
      byte-identical IDs in Go and here. Go-signed events ingest and
      verify here, and Blood-signed events verify in the Go fork
      (`VerifyIDAndSignature`, fork head `11e0693`) — vectors and tamper
      rejection live in `interop_tests.blood` (inline, per repo
      convention). The shared `../nostr/testdata/messages.jsonl` ingest
      check is the opt-in `testdata_tests.blood` (all 532 EVENT envelopes
      parse, check ID, and verify; enable with
      `NOSTR_BLOOD_TESTDATA_MESSAGES=<path>`).
- [x] Upstream review done (2026-12-28) since `../nostr/UPSTREAM_BASE`
      (`26892fc`): the gitnostr mirror (`8f05cbe`) adds only the nip0a
      DHT package (not ported; unused by concord). Canonical GitHub
      (`18369d4`) has 15 client-path commits, all reviewed: pool
      reconnect rework and relay race/cleanup are Go pool/goroutine
      internals (the fork pool already diverges; the Blood shell is
      caller-driven — not ported), nip44/nip11/logging-default commits
      are cosmetic or N/A, the gonuts bump is moot (nip60/61 dropped, see Phase 5),
      the Pointer hidden-nil removal is unrepresentable in the Blood
      enum, and `57683d4` (nip46 label) is already in the fork. Two
      behavioral fixes were checked against Blood and needed no code
      change: nip27 `ws://` prefix parsing (`dde31e3`, regression test in
      `nip27/blocks_tests.blood`) and nip42 missing-`relay`-tag handling
      (`1e42994`, already a typed `MissingRelayTag` error; regression
      test in `nip42/nip42_tests.blood`). Bumping `UPSTREAM_BASE` in
      `../nostr` itself remains that repo's maintainer step.
- [x] Live-relay smoke (opt-in): covered by the Phase 4
      `transport/live_tests.blood` (connect → AUTH → publish/OK → REQ
      fetch/EOSE, verified end-to-end against a temporary Go relay);
      rerun anytime with `NOSTR_BLOOD_LOCAL_RELAY=ws://127.0.0.1:7777`.

## Open questions

None open as of 2026-12-28. Resolved:

- ECDH route: decided in Phase 3 (public-API tweak-mul variant; see
  the Phase 3 entry).
- nip60 scope: dropped from nostr-blood (see the Phase 5 entry).
- NIP-67 EOSE hints: already ported — `RelayCore` parses the
  auth/finish/more hints into `RelayOut.Eose.hint` (Phase 4) and
  `PoolOut.Eose` carries them through the pool; no day-one gap.
