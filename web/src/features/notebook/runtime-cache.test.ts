// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { cacheResponse, loadInterpreter, readCachedResponse } from './runtime-cache';

function cacheWith(hit?: Response) {
  const calls = {
    match: vi.fn<Cache['match']>().mockResolvedValue(hit),
    put: vi.fn<Cache['put']>().mockResolvedValue(undefined),
    delete: vi.fn<Cache['delete']>().mockResolvedValue(true),
  };
  return { ...calls, cache: calls as unknown as Cache };
}

const request = (name: string) => new Request(`https://example.test/runtime/pyodide/${name}`);

const wasm = new Uint8Array(1152);
// A WASM header followed by a padded custom section.
wasm.set([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 0, 0xf5, 0x08, 0]);
const compressedAssets = [
  ['pyodide.asm.wasm', wasm],
  ['pyodide.asm.js', ' '.repeat(1151) + ';'],
  ['pyodide-lock.json', JSON.stringify({ packages: {} }).padEnd(1152)],
] as const;

const outOfBoundsZip = new Uint8Array(22);
outOfBoundsZip.set([0x50, 0x4b, 0x05, 0x06]);
const eocd = new DataView(outOfBoundsZip.buffer);
eocd.setUint32(12, 46, true);
eocd.setUint32(16, 4096, true);

const oneByteDirZip = new Uint8Array(26);
oneByteDirZip.set([0x50, 0x4b, 0x03, 0x04], 0);
oneByteDirZip.set([0x50, 0x4b, 0x05, 0x06], 4);
const oneByteView = new DataView(oneByteDirZip.buffer);
oneByteView.setUint16(4 + 8, 1, true);
oneByteView.setUint16(4 + 10, 1, true);
oneByteView.setUint32(4 + 12, 1, true);
oneByteView.setUint32(4 + 16, 0, true);

const zeroByteNonEmptyZip = new Uint8Array(22);
zeroByteNonEmptyZip.set([0x50, 0x4b, 0x05, 0x06], 0);
const zeroByteView = new DataView(zeroByteNonEmptyZip.buffer);
zeroByteView.setUint16(8, 1, true);
zeroByteView.setUint16(10, 1, true);
zeroByteView.setUint32(12, 0, true);
zeroByteView.setUint32(16, 0, true);

const damagedAssets = [
  ['truncated JS', 'pyodide.asm.js', 'x'.repeat(20), { 'content-length': '100' }],
  ['truncated identity JS', 'pyodide.asm.js', 'x'.repeat(20), { 'content-length': '100', 'content-encoding': 'Identity' }],
  ['empty JS', 'pyodide.asm.js', '', {}],
  ['bad WASM magic', 'pyodide.asm.wasm', 'x'.repeat(20), {}],
  ['magic-only WASM', 'pyodide.asm.wasm', wasm.slice(0, 4), {}],
  ['WASM with a truncated section', 'pyodide.asm.wasm', wasm.slice(0, 16), {}],
  ['bad ZIP magic', 'python_stdlib.zip', 'x'.repeat(22), {}],
  ['ZIP without an EOCD record', 'python_stdlib.zip', 'PK\x03\x04'.padEnd(22, '\0'), {}],
  ['ZIP with an out-of-bounds central directory', 'python_stdlib.zip', outOfBoundsZip, {}],
  ['ZIP with a one-byte central directory', 'python_stdlib.zip', oneByteDirZip, {}],
  ['ZIP with zero-byte directory and nonzero entries', 'python_stdlib.zip', zeroByteNonEmptyZip, {}],
  ['short wheel', 'numpy.whl', 'PK\x03\x04', {}],
  ['null lockfile', 'pyodide-lock.json', 'null', {}],
  ['lockfile with an array of packages', 'pyodide-lock.json', '{"packages":[]}', {}],
  ['malformed JSON', 'pyodide-lock.json', '{', {}],
  ['malformed UTF-8 JSON', 'pyodide-lock.json', new Uint8Array([0x22, 0xff, 0x22]), {}],
] as const;

describe('runtime cache', () => {
  it.each(compressedAssets)('stores the decoded response for %s with decoded headers', async (name, body) => {
    const req = request(name);
    const res = new Response(body, { headers: {
      'content-encoding': 'gzip', 'content-length': '39', 'content-type': 'application/octet-stream',
    } });
    const { cache, match, put, delete: evict } = cacheWith();
    expect(await cacheResponse(cache, req, res)).toBe(true);
    expect(put).toHaveBeenCalledOnce();
    const [key, decoded] = put.mock.calls[0]!;
    expect(key).toBe(req);
    expect(decoded.headers.has('content-encoding')).toBe(false);
    expect(decoded.headers.get('content-length')).toBe('1152');
    expect(decoded.headers.get('content-type')).toBe('application/octet-stream');
    expect(res.headers.get('content-encoding')).toBe('gzip');
    expect(res.headers.get('content-length')).toBe('39');
    match.mockResolvedValue(decoded);
    expect(await readCachedResponse(cache, req)).toBe(decoded);
    expect((await decoded.arrayBuffer()).byteLength).toBe(1152);
    expect(evict).not.toHaveBeenCalled();
  });

  it.each(damagedAssets)('rejects %s without writing to the cache', async (_label, name, body, headers) => {
    const { cache, put } = cacheWith();
    expect(await cacheResponse(cache, request(name), new Response(body, { headers }))).toBe(false);
    expect(put).not.toHaveBeenCalled();
  });

  it('checks Pyodide package hashes on cache hits and evicts a changed wheel', async () => {
    const wheel = new Uint8Array(22);
    wheel.set([0x50, 0x4b, 0x05, 0x06]);
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', wheel));
    const req = new Request(request('numpy.whl'), { integrity: 'sha256-' + btoa(String.fromCharCode(...digest)) });
    const valid = new Response(wheel);
    const { cache, match, delete: evict } = cacheWith(valid);
    expect(await readCachedResponse(cache, req)).toBe(valid);
    expect(evict).not.toHaveBeenCalled();

    wheel[8] = 1;
    match.mockResolvedValue(new Response(wheel));
    expect(await readCachedResponse(cache, req)).toBeUndefined();
    expect(evict).toHaveBeenCalledWith(req);
  });

  it.each(damagedAssets)('evicts cached %s and returns a miss', async (_label, name, body, headers) => {
    const req = request(name);
    const { cache, delete: evict } = cacheWith(new Response(body, { headers }));
    expect(await readCachedResponse(cache, req)).toBeUndefined();
    expect(evict).toHaveBeenCalledOnce();
    expect(evict).toHaveBeenCalledWith(req);
  });
});

describe('interpreter WASM loading', () => {
  const indexURL = new URL('.', request('pyodide.asm.wasm').url).href;

  it('boots via ArrayBuffer fallback for application/octet-stream WASM', async () => {
    const { instantiate, instantiateStreaming } = WebAssembly;
    const response = new Response(wasm, { headers: { 'Content-Type': 'application/octet-stream' } });
    const interpreter = await loadInterpreter((options) => {
      expect(options.indexURL).toBe(indexURL);
      return WebAssembly.instantiateStreaming(Promise.resolve(response));
    }, indexURL);

    expect(interpreter.instance).toBeInstanceOf(WebAssembly.Instance);
    expect(WebAssembly.instantiate).toBe(instantiate);
    expect(WebAssembly.instantiateStreaming).toBe(instantiateStreaming);
  });

  it('rejects corrupt application/octet-stream WASM without a loader fallback', async () => {
    const { instantiate, instantiateStreaming } = WebAssembly;
    const response = new Response(wasm.slice(0, 16), { headers: { 'Content-Type': 'application/octet-stream' } });
    const boot = loadInterpreter(() => WebAssembly.instantiateStreaming(response), indexURL);

    await expect(boot).rejects.toBeInstanceOf(WebAssembly.CompileError);
    expect(WebAssembly.instantiate).toBe(instantiate);
    expect(WebAssembly.instantiateStreaming).toBe(instantiateStreaming);
  });

  it.each(['application/octet-stream', 'application/wasm'])('rejects corrupt WASM served as %s even if Pyodide stays pending', async (contentType) => {
    const { instantiate, instantiateStreaming } = WebAssembly;
    const response = new Response(wasm.slice(0, 16), { headers: { 'Content-Type': contentType } });
    const boot = loadInterpreter(() => {
      void WebAssembly.instantiateStreaming(response);
      return new Promise<never>(() => {});
    }, indexURL);

    await expect(boot).rejects.toBeInstanceOf(WebAssembly.CompileError);
    expect(WebAssembly.instantiate).toBe(instantiate);
    expect(WebAssembly.instantiateStreaming).toBe(instantiateStreaming);
  });
});
