/**
 * The in-browser Python practice kernel: a handle onto a worker.
 *
 * The course notebooks are written against PySCIPOpt, which is a binding to a
 * C++ solver and therefore cannot run in a browser. Rather than ship a second
 * full JupyterLab just to host a kernel, this drives Pyodide directly and
 * installs a PySCIPOpt-compatible shim (web/runtime/pyscipopt.py) backed by
 * SciPy's HiGHS. The notebooks run unmodified.
 *
 * The interpreter lives in kernel-worker.ts. It cannot live here: a cell that
 * never returns blocks the thread it runs on, and on the main thread that freezes
 * the tab -- no repaint, no button, no way out but force-quitting. A worker can
 * be terminated, so a runaway cell costs a runtime restart instead of the page.
 * Pyodide's own interrupt buffer would be lighter but needs COOP/COEP headers,
 * which GitHub Pages will not serve.
 *
 * This is the PRACTICE path only. Formal grades are produced by real PySCIPOpt
 * inside the isolated container, so nothing here can influence a score.
 */
import { RUNTIME_CACHE_NAME, RUNTIME_READY_MARKER, type CellResult, type KernelProgress } from './kernel-protocol';

export type { CellResult, KernelProgress };

const BASE = import.meta.env.BASE_URL || '/';

type ProgressFn = (progress: KernelProgress) => void;

/**
 * Generous on purpose. Course notebooks solve small MILPs that finish in
 * seconds; this only has to catch code that will never finish at all.
 */
const RUN_TIMEOUT_MS = 60_000;

const TIMEOUT_MESSAGE =
  '运行超过 60 秒，已停止并重置 Python 环境（之前定义的变量需要重新运行）。' +
  '如果这是死循环，检查循环条件；如果只是求解规模大，试着减小实例。';

export class Kernel {
  private worker: Worker | null = null;
  private booting: Promise<void> | null = null;
  private booted = false;
  private bootResolve: (() => void) | null = null;
  private bootReject: ((reason?: unknown) => void) | null = null;
  private seq = 0;
  private pending = new Map<number, (result: CellResult) => void>();
  private resetPending = new Map<number, () => void>();
  private progress: ProgressFn | undefined;

  constructor(onProgress?: ProgressFn) {
    this.progress = onProgress;
  }

  setProgress(onProgress?: ProgressFn) {
    if (onProgress !== undefined) this.progress = onProgress;
  }

  private spawn(): Worker {
    const worker = new Worker(new URL('./kernel-worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = (event: MessageEvent<Record<string, unknown>>) => {
      if (this.worker === worker) this.receive(event.data);
    };
    worker.onerror = (event: ErrorEvent) => {
      if (this.worker !== worker) return;
      this.abort('Python 运行时崩溃：' + (event.message || '未知错误'));
    };
    return worker;
  }

  /** Long-lived handler: progress, results, and a crash mid-run. */
  private receive(data: Record<string, unknown>) {
    if (data.type === 'ready') {
      this.booted = true;
      this.booting = null;
      this.bootResolve?.();
      this.bootResolve = null;
      this.bootReject = null;
      return;
    }
    if (data.type === 'progress') {
      this.progress?.(data.progress as KernelProgress);
      return;
    }
    if (data.type === 'result') {
      const deliver = this.pending.get(data.id as number);
      if (!deliver) return;
      this.pending.delete(data.id as number);
      deliver(data.result as CellResult);
      return;
    }
    if (data.type === 'reset-done') {
      const done = this.resetPending.get(data.id as number);
      if (!done) return;
      this.resetPending.delete(data.id as number);
      done();
      return;
    }
    if (data.type === 'boot-failed') {
      this.abort(String(data.message ?? '无法启动 Python 环境'));
    }
  }

  /**
   * Throw away the worker and everything in it.
   *
   * Called on timeout, on a crash, and by resetKernel. Every caller still
   * waiting gets a failure rather than a promise that never settles.
   */
  private abort(reason: string) {
    const waiting = [...this.pending.values()];
    this.pending.clear();
    const resets = [...this.resetPending.values()];
    this.resetPending.clear();
    this.bootReject?.(new Error(reason));
    this.bootReject = null;
    this.bootResolve = null;
    this.worker?.terminate();
    this.worker = null;
    this.booting = null;
    this.booted = false;
    for (const deliver of waiting) {
      deliver({ ok: false, stdout: '', error: reason, errorType: 'KernelError' });
    }
    for (const done of resets) done();
  }

  /** Boot once per worker. A terminated worker can start again here. */
  ready(): Promise<void> {
    if (this.booted && this.worker) return Promise.resolve();
    if (this.booting) return this.booting;

    const boot = new Promise<void>((resolve, reject) => {
      this.bootResolve = resolve;
      this.bootReject = reject;
    });
    this.booting = boot;
    try {
      this.worker ??= this.spawn();
      this.worker.postMessage({ type: 'boot' });
    } catch (cause) {
      this.abort(cause instanceof Error ? cause.message : String(cause));
    }
    return boot;
  }

  async run(code: string): Promise<CellResult> {
    await this.ready();
    const worker = this.worker;
    if (!worker) {
      return { ok: false, stdout: '', error: 'Python 环境不可用', errorType: 'KernelError' };
    }

    return new Promise<CellResult>((resolve) => {
      const id = ++this.seq;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.abort(TIMEOUT_MESSAGE);
        resolve({ ok: false, stdout: '', error: TIMEOUT_MESSAGE, errorType: 'TimeoutError' });
      }, RUN_TIMEOUT_MS);

      this.pending.set(id, (result) => {
        clearTimeout(timer);
        resolve(result);
      });
      worker.postMessage({ type: 'run', id, code });
    });
  }

  /**
   * Clear user Python variables cleanly while keeping the booted runtime loaded.
   * If a cell is stuck mid-run, terminating the worker ensures the next lesson
   * or action never waits behind a runaway loop.
   */
  async resetNamespace(): Promise<void> {
    if (!this.worker || !this.booted || this.pending.size > 0) {
      if (this.worker || this.booting || this.pending.size > 0) {
        this.abort('已重置 Python 环境');
      }
      return;
    }
    const worker = this.worker;
    return new Promise<void>((resolve) => {
      const id = ++this.seq;
      const timer = setTimeout(() => {
        this.resetPending.delete(id);
        this.abort('重置超时，已重启 Python 环境');
        resolve();
      }, 5000);
      this.resetPending.set(id, () => {
        clearTimeout(timer);
        resolve();
      });
      worker.postMessage({ type: 'reset', id });
    });
  }

  dispose() {
    this.abort('内核已关闭');
  }
}

let singleton: Kernel | null = null;
let bootingKernel: Kernel | null = null;
let bootPromise: Promise<Kernel> | null = null;

/**
 * Boot once per page; concurrent callers share the same promise.
 *
 * A failed boot clears the cache so a retry starts clean. Once booted the
 * handle outlives a terminated worker: it starts a fresh one on next use.
 */
export function loadKernel(onProgress?: ProgressFn): Promise<Kernel> {
  if (singleton) {
    singleton.setProgress(onProgress);
    return Promise.resolve(singleton);
  }
  if (bootPromise) {
    bootingKernel?.setProgress(onProgress);
    return bootPromise;
  }

  const kernel = new Kernel(onProgress);
  bootingKernel = kernel;
  bootPromise = kernel
    .ready()
    .then(() => {
      if (bootingKernel !== kernel) throw new Error('Python kernel was reset during startup');
      singleton = kernel;
      bootPromise = null;
      bootingKernel = null;
      return kernel;
    })
    .catch((cause) => {
      kernel.dispose();
      if (bootingKernel === kernel) {
        bootingKernel = null;
        bootPromise = null;
      }
      throw cause;
    });
  return bootPromise;
}

export function resetKernel(): void {
  singleton?.dispose();
  bootingKernel?.dispose();
  singleton = null;
  bootingKernel = null;
  bootPromise = null;
}

export function interruptKernel(): void {
  resetKernel();
}

export function prewarmKernel(options?: { requireWarmCache?: boolean; delayMs?: number }): () => void {
  if (typeof window === 'undefined' || typeof Worker === 'undefined' || singleton || bootPromise) return () => {};
  const { connection } = navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } };
  if (connection?.saveData || ['slow-2g', '2g', '3g'].includes(connection?.effectiveType ?? '')) return () => {};

  let cancelled = false;
  const prewarm = async () => {
    if (cancelled || singleton || bootPromise) return;
    if (options?.requireWarmCache) {
      try {
        if (!(await window.caches.has(RUNTIME_CACHE_NAME))) return;
        const cache = await window.caches.open(RUNTIME_CACHE_NAME);
        const marker = new URL(BASE + 'runtime/pyodide/' + RUNTIME_READY_MARKER, window.location.href);
        if (!(await cache.match(marker.href))) return;
      } catch {
        return;
      }
    }
    if (!cancelled && !singleton && !bootPromise) await loadKernel().catch(() => {});
  };

  const idle = typeof window.requestIdleCallback === 'function';
  const id = idle
    ? window.requestIdleCallback(() => void prewarm(), { timeout: 2500 })
    : window.setTimeout(() => void prewarm(), options?.delayMs ?? 1200);
  return () => {
    cancelled = true;
    if (idle) window.cancelIdleCallback?.(id);
    else window.clearTimeout(id);
  };
}

export function resetKernelNamespace(): Promise<void> {
  if (!singleton) return Promise.resolve();
  return singleton.resetNamespace();
}

/** Run one cell. Output is captured whole so it stays attached to that cell. */
export function runCell(kernel: Kernel, code: string): Promise<CellResult> {
  return kernel.run(code);
}
