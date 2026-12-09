/**
 * The Python kernel, running off the main thread.
 *
 * Pyodide has to live in a worker, not in the page, because of how a runaway
 * cell behaves: `while True: pass` blocks the thread it runs on, and on the main
 * thread that means the tab stops responding -- no repaint, no button, no way
 * out but force-quitting. A worker can be terminated, so a cell that never
 * returns costs one runtime restart instead of the whole page.
 *
 * Pyodide's own interrupt buffer would be lighter, but it needs a shared
 * buffer and therefore COOP/COEP headers, which GitHub Pages will not serve.
 *
 * This is the PRACTICE path only. Grades come from real PySCIPOpt in an
 * isolated container, so nothing here can influence a score.
 */
import { RUNTIME_CACHE_NAME, RUNTIME_READY_MARKER, type CellResult, type KernelProgress } from './kernel-protocol';
import { cacheResponse, loadInterpreter, readCachedResponse } from './runtime-cache';

interface PyodideLike {
  runPythonAsync(code: string): Promise<unknown>;
  loadPackage(names: string | string[], options: { checkIntegrity: boolean }): Promise<void>;
  FS: { writeFile(path: string, data: Uint8Array): void };
  setStdout(options: { batched: (text: string) => void }): void;
  setStderr(options: { batched: (text: string) => void }): void;
}

type Incoming =
  | { type: 'boot' }
  | { type: 'run'; id: number; code: string }
  | { type: 'reset'; id: number };

const BASE = import.meta.env.BASE_URL || '/';

function indexUrl(): string {
  return new URL(BASE + 'runtime/pyodide/', self.location.href).href;
}

let bootPromise: Promise<PyodideLike> | null = null;
type CacheAttempt = {
  cachePromise: Promise<Cache | null> | null;
  bypassCache: boolean;
  complete: boolean;
};

let cacheAttempt: CacheAttempt = { cachePromise: null, bypassCache: false, complete: true };

async function purgeOldCaches(): Promise<void> {
  try {
    const names = await self.caches.keys();
    await Promise.all(names.filter((name) => name.startsWith('scip-oj-pyodide-') && name !== RUNTIME_CACHE_NAME)
      .map((name) => self.caches.delete(name)));
  } catch {
    // The Cache API is optional, including on insecure origins and in private mode.
  }
}

async function openRuntimeCache(): Promise<Cache | null> {
  try {
    const cache = await self.caches.open(RUNTIME_CACHE_NAME);
    void purgeOldCaches();
    return cache;
  } catch {
    return null;
  }
}

const networkFetch = self.fetch.bind(self);
const runtimeUrl = new URL(indexUrl());
self.fetch = async (input, init) => {
  const req = new Request(input, init);
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== runtimeUrl.origin || !url.pathname.startsWith(runtimeUrl.pathname)) {
    return networkFetch(req);
  }
  const attempt = cacheAttempt;
  const cache = await (attempt.cachePromise ??= openRuntimeCache());
  if (cache && !attempt.bypassCache) {
    const hit = await readCachedResponse(cache, req);
    if (hit) return hit;
  }
  const res = await networkFetch(req, attempt.bypassCache ? { cache: 'reload' } : undefined);
  const stored = cache && res.status === 200 && res.type === 'basic' &&
    !/text\/html/i.test(res.headers.get('content-type') ?? '') && await cacheResponse(cache, req, res);
  if (!stored) attempt.complete = false;
  return res;
};

function progress(p: KernelProgress) {
  self.postMessage({ type: 'progress', progress: p });
}

/**
 * Load numpy and scipy, then prove scipy actually imports.
 *
 * loadPackage resolves once the wheels are installed, but a dropped or
 * truncated download has been observed to leave scipy absent anyway -- the
 * first cell then dies with "scipy is not available" although boot reported
 * success. Verifying the import turns that silent half-loaded state into a
 * retry, which is what a student on a flaky connection needs.
 */
async function loadPackages(py: PyodideLike): Promise<void> {
  await py.loadPackage(['numpy', 'scipy'], { checkIntegrity: true });
  await py.runPythonAsync('import scipy.optimize');
}

async function startWithRetry(): Promise<PyodideLike> {
  let py: PyodideLike;
  try {
    py = await startRuntime();
  } catch {
    try {
      await self.caches.delete(RUNTIME_CACHE_NAME);
    } catch {
      // Retry directly over the network even if eviction fails.
    }
    cacheAttempt = { cachePromise: null, bypassCache: true, complete: true };
    py = await startRuntime();
    cacheAttempt.bypassCache = false;
  }
  try {
    const cache = await cacheAttempt.cachePromise;
    const marker = new Request(indexUrl() + RUNTIME_READY_MARKER);
    if (cacheAttempt.complete) {
      await cache?.put(marker, new Response('ready', {
        status: 200, headers: { 'content-type': 'text/plain' },
      }));
    } else {
      await cache?.delete(marker);
    }
  } catch {
    // Cache availability does not affect an already running interpreter.
  }
  return py;
}

function boot(): Promise<PyodideLike> {
  return bootPromise ??= startWithRetry().catch((cause) => {
    bootPromise = null;
    cacheAttempt = { cachePromise: null, bypassCache: false, complete: true };
    throw cause;
  });
}

async function startRuntime(): Promise<PyodideLike> {
  progress({ stage: 'loading', message: '正在加载 Python 运行时，首次使用需要下载约 29 MB…' });

  const shimSource = fetchShim();
  // The runtime or package load can fail before boot awaits the shim.
  void shimSource.catch(() => {});

  const mod = await import(/* @vite-ignore */ indexUrl() + 'pyodide.mjs');
  const py = await loadInterpreter<PyodideLike>(mod.loadPyodide, indexUrl());

  progress({ stage: 'packages', message: '正在加载 numpy 与 scipy…' });
  await loadPackages(py);

  const source = await shimSource;
  const purelib = String(
    await py.runPythonAsync('import sysconfig; sysconfig.get_path("purelib")'),
  ).replace(/\/+$/, '');
  py.FS.writeFile(purelib + '/pyscipopt.py', new TextEncoder().encode(source));

  await py.runPythonAsync('import importlib; importlib.invalidate_caches(); import pyscipopt');
  await py.runPythonAsync(`
def _scip_check_stdlib():
    import sys
    from zipfile import ZipFile
    name = f"python{sys.version_info.major}{sys.version_info.minor}.zip"
    path = next(path for path in sys.path if path.endswith('/' + name))
    with ZipFile(path) as stdlib:
        damaged = stdlib.testzip()
        if damaged is not None:
            raise ImportError(f"Damaged Python standard library entry: {damaged}")
_scip_check_stdlib()
del _scip_check_stdlib
`);
  progress({ stage: 'ready', message: '建模环境已就绪' });
  return py;
}

async function fetchShim(): Promise<string> {
  // Pages serves 404.html for anything missing, so a wrong URL here still
  // returns 200 with HTML in the body. Check the content, not just the status.
  const shim = await fetch(new URL(BASE + 'runtime/pyscipopt.py', self.location.href), { cache: 'no-cache' });
  if (!shim.ok) throw new Error('无法加载建模兼容层（pyscipopt.py）：HTTP ' + shim.status);
  const source = await shim.text();
  if (!source.startsWith('"""')) {
    throw new Error(
      '建模兼容层内容不对（收到 ' + source.slice(0, 40).replace(/\s+/g, ' ') + '…），' +
        '多半是部署里缺少 runtime/pyscipopt.py',
    );
  }
  return source;
}

async function resetNamespace(): Promise<void> {
  const py = await boot();
  await py.runPythonAsync(`
def _scip_reset():
    import sys
    ns = sys.modules['__main__'].__dict__
    keep = {'__name__', '__doc__', '__package__', '__loader__', '__spec__', '__builtins__', '_scip_reset'}
    for key in list(ns.keys()):
        if key not in keep:
            del ns[key]
_scip_reset()
del _scip_reset
`);
  progress({ stage: 'ready', message: '建模环境已重置' });
}

async function run(code: string): Promise<CellResult> {
  const py = await boot();
  progress({ stage: 'running', message: '正在运行…' });
  let stdout = '';
  let stderr = '';
  py.setStdout({ batched: (text) => { stdout += text + '\n'; } });
  py.setStderr({ batched: (text) => { stderr += text + '\n'; } });
  const t0 = performance.now();
  try {
    await py.runPythonAsync(code);
    const elapsedMs = Math.round(performance.now() - t0);
    return { ok: true, stdout: stdout + stderr, error: null, errorType: null, elapsedMs };
  } catch (cause) {
    const elapsedMs = Math.round(performance.now() - t0);
    const message = cause instanceof Error ? cause.message : String(cause);
    const typeMatch = /^([A-Za-z_][A-Za-z0-9_.]*Error|[A-Za-z_][A-Za-z0-9_.]*Exception)/.exec(message);
    return {
      ok: false,
      stdout: stdout + stderr,
      error: message,
      errorType: typeMatch?.[1] ?? null,
      elapsedMs,
    };
  }
}

let pendingWork = Promise.resolve();

self.onmessage = async (event: MessageEvent<Incoming>) => {
  const data = event.data;
  if (data.type === 'boot') {
    try {
      await boot();
      self.postMessage({ type: 'ready' });
    } catch (cause) {
      self.postMessage({ type: 'boot-failed', message: cause instanceof Error ? cause.message : String(cause) });
    }
    return;
  }
  // Run and reset share the Python namespace and output handlers.
  pendingWork = pendingWork.then(async () => {
    try {
      if (data.type === 'run') {
        const result = await run(data.code);
        self.postMessage({ type: 'result', id: data.id, result });
      } else {
        await resetNamespace();
        self.postMessage({ type: 'reset-done', id: data.id });
      }
    } catch (cause) {
      self.postMessage({
        type: 'boot-failed',
        id: data.id,
        message: cause instanceof Error ? cause.message : String(cause),
      });
    }
  });
};
