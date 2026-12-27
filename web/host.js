// JS host for the nostr-blood web shell (see docs/WEB_HOST_CONTRACT.md).
//
// Implements the wasm `env` imports (host_open/send_text/ping/close/
// fetch/random/now_ms) with browser/Node WebSocket + fetch + WebCrypto,
// and drives the Blood exports (nb_deliver_*, nb_pump, nb_complete_*).
// The opaque state handle is a std.hot box slot threaded through every
// call as a BigInt; this module owns it between calls.
//
// Browser close-code/reason clamping mirrors ../nostr/relay_js.go
// (browserCloseCode/browserCloseReason): browsers throw on close codes
// outside 1000 and 3000-4999 and on reasons over 123 bytes.

const enc = new TextEncoder();
const dec = new TextDecoder();

export function browserCloseCode(code) {
  code = Number(code);
  return code === 1000 || (code >= 3000 && code <= 4999) ? code : 1000;
}

export function browserCloseReason(reason) {
  const bytes = enc.encode(String(reason));
  if (bytes.length <= 123) return String(reason);
  // Truncate to 123 bytes, then back off to a valid UTF-8 boundary
  // (an incomplete trailing sequence decodes with U+FFFD).
  let end = 123;
  let out = dec.decode(bytes.subarray(0, end));
  while (out.endsWith('\uFFFD')) {
    end -= 1;
    out = dec.decode(bytes.subarray(0, end));
  }
  return out;
}

function parseHeaders(text) {
  const headers = {};
  for (const line of String(text).split('\n')) {
    const i = line.indexOf(':');
    if (i > 0) headers[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return headers;
}

/**
 * Instantiate the nostr web wasm module and return a host handle.
 *
 * options:
 *   WebSocket: WebSocket constructor (default globalThis.WebSocket;
 *              inject a fake in tests)
 *   fetch: fetch function (default globalThis.fetch)
 *   nowMs: clock in ms (default Date.now; injectable for tests)
 *   randomBytes: (n) => Uint8Array (default crypto.getRandomValues)
 *   pollCap: nb_poll buffer capacity (default 1 MiB)
 */
export async function createHost(wasmSource, options = {}) {
  const WebSocketImpl = options.WebSocket ?? globalThis.WebSocket;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const nowMs = options.nowMs ?? (() => Date.now());
  const randomBytes =
    options.randomBytes ??
    ((n) => {
      const a = new Uint8Array(n);
      globalThis.crypto.getRandomValues(a);
      return a;
    });
  const pollCap = options.pollCap ?? 1 << 20;

  let instance = null;
  let ex = null;
  let state = 0n;
  const sockets = new Map(); // String(connId) -> WebSocket
  const pendingEvents = [];
  let busy = false;
  let pumpTimer = null;

  function memory() {
    return instance.exports.memory;
  }
  function view(ptr, len) {
    return new Uint8Array(memory().buffer, ptr, len);
  }
  function readText(ptr, len) {
    return dec.decode(view(ptr, len));
  }
  function allocStr(s) {
    const bytes = enc.encode(s ?? '');
    if (bytes.length === 0) return { ptr: 0, len: 0 };
    const ptr = ex.blood_alloc(bytes.length, 1);
    view(ptr, bytes.length).set(bytes);
    return { ptr, len: bytes.length };
  }
  function freeStr(a) {
    if (a.ptr !== 0) ex.blood_free(a.ptr, a.len);
  }
  // Call an sret-returning export: fn(sretPtr, state, ...args); the
  // flat {state: i64, value: i64} result lands in the sret buffer.
  function callResult(fn, ...args) {
    const sret = ex.blood_alloc(16, 8);
    try {
      fn(sret, state, ...args);
      const dv = new DataView(memory().buffer, sret, 16);
      state = dv.getBigInt64(0, true);
      return dv.getBigInt64(8, true);
    } finally {
      ex.blood_free(sret, 16);
    }
  }
  function callState(fn, ...args) {
    state = fn(state, ...args);
    return state;
  }
  // Serialize export calls: socket/fetch events are queued while an
  // export is on the stack (host imports must not reenter).
  function dispatch(task) {
    if (busy) {
      pendingEvents.push(task);
      return;
    }
    busy = true;
    try {
      task();
    } finally {
      busy = false;
      while (pendingEvents.length > 0) {
        const next = pendingEvents.shift();
        busy = true;
        try {
          next();
        } finally {
          busy = false;
        }
      }
    }
  }
  function deliver(fn) {
    dispatch(fn);
  }

  // Deliver wrappers (free their string argument after the call).
  function deliverText(connId, text) {
    const a = allocStr(text);
    try {
      callState(ex.nb_deliver_text, connId, a.ptr, a.len);
    } finally {
      freeStr(a);
    }
  }
  function deliverClose(connId, code, reason) {
    const a = allocStr(reason ?? '');
    try {
      callState(ex.nb_deliver_close, connId, code, a.ptr, a.len);
    } finally {
      freeStr(a);
    }
  }
  function completeFetch(fetchId, status, body) {
    const a = allocStr(body ?? '');
    try {
      callState(ex.nb_complete_fetch, fetchId, BigInt(status), a.ptr, a.len);
    } finally {
      freeStr(a);
    }
  }
  function failFetch(fetchId, msg) {
    const a = allocStr(msg ?? '');
    try {
      callState(ex.nb_fail_fetch, fetchId, a.ptr, a.len);
    } finally {
      freeStr(a);
    }
  }

  const env = {
    host_open(connId, urlPtr, urlLen) {
      const id = String(connId);
      const url = readText(urlPtr, urlLen);
      let ws;
      try {
        ws = new WebSocketImpl(url);
      } catch (err) {
        deliver(() => deliverClose(connId, 1006, `open failed: ${err?.message ?? err}`));
        return 0;
      }
      sockets.set(id, ws);
      ws.onopen = () => deliver(() => callState(ex.nb_deliver_open, connId));
      ws.onmessage = (event) => {
        const data = event.data;
        if (typeof data === 'string') {
          deliver(() => deliverText(connId, data));
        } else if (data instanceof ArrayBuffer) {
          deliver(() => deliverText(connId, dec.decode(new Uint8Array(data))));
        } else if (typeof Blob !== 'undefined' && data instanceof Blob) {
          data.text().then((text) => deliver(() => deliverText(connId, text)));
        }
      };
      ws.onclose = (event) => {
        sockets.delete(id);
        deliver(() => deliverClose(connId, event.code ?? 1006, event.reason ?? ''));
      };
      ws.onerror = () => {
        deliver(() => deliverClose(connId, 1006, 'socket error'));
      };
      return 0;
    },
    host_send_text(connId, ptr, len) {
      const ws = sockets.get(String(connId));
      const text = readText(ptr, len);
      try {
        if (!ws || ws.readyState !== 1) throw new Error('socket not open');
        ws.send(text);
      } catch (err) {
        deliver(() => deliverClose(connId, 1006, `send failed: ${err?.message ?? err}`));
      }
      return 0;
    },
    host_ping(connId) {
      // No wire ping exists in browser WebSocket (contract deviation):
      // ack locally after the current export stack unwinds.
      queueMicrotask(() => deliver(() => callState(ex.nb_deliver_pong, connId)));
      return 0;
    },
    host_close(connId, code, reasonPtr, reasonLen) {
      const ws = sockets.get(String(connId));
      try {
        ws?.close(browserCloseCode(code), browserCloseReason(readText(reasonPtr, reasonLen)));
      } catch {
        // The close event (or deliver_close from the shell) converges.
      }
      return 0;
    },
    host_fetch(fetchId, urlPtr, urlLen, headersPtr, headersLen, bodyPtr, bodyLen) {
      const url = readText(urlPtr, urlLen);
      const headers = parseHeaders(readText(headersPtr, headersLen));
      const body = readText(bodyPtr, bodyLen);
      (async () => {
        try {
          const resp = await fetchImpl(url, {
            method: body ? 'POST' : 'GET',
            headers,
            body: body || undefined,
          });
          const text = await resp.text();
          deliver(() => completeFetch(fetchId, resp.status, text));
        } catch (err) {
          deliver(() => failFetch(fetchId, String(err?.message ?? err)));
        }
      })();
      return 0;
    },
    host_random(n, ptr) {
      const count = Number(n);
      const bytes = randomBytes(count);
      view(ptr, count).set(bytes.subarray(0, count));
      return BigInt(Math.min(bytes.length, count));
    },
    host_now_ms() {
      return BigInt(Math.trunc(nowMs()));
    },
  };

  const { instance: created } = await WebAssembly.instantiate(wasmSource, { env });
  instance = created;
  ex = instance.exports;
  if (ex.__wasm_call_ctors) ex.__wasm_call_ctors();

  const api = {
    get state() {
      return state;
    },
    init() {
      state = ex.nb_init();
      return state;
    },
    setAuthKey(secHex) {
      const a = allocStr(secHex);
      try {
        return Number(callResult(ex.nb_set_auth_key, a.ptr, a.len)) === 1;
      } finally {
        freeStr(a);
      }
    },
    connect(url) {
      const a = allocStr(url);
      try {
        return Number(callResult(ex.nb_connect, a.ptr, a.len)) === 1;
      } finally {
        freeStr(a);
      }
    },
    publish(urls, event) {
      const u = allocStr(Array.isArray(urls) ? urls.join('\n') : urls);
      const e = allocStr(typeof event === 'string' ? event : JSON.stringify(event));
      try {
        return Number(callResult(ex.nb_publish, u.ptr, u.len, e.ptr, e.len));
      } finally {
        freeStr(u);
        freeStr(e);
      }
    },
    subscribe(urls, filter, label, timeoutMs = 0) {
      const u = allocStr(Array.isArray(urls) ? urls.join('\n') : urls);
      const f = allocStr(typeof filter === 'string' ? filter : JSON.stringify(filter ?? {}));
      const l = allocStr(label ?? '');
      try {
        return Number(callResult(ex.nb_subscribe, u.ptr, u.len, f.ptr, f.len, l.ptr, l.len, BigInt(timeoutMs)));
      } finally {
        freeStr(u);
        freeStr(f);
        freeStr(l);
      }
    },
    unsubscribe(serial) {
      callState(ex.nb_unsubscribe, BigInt(serial));
    },
    fetch(urls, filter, timeoutMs = 0) {
      const u = allocStr(Array.isArray(urls) ? urls.join('\n') : urls);
      const f = allocStr(typeof filter === 'string' ? filter : JSON.stringify(filter ?? {}));
      try {
        return Number(callResult(ex.nb_fetch, u.ptr, u.len, f.ptr, f.len, BigInt(timeoutMs)));
      } finally {
        freeStr(u);
        freeStr(f);
      }
    },
    fetchText(url, headers) {
      const u = allocStr(url);
      const h = allocStr(headers ?? '');
      try {
        return Number(callResult(ex.nb_fetch_text, u.ptr, u.len, h.ptr, h.len));
      } finally {
        freeStr(u);
        freeStr(h);
      }
    },
    closeRelay(url) {
      const a = allocStr(url);
      try {
        callState(ex.nb_close_relay, a.ptr, a.len);
      } finally {
        freeStr(a);
      }
    },
    poll() {
      const buf = ex.blood_alloc(pollCap, 1);
      try {
        const len = Number(callResult(ex.nb_poll, buf, pollCap));
        const text = dec.decode(view(buf, len));
        const outs = [];
        for (const line of text.split('\n')) {
          if (line.length > 0) outs.push(JSON.parse(line));
        }
        return outs;
      } finally {
        ex.blood_free(buf, pollCap);
      }
    },
    pump() {
      deliver(() => callState(ex.nb_pump, BigInt(Math.trunc(nowMs()))));
    },
    startPump(intervalMs = 250) {
      if (pumpTimer === null && intervalMs > 0) {
        pumpTimer = setInterval(() => api.pump(), intervalMs);
        pumpTimer.unref?.();
      }
    },
    stopPump() {
      if (pumpTimer !== null) {
        clearInterval(pumpTimer);
        pumpTimer = null;
      }
    },
  };
  return api;
}
