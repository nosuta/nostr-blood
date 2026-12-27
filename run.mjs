import { readFileSync } from 'node:fs';
import { WASI } from 'node:wasi';

const file = process.argv[2] ?? 'spike_wasi.wasm';
const bytes = readFileSync(file);
const mod = await WebAssembly.compile(bytes);
console.log('imports:', WebAssembly.Module.imports(mod).map(i => `${i.module}.${i.name}:${i.kind}`).join(', ') || '(none)');
console.log('exports:', WebAssembly.Module.exports(mod).map(e => `${e.name}:${e.kind}`).join(', ') || '(none)');

const wasi = new WASI({ version: 'preview1', args: [], env: {} });
const stub = () => 0;
const env = new Proxy({}, {
  get: (_t, prop) => {
    if (prop === Symbol.toPrimitive) return undefined;
    return stub;
  },
});
const imports = { wasi_snapshot_preview1: wasi.wasiImport, env };
const instance = await WebAssembly.instantiate(mod, imports);
const ex = instance.exports;
try {
  if (ex._initialize) { ex._initialize(); console.log('_initialize ok'); }
} catch (e) { console.log('_initialize threw:', e.message); }
if (ex.spike_check) {
  const r = ex.spike_check();
  console.log('spike_check() =', r, r === 5 ? 'PASS (5/5 checks)' : 'UNEXPECTED');
  if (r !== 5) process.exit(1);
} else {
  console.log('no spike_check export');
  process.exit(1);
}
