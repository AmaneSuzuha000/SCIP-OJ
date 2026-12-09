function isValidPayload(req: Request, buffer: ArrayBuffer): boolean {
  if (buffer.byteLength === 0) return false;
  const path = new URL(req.url).pathname;
  const bytes = new Uint8Array(buffer);
  if (path.endsWith('.wasm')) {
    return bytes.length >= 8 && bytes[0] === 0x00 && bytes[1] === 0x61 && bytes[2] === 0x73 && bytes[3] === 0x6d &&
      (typeof globalThis.WebAssembly?.validate !== 'function' || WebAssembly.validate(bytes));
  }
  if (path.endsWith('.zip') || path.endsWith('.whl')) {
    if (bytes.length < 22 || bytes[0] !== 0x50 || bytes[1] !== 0x4b ||
        !((bytes[2] === 0x03 && bytes[3] === 0x04) || (bytes[2] === 0x05 && bytes[3] === 0x06))) {
      return false;
    }
    // EOCD has a 22-byte fixed record followed by up to 65535 comment bytes.
    const view = new DataView(buffer);
    const start = Math.max(0, bytes.length - 65557);
    for (let eocdPos = bytes.length - 22; eocdPos >= start; eocdPos--) {
      if (bytes[eocdPos] === 0x50 && bytes[eocdPos + 1] === 0x4b &&
          bytes[eocdPos + 2] === 0x05 && bytes[eocdPos + 3] === 0x06) {
        const commentLength = view.getUint16(eocdPos + 20, true);
        if (eocdPos + 22 + commentLength !== bytes.length) continue;
        const diskEntries = view.getUint16(eocdPos + 8, true);
        const totalEntries = view.getUint16(eocdPos + 10, true);
        const cdSize = view.getUint32(eocdPos + 12, true);
        const cdOffset = view.getUint32(eocdPos + 16, true);
        if (cdOffset + cdSize > eocdPos) return false;
        if (cdSize === 0) return diskEntries === 0 && totalEntries === 0;
        return cdSize >= 46 && diskEntries > 0 && totalEntries > 0 &&
          bytes[cdOffset] === 0x50 && bytes[cdOffset + 1] === 0x4b &&
          bytes[cdOffset + 2] === 0x01 && bytes[cdOffset + 3] === 0x02;
      }
    }
    return false;
  }
  if (path.endsWith('.json')) {
    try {
      const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      if (path.endsWith('/pyodide-lock.json') || path === 'pyodide-lock.json') {
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
        const { packages } = parsed as Record<string, unknown>;
        return packages !== null && typeof packages === 'object' && !Array.isArray(packages);
      }
    } catch {
      return false;
    }
  }
  return true;
}

function matchesContentLength(headers: Headers, buffer: ArrayBuffer): boolean {
  const encoding = (headers.get('content-encoding') ?? '').trim().toLowerCase();
  const contentLength = headers.get('content-length');
  if ((!encoding || encoding === 'identity') && contentLength !== null) {
    return buffer.byteLength === Number(contentLength);
  }
  return true;
}

export async function cacheResponse(cache: Cache, req: Request, res: Response): Promise<boolean> {
  try {
    const buf = await res.clone().arrayBuffer();
    if (!matchesContentLength(res.headers, buf) || !isValidPayload(req, buf)) return false;

    const headers = new Headers(res.headers);
    headers.delete('content-encoding');
    headers.set('content-length', String(buf.byteLength));
    await cache.put(req, new Response(buf, { status: 200, headers }));
    return true;
  } catch {
    // The download is still returned to Pyodide if caching fails.
    return false;
  }
}

async function matchesIntegrity(req: Request, buffer: ArrayBuffer): Promise<boolean> {
  // Pyodide supplies a single SHA-256 digest from its lockfile for each package.
  const subtle = globalThis.crypto?.subtle;
  if (!subtle || !req.integrity.startsWith('sha256-')) return true;
  const digest = new Uint8Array(await subtle.digest('SHA-256', buffer));
  return req.integrity === 'sha256-' + btoa(String.fromCharCode(...digest));
}

export async function readCachedResponse(cache: Cache, req: Request): Promise<Response | undefined> {
  let hit: Response | undefined;
  try {
    hit = await cache.match(req);
    if (!hit) return undefined;
    if (hit.status === 200 && !/text\/html/i.test(hit.headers.get('content-type') ?? '')) {
      const buf = await hit.clone().arrayBuffer();
      if (matchesContentLength(hit.headers, buf) && isValidPayload(req, buf) && await matchesIntegrity(req, buf)) {
        return hit;
      }
    }
  } catch {
    // An unreadable hit needs eviction too.
  }
  if (hit) {
    try {
      await cache.delete(req);
    } catch {
      // Continue with the network if eviction fails.
    }
  }
  return undefined;
}

export async function loadInterpreter<T>(
  loadPyodide: (options: { indexURL: string }) => Promise<T>,
  indexURL: string,
): Promise<T> {
  // Pyodide 0.28 can log a WASM failure without rejecting its boot promise.
  const { instantiateStreaming, instantiate } = WebAssembly;
  let rejectLoad!: (reason: unknown) => void;
  const wasmFailure = new Promise<never>((_, reject) => { rejectLoad = reject; });
  WebAssembly.instantiateStreaming = (source, imports) => {
    const attempt = (async () => {
      try {
        const res = await source;
        const backup = res.clone();
        try {
          return await instantiateStreaming(res, imports);
        } catch (error) {
          if (!(error instanceof TypeError)) throw error;
          return await instantiate(await backup.arrayBuffer(), imports);
        }
      } catch (error) {
        rejectLoad(error);
        throw error;
      }
    })();
    void attempt.catch(() => {});
    return attempt;
  };
  WebAssembly.instantiate = new Proxy(instantiate, {
    apply(target, receiver, args) {
      const instantiation: Promise<unknown> = Reflect.apply(target, receiver, args);
      void instantiation.catch(rejectLoad);
      return instantiation;
    },
  });
  try {
    return await Promise.race([wasmFailure, Promise.resolve().then(() => loadPyodide({ indexURL }))]);
  } finally {
    WebAssembly.instantiateStreaming = instantiateStreaming;
    WebAssembly.instantiate = instantiate;
  }
}
