// Real-browser smoke for the web shell: serves web/browser_smoke.html
// plus the built wasm artifacts over a local HTTP server, runs a tiny
// scripted WebSocket relay on the same port, and drives headless Chrome
// (--dump-dom) through the page's real-WebSocket scenario. Asserts both
// the page's WEB_BROWSER_PASS marker and the relay-side observations
// (REQ, AUTH answer, publish EVENT).
//
// Prerequisites: spike_wasi.wasm / spike_unknown.wasm / nostr-web.wasm
// built (scripts/check-all.sh does this). Chrome is found at
// $CHROME or the standard macOS app path.
//
// Usage: node scripts/web-browser.mjs
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';

const EVENT_OBJ = {
  kind: 1,
  id: 'e470e7175dfef79f038a20553172961cfc7774f6c85f475715bad311cd272f5a',
  pubkey: '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798',
  created_at: 1700000000,
  tags: [['t', 'x']],
  content: 'hello interop',
  sig: '25ba1901e04a691d1d6ec7a64254be1503616fda9008d5f288ffc106a8c1577196a9de8b272893d88b0d687e195c5a90fca0e0693991e50fb0321048d57b6f8b',
};

let failures = 0;
function check(cond, msg) {
  console.log(`${cond ? 'PASS' : 'FAIL'}: ${msg}`);
  if (!cond) failures += 1;
}

// --- minimal WebSocket relay (server side, unfragmented client frames
// plus continuation reassembly; no extensions) ---
const relayFrames = [];
function wsAccept(key) {
  return createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
}
function encodeFrame(opcode, payload) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}
function sendFrame(socket, opcode, text) {
  socket.write(encodeFrame(opcode, Buffer.from(text, 'utf8')));
}
function relayAct(socket, text) {
  relayFrames.push(text);
  let frame;
  try {
    frame = JSON.parse(text);
  } catch {
    return;
  }
  const [label, a] = frame;
  if (label === 'REQ') {
    sendFrame(socket, 1, JSON.stringify(['EVENT', a, EVENT_OBJ]));
    sendFrame(socket, 1, JSON.stringify(['EOSE', a]));
  } else if (label === 'EVENT' || label === 'AUTH') {
    sendFrame(socket, 1, JSON.stringify(['OK', a.id, true, '']));
  }
}
function attachRelaySocket(socket) {
  let buf = Buffer.alloc(0);
  let fragments = [];
  sendFrame(socket, 1, JSON.stringify(['AUTH', 'chal-browser-1']));
  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      if (buf.length < 2) return;
      const fin = (buf[0] & 0x80) !== 0;
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7f;
      let headerLen = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        headerLen = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        headerLen = 10;
      }
      const maskLen = masked ? 4 : 0;
      if (buf.length < headerLen + maskLen + len) return;
      const mask = masked ? buf.subarray(headerLen, headerLen + 4) : null;
      let payload = Buffer.from(buf.subarray(headerLen + maskLen, headerLen + maskLen + len));
      if (mask) {
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
      }
      buf = buf.subarray(headerLen + maskLen + len);
      if (opcode === 9) {
        sendFrame(socket, 10, payload.toString('binary'));
      } else if (opcode === 8) {
        socket.write(encodeFrame(8, payload));
        socket.end();
        return;
      } else if (opcode === 1 || opcode === 0) {
        fragments.push(payload);
        if (fin) {
          const text = Buffer.concat(fragments).toString('utf8');
          fragments = [];
          relayAct(socket, text);
        }
      }
    }
  });
  socket.on('error', () => {});
}

// --- HTTP server: static artifacts + /nostr.json ---
const FILES = {
  '/web/host.js': ['web/host.js', 'text/javascript'],
  '/web/browser_smoke.html': ['web/browser_smoke.html', 'text/html'],
  '/nostr-web.wasm': ['nostr-web.wasm', 'application/wasm'],
  '/spike_unknown.wasm': ['spike_unknown.wasm', 'application/wasm'],
  '/spike_wasi.wasm': ['spike_wasi.wasm', 'application/wasm'],
};
const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/nostr.json') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
    return;
  }
  const entry = FILES[url.pathname];
  if (!entry) {
    res.writeHead(404);
    res.end('not found');
    return;
  }
  try {
    const body = readFileSync(entry[0]);
    res.writeHead(200, { 'content-type': entry[1] });
    res.end(body);
  } catch {
    res.writeHead(500);
    res.end(`missing artifact ${entry[0]} — run scripts/check-all.sh first`);
  }
});
server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  if (!key) {
    socket.destroy();
    return;
  }
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${wsAccept(key)}\r\n\r\n`,
  );
  attachRelaySocket(socket);
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const pageUrl = `http://127.0.0.1:${port}/web/browser_smoke.html?relay=ws://127.0.0.1:${port}/relay`;
console.log(`serving on ${pageUrl}`);

const chrome =
  process.env.CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
// Drive Chrome over CDP with real time (a --virtual-time-budget dump
// races ahead of real socket I/O). Poll the page result node until the
// WEB_BROWSER_* marker appears or a 30s real deadline passes.
const probe = createServer();
await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
const cdpPort = probe.address().port;
await new Promise((resolve) => probe.close(resolve));
const child = spawn(chrome, [
  '--headless=new',
  '--disable-gpu',
  '--no-sandbox',
  '--disable-dev-shm-usage',
  `--user-data-dir=/private/var/folders/1_/zbft94115878k3br4tk_6wf80000gn/T/opencode/chrome-profile-nostr-web`,
  `--remote-debugging-port=${cdpPort}`,
  'about:blank',
]);
child.stderr.on('data', () => {});
let dom = '';
try {
  const deadline = Date.now() + 30000;
  let target = null;
  while (Date.now() < deadline && !target) {
    try {
      const res = await fetch(`http://127.0.0.1:${cdpPort}/json/new?${encodeURIComponent(pageUrl)}`, {
        method: 'PUT',
      });
      target = await res.json();
    } catch {
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  if (!target?.webSocketDebuggerUrl) throw new Error('CDP target never appeared');
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  let nextId = 1;
  const pending = new Map();
  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  };
  const evaluate = (expression) =>
    new Promise((resolve) => {
      const id = nextId++;
      pending.set(id, (msg) => resolve(msg.result?.result?.value ?? ''));
      ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, returnByValue: true } }));
    });
  for (;;) {
    dom = await evaluate(`document.getElementById('result')?.textContent ?? ''`);
    if (dom.includes('WEB_BROWSER_PASS') || dom.includes('WEB_BROWSER_FAIL')) break;
    if (Date.now() > deadline) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  ws.close();
} catch (err) {
  console.log(`CDP driver error: ${err?.message ?? err}`);
} finally {
  child.kill('SIGKILL');
}
server.close();

console.log('--- page DOM result ---');
const pageLines = dom
  .split('\n')
  .map((l) => l.replace(/<[^>]*>/g, ''))
  .filter((l) => /PASS|FAIL|WEB_BROWSER|RUNNING/.test(l));
for (const l of pageLines) console.log(l.trim());
check(dom.includes('WEB_BROWSER_PASS') && !dom.includes('WEB_BROWSER_FAIL'), 'page reports WEB_BROWSER_PASS');

const frames = relayFrames.map((t) => {
  try {
    return JSON.parse(t);
  } catch {
    return null;
  }
});
check(frames.some((f) => f?.[0] === 'REQ' && String(f[1]).endsWith(':sub')), 'relay received REQ for sub');
const authFrame = frames.find((f) => f?.[0] === 'AUTH');
check(authFrame?.[1]?.kind === 22242, 'relay received AUTH answer (kind 22242)');
check(
  authFrame?.[1]?.tags?.some((t) => t[0] === 'challenge' && t[1] === 'chal-browser-1'),
  'relay AUTH answer carries challenge tag',
);
check(frames.some((f) => f?.[0] === 'EVENT'), 'relay received published EVENT');

console.log(failures === 0 ? 'web browser smoke PASS' : `web browser smoke FAILED (${failures} failures)`);
process.exit(failures === 0 ? 0 : 1);
