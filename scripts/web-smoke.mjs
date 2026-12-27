// Node smoke for the web shell: drives web/host.js + the unknown-unknown
// wasm build (nostr.transport.nb_init root) against a scripted fake
// relay WebSocket. Mirrors the ../nostr/relay_js_test.go scenarios
// (browser close clamp/truncate tables) plus the transport flows:
// connect/open, REQ-before-open, EVENT/EOSE outs, AUTH answer, publish
// OK, pool fetch, HTTP fetch, fake-EOSE pump, close.
//
// Usage: node scripts/web-smoke.mjs <web.wasm>
import { readFileSync } from 'node:fs';
import { createHost, browserCloseCode, browserCloseReason } from '../web/host.js';

let failures = 0;
function check(cond, msg) {
  console.log(`${cond ? 'PASS' : 'FAIL'}: ${msg}`);
  if (!cond) failures += 1;
}
const tick = () => new Promise((r) => setTimeout(r, 0));
async function ticks(n = 3) {
  for (let i = 0; i < n; i++) await tick();
}

// A Go-signed event (interop vector 1, secret key 1) the fake relay
// serves; the Blood core verifies its signature on ingest.
const EVENT_OBJ = {
  kind: 1,
  id: 'e470e7175dfef79f038a20553172961cfc7774f6c85f475715bad311cd272f5a',
  pubkey: '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798',
  created_at: 1700000000,
  tags: [['t', 'x']],
  content: 'hello interop',
  sig: '25ba1901e04a691d1d6ec7a64254be1503616fda9008d5f288ffc106a8c1577196a9de8b272893d88b0d687e195c5a90fca0e0693991e50fb0321048d57b6f8b',
};

class FakeWebSocket {
  static instances = [];
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.sent = [];
    this.closedWith = null;
    FakeWebSocket.instances.push(this);
    queueMicrotask(() => {
      this.readyState = 1;
      this.onopen?.({ type: 'open' });
    });
  }
  send(data) {
    this.sent.push(data);
    this.relay(data);
  }
  relay(frameText) {
    let frame;
    try {
      frame = JSON.parse(frameText);
    } catch {
      return;
    }
    const [label, a] = frame;
    if (label === 'REQ') {
      if (a.endsWith(':slow')) return; // held for the fake-EOSE pump test
      queueMicrotask(() => {
        this.serverSend(JSON.stringify(['EVENT', a, EVENT_OBJ]));
        this.serverSend(JSON.stringify(['EOSE', a]));
      });
    } else if (label === 'EVENT' || label === 'AUTH') {
      queueMicrotask(() => this.serverSend(JSON.stringify(['OK', a.id, true, ''])));
    }
  }
  serverSend(text) {
    queueMicrotask(() => this.onmessage?.({ data: text }));
  }
  close(code, reason) {
    this.closedWith = [code, reason];
    if (this.readyState === 3) return;
    this.readyState = 3;
    queueMicrotask(() => this.onclose?.({ code: code ?? 1000, reason: reason ?? '', wasClean: true }));
  }
}

// --- browserCloseCode/browserCloseReason tables (relay_js_test.go) ---
for (const [input, want] of [
  [0, 1000],
  [1000, 1000],
  [1001, 1000],
  [1006, 1000],
  [1011, 1000],
  [2999, 1000],
  [3000, 3000],
  [3999, 3999],
  [4999, 4999],
  [5000, 1000],
]) {
  check(browserCloseCode(input) === want, `browserCloseCode(${input}) === ${want}`);
}
check(browserCloseReason('') === '', 'browserCloseReason("") === ""');
check(browserCloseReason('a'.repeat(123)).length === 123, 'browserCloseReason keeps 123 bytes');
check(encLen(browserCloseReason('a'.repeat(200))) === 123, 'browserCloseReason truncates to 123 bytes');
function encLen(s) {
  return new TextEncoder().encode(s).length;
}
const mb = browserCloseReason('あ'.repeat(50));
check(encLen(mb) <= 123 && !mb.includes('\uFFFD'), 'browserCloseReason multibyte stays valid UTF-8 within 123 bytes');

// --- host + fake relay flows ---
const wasmPath = process.argv[2] ?? 'nostr-web.wasm';
const bytes = readFileSync(wasmPath);
let vnow = 1_700_000_000_000;
const host = await createHost(bytes, {
  WebSocket: FakeWebSocket,
  nowMs: () => vnow,
  randomBytes: (n) => Uint8Array.from({ length: n }, (_, i) => (i * 7 + 1) & 0xff),
  fetch: async (url, opts) => {
    check(String(url).includes('example.com'), `fetch url passes through (${url})`);
    check(opts.headers.accept === 'application/json', 'fetch headers parse');
    return { status: 200, text: async () => '{"ok":true}' };
  },
});
host.init();
check(host.setAuthKey('0000000000000000000000000000000000000000000000000000000000000001') === true, 'setAuthKey accepts secret key 1');

const acc = [];
async function drain() {
  await ticks();
  acc.push(...host.poll());
}
const findOut = (pred) => acc.find(pred);

// Subscribe before the socket opens: REQ must flush on open.
check(host.connect('wss://relay.test') === true, 'connect initiates');
const ws1 = FakeWebSocket.instances[0];
check(ws1 && ws1.url === 'wss://relay.test', 'host_open created socket for relay.test');
const serial1 = host.subscribe(['wss://relay.test'], {}, 'sub', 0);
check(serial1 === 1, `subscribe returns serial 1 (got ${serial1})`);
check(!ws1.sent.some((s) => s.includes('"REQ"')), 'REQ not sent before open');
await drain();
check(ws1.sent.some((s) => s.startsWith('["REQ","1:sub",')), 'REQ flushed on open');
const evOut = findOut((o) => o.t === 'event');
check(evOut?.serial === 1 && evOut?.event?.id === EVENT_OBJ.id, 'EVENT out with verified event');
const eoseOut = findOut((o) => o.t === 'eose');
check(eoseOut?.serial === 1 && eoseOut?.all_eosed === true, 'EOSE out, all_eosed');

// AUTH challenge answered with a signed kind-22242 event.
check(host.connect('wss://auth.test') === true, 'connect auth relay');
const ws2 = FakeWebSocket.instances[1];
await drain();
ws2.serverSend('["AUTH","chal-1"]');
await drain();
const authFrame = ws2.sent.map((s) => {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}).find((f) => f?.[0] === 'AUTH');
check(authFrame?.[1]?.kind === 22242, 'AUTH frame sent with kind 22242');
const tagVal = (k) => authFrame?.[1]?.tags?.find((t) => t[0] === k)?.[1];
check(tagVal('challenge') === 'chal-1', 'AUTH frame carries challenge tag');
check(tagVal('relay') === 'wss://auth.test', 'AUTH frame carries relay tag');
check(findOut((o) => o.t === 'auth_challenge')?.challenge === 'chal-1', 'auth_challenge out queued');

// Publish -> relay OK -> ok out.
const published = host.publish(['wss://relay.test'], JSON.stringify(EVENT_OBJ));
check(published === 1, `publish accepted by 1 relay (got ${published})`);
await drain();
check(ws1.sent.some((s) => s.startsWith('["EVENT",')), 'EVENT frame sent');
check(findOut((o) => o.t === 'ok' && o.ok === true && o.event_id === EVENT_OBJ.id) !== undefined, 'ok out for published event');

// Fake EOSE via pump past the 7s deadline (relay holds :slow REQ).
const serial2 = host.subscribe(['wss://relay.test'], {}, 'slow', 7000);
check(serial2 === 2, `slow subscribe returns serial 2 (got ${serial2})`);
await drain();
check(!findOut((o) => o.t === 'eose' && o.serial === 2), 'no EOSE before deadline');
vnow += 8000;
host.pump();
await ticks();
acc.push(...host.poll());
check(findOut((o) => o.t === 'eose' && o.serial === 2)?.all_eosed === true, 'fake EOSE out after pump past deadline');

// Pool fetch collects event, no streamed event out.
const fid = host.fetch(['wss://relay.test'], {}, 7000);
check(fid === 1, `fetch returns id 1 (got ${fid})`);
await drain();
const fd = findOut((o) => o.t === 'fetch_done' && o.fetch_id === fid);
check(fd?.status === 1 && fd?.events?.length === 1 && fd.events[0].id === EVENT_OBJ.id, 'pool fetch FetchDone with collected event');

// HTTP fetch through the host.
const fid2 = host.fetchText('https://example.com/.well-known/nostr.json', 'accept: application/json');
check(fid2 === 2, `fetchText returns id 2 (got ${fid2})`);
await drain();
const fd2 = findOut((o) => o.t === 'fetch_done' && o.fetch_id === fid2);
check(fd2?.status === 200 && fd2?.body === '{"ok":true}', 'http fetch FetchDone with body');

// Close relay: clamped close recorded, Closed out queued.
host.closeRelay('wss://relay.test');
await drain();
check(ws1.closedWith?.[0] === 1000, `relay closed with code 1000 (got ${ws1.closedWith})`);
check(findOut((o) => o.t === 'closed' && o.relay === 'wss://relay.test') !== undefined, 'closed out queued');

host.stopPump();
console.log(failures === 0 ? 'web smoke PASS' : `web smoke FAILED (${failures} failures)`);
process.exit(failures === 0 ? 0 : 1);
