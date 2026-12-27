# Web host contract (v1, decided 2026-12-28)

The boundary between the Blood wasm module (sans-I/O cores + a
delivery-driven pool shell) and the browser JS host. The contract is
decided here; the implementation is Phase 6 work in `docs/TODO.md`.

Ownership:

- **nostr-blood** owns the cores (`transport/relay_core.blood`,
  `transport/pool_core.blood`), the web pool shell, and the JS host glue
  (`web/host.js`, single source, versioned with this repo).
- **../blooder** owns the worker entry (`web/` there): it instantiates
  the module, owns `postMessage` envelope routing, and stamps
  `Response.request_port` (native leaves it 0). It vendors/copies
  `host.js` from here; the import/export names below are the lockstep
  surface between the two repos.
- **concord-blood**'s OPFS store shim (later phase) follows the same
  pattern but is a separate import set, not part of this contract.

## Module exports (JS → Blood)

All exports are synchronous, never trap on malformed input, and make all
progress (feed, AUTH signing, due actions) before returning — there are
no timers or threads inside the module. `now_ms` comes from the host
clock import.

- `deliver_open(conn_id)` — the WebSocket for `conn_id` is open. The
  shell attaches the `RelayCore`, calls `mark_open`, and flushes any
  frames queued while connecting (REQ/EVENT generated before open).
- `deliver_text(conn_id, text)` — one relay text frame. Fed through
  `PoolCore.feed`; an AUTH challenge is answered (sign + submit via the
  host imports) inside this call. Binary frames arrive here too: the
  host decodes with `TextDecoder` (lossy), matching the native shell's
  `from_utf8_lossy` for binary messages.
- `deliver_pong(conn_id)` — liveness acknowledgement for a ping (see the
  ping deviation below).
- `deliver_close(conn_id, code, reason)` — socket closed or failed.
  Routes to `PoolCore.connection_lost`. Idempotent: unknown or already
  closed ids are ignored.
- `pump(now_ms)` — run due deadlines (fake-EOSE, ping strikes, fetch
  timeouts). The host calls it on a 250 ms interval and after every
  delivery. Cooldown expiry needs no timer: it is pull-based inside the
  cores.
- `complete_fetch(fetch_id, status, body)` / `fail_fetch(fetch_id, msg)`
  — resolve a pending host fetch. `status <= 0` means transport failure
  and `body` is the error message. Unknown or already-resolved ids are
  ignored (late completions after a shell timeout are expected).

## Host imports (Blood → JS)

Fire-and-forget calls into the JS host, implemented by an extern service
in the web shell. They must never throw into wasm: any failure is
reported back through `deliver_close` / `fail_fetch`.

- `host_open(conn_id, url)` — create the `WebSocket`, wire its events to
  the `deliver_*` exports. Failure must still surface as
  `deliver_close(conn_id, 1006, reason)`, never silently.
- `host_send_text(conn_id, text)` — `ws.send(text)`. The shell only
  sends after `deliver_open`, but the host must handle the residual race
  (socket closed in between) by delivering the close.
- `host_ping(conn_id)` — **deviation from native**: browser WebSockets
  expose no ping API, so the host does nothing on the wire and queues a
  `deliver_pong(conn_id)` for after the current export returns. The
  core's 3-strike ping close is therefore inert on web; liveness relies
  on browser close/error events, exactly as in the Go `relay_js.go`
  transport's practical behavior.
- `host_close(conn_id, code, reason)` — `ws.close(code, reason)` with
  the code clamped to 1000 or 3000–4999 and the reason truncated to 123
  bytes (invalid close arguments throw in browsers; same constraint as
  the Go fork's `relay_js.go`). The resulting close event is still
  delivered via `deliver_close` (idempotent).
- `host_fetch(fetch_id, url, headers_text, body)` — async `fetch` for
  NIP-05/NIP-11 lookups. V1 is GET-only with an empty body;
  `headers_text` is `name: value` lines joined by `\n`. Completion goes
  through `complete_fetch` / `fail_fetch`.
- `host_random(n)` → bytes, and `host_now_ms()` → u64 — entropy
  (`crypto.getRandomValues`, for Schnorr aux randomness and key
  generation; never a fixed/zero source) and the clock backing the
  `Random`/`Clock` service layers. Exact Blood service wiring is a
  shell implementation detail; these import names are the contract.

## Rules

- **ID spaces**: `conn_id` and `fetch_id` are i64, allocated monotonically
  from 1 by the Blood shell in two independent spaces. The host keeps
  maps keyed by them and deletes entries on close/completion.
- **No reentrancy**: the host must not call an export from inside a
  `host_*` import. Queue socket/fetch events and dispatch them after the
  current export returns (the pong queue above is the one systematic
  case).
- **Single-threaded progress**: every state change happens inside an
  export call. The host owns timers (`pump` interval) and socket events;
  Blood owns all protocol state.
- **Framing**: text frames cross as JS strings ↔ Blood `str` (UTF-8).
  Malformed frames are dropped by the cores (`Unknown` outs), never
  fatal.
- **Module**: `wasm32-unknown-unknown` cdylib, imports limited to the
  `host_*` set above, gated by `scripts/check-all.sh`. The wasip1 target
  remains for the native-style spike checks only.

## Tests (implementation phase)

1. Node fake-host harness (extending the `run.mjs` pattern): fake
   WebSocket/fetch objects drive `deliver_*`/`pump`/`complete_fetch`
   through the relay_js_test.go scenario shapes — connect, REQ, AUTH
   challenge/response, publish/OK, EOSE, close.
2. Real-browser worker smoke against a local relay, mirroring
   `../nostr/relay_js_test.go`.

Any breaking change to the names or semantics above bumps this contract
version and lands in lockstep with ../blooder's web entry.
