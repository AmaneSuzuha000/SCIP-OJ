import { RUNTIME_CACHE_NAME, RUNTIME_READY_MARKER } from './kernel-protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { interruptKernel, loadKernel, prewarmKernel, resetKernel, resetKernelNamespace, runCell } from '@/features/notebook/kernel';

/**
 * The kernel runs Python in a worker so that a cell which never returns can be
 * terminated. These tests stub the Worker boundary and pin the three outcomes
 * that matter: a normal result comes back, a hang is turned into a timeout
 * instead of a frozen page, and the kernel can be used again afterwards.
 */

class FakeWorker {
  static all: FakeWorker[] = [];
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: { message: string }) => void) | null = null;
  listeners = new Set<(event: { data: unknown }) => void>();
  posted: Array<Record<string, unknown>> = [];
  terminated = false;

  constructor() {
    FakeWorker.all.push(this);
  }

  postMessage(message: Record<string, unknown>) {
    this.posted.push(message);
    if (message.type === 'boot') queueMicrotask(() => this.emit({ type: 'ready' }));
  }

  addEventListener(_type: string, listener: (event: { data: unknown }) => void) {
    this.listeners.add(listener);
  }

  removeEventListener(_type: string, listener: (event: { data: unknown }) => void) {
    this.listeners.delete(listener);
  }

  terminate() {
    this.terminated = true;
  }

  emit(data: Record<string, unknown>) {
    this.onmessage?.({ data });
    for (const listener of [...this.listeners]) listener({ data });
  }

  lastRun() {
    return [...this.posted].reverse().find((message) => message.type === 'run');
  }
}

describe('kernel worker bridge', () => {
  beforeEach(() => {
    FakeWorker.all = [];
    vi.stubGlobal('Worker', FakeWorker);
    resetKernel();
  });

  afterEach(() => {
    resetKernel();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('returns the output a cell produced', async () => {
    const kernel = await loadKernel();
    const worker = FakeWorker.all[0]!;
    const running = runCell(kernel, 'print(1)');
    // ready() resolves asynchronously, so the run message lands a tick later.
    await vi.waitFor(() => expect(worker.lastRun()).toBeDefined());

    const message = worker.lastRun()!;
    expect(message?.code).toBe('print(1)');
    worker.emit({
      type: 'result',
      id: message?.id,
      result: { ok: true, stdout: '1\n', error: null, errorType: null },
    });

    await expect(running).resolves.toMatchObject({ ok: true, stdout: '1\n' });
  });

  it('turns a hung cell into a timeout instead of a frozen page', async () => {
    vi.useFakeTimers();
    const kernel = await loadKernel();
    const worker = FakeWorker.all[0]!;

    // Never answered: this is what 'while True: pass' looks like from here.
    const running = runCell(kernel, 'while True: pass');
    await vi.waitFor(() => expect(worker.lastRun()).toBeDefined());
    await vi.advanceTimersByTimeAsync(60_000);
    const result = await running;

    expect(result.ok).toBe(false);
    expect(result.errorType).toBe('TimeoutError');
    expect(worker.terminated).toBe(true);
  });

  it('starts a fresh worker after the previous one was terminated', async () => {
    vi.useFakeTimers();
    const kernel = await loadKernel();
    const first = FakeWorker.all[0]!;

    const hung = runCell(kernel, 'while True: pass');
    await vi.waitFor(() => expect(first.lastRun()).toBeDefined());
    await vi.advanceTimersByTimeAsync(60_000);
    await hung;
    expect(first.terminated).toBe(true);

    // The same handle must still work: the page keeps one reference forever.
    const second = runCell(kernel, '1 + 1');
    const fresh = FakeWorker.all.at(-1)!;
    expect(fresh).not.toBe(first);
    expect(fresh.posted[0]?.type).toBe('boot');

    await vi.advanceTimersByTimeAsync(0);
    fresh?.emit({
      type: 'result',
      id: fresh.lastRun()?.id,
      result: { ok: true, stdout: '2\n', error: null, errorType: null },
    });
    await expect(second).resolves.toMatchObject({ ok: true });
  });

  it('reports a boot failure instead of hanging forever', async () => {
    class FailingWorker extends FakeWorker {
      override postMessage(message: Record<string, unknown>) {
        this.posted.push(message);
        if (message.type === 'boot') {
          queueMicrotask(() => this.emit({ type: 'boot-failed', message: '无法加载建模兼容层' }));
        }
      }
    }
    vi.stubGlobal('Worker', FailingWorker);
    resetKernel();

    await expect(loadKernel()).rejects.toThrow('无法加载建模兼容层');
  });

  it.each([interruptKernel, resetKernel])('rejects an interrupted boot and permits immediate retry (%p)', async (stop) => {
    const interrupted = loadKernel();
    const rejected = expect(interrupted).rejects.toThrow();
    const first = FakeWorker.all[0]!;
    stop();
    expect(first.terminated).toBe(true);

    const retry = loadKernel();
    await rejected;
    await expect(retry).resolves.toBe(await loadKernel());
    expect(FakeWorker.all).toHaveLength(2);
    expect(FakeWorker.all[1]?.terminated).toBe(false);
  });

  it('skips prewarming when the required cache is absent', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('requestIdleCallback', undefined);
    const has = vi.fn().mockResolvedValue(false);
    vi.stubGlobal('caches', { has, open: vi.fn().mockResolvedValue({ match: vi.fn().mockResolvedValue({}) }) });
    const cancel = prewarmKernel({ requireWarmCache: true, delayMs: 5 });
    await vi.advanceTimersByTimeAsync(5);
    expect(has).toHaveBeenCalledWith(RUNTIME_CACHE_NAME);
    expect(FakeWorker.all).toHaveLength(0);
    cancel();
  });

  it.each([false, true])('prewarms an existing cache only with a ready marker (%s)', async (ready) => {
    vi.useFakeTimers();
    vi.stubGlobal('requestIdleCallback', undefined);
    const match = vi.fn().mockResolvedValue(ready ? new Response('ready') : undefined);
    const open = vi.fn().mockResolvedValue({ match });
    vi.stubGlobal('caches', { has: vi.fn().mockResolvedValue(true), open });
    const cancel = prewarmKernel({ requireWarmCache: true, delayMs: 5 });
    await vi.advanceTimersByTimeAsync(5);
    expect(open).toHaveBeenCalledWith(RUNTIME_CACHE_NAME);
    expect(match).toHaveBeenCalledWith(new URL(
      import.meta.env.BASE_URL + 'runtime/pyodide/' + RUNTIME_READY_MARKER, window.location.href,
    ).href);
    expect(FakeWorker.all).toHaveLength(ready ? 1 : 0);
    cancel();
  });

  it('keeps progress listeners when a pending prewarm overlaps a manual boot', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('requestIdleCallback', undefined);
    let resolveCache!: (warm: boolean) => void;
    const has = vi.fn(() => new Promise<boolean>((resolve) => { resolveCache = resolve; }));
    vi.stubGlobal('caches', { has, open: vi.fn().mockResolvedValue({ match: vi.fn().mockResolvedValue({}) }) });
    const cancel = prewarmKernel({ requireWarmCache: true, delayMs: 5 });
    await vi.advanceTimersByTimeAsync(5);
    expect(has).toHaveBeenCalledOnce();

    const listener = vi.fn();
    await loadKernel(listener);
    resolveCache(true);
    await vi.advanceTimersByTimeAsync(0);
    await loadKernel();
    const progress = { stage: 'running', message: 'Running' };
    FakeWorker.all[0]?.emit({ type: 'progress', progress });
    expect(listener).toHaveBeenCalledWith(progress);
    expect(FakeWorker.all).toHaveLength(1);
    cancel();
  });

  it('clears user namespace via reset message when idle and terminates worker if stuck', async () => {
    const first = vi.fn();
    const second = vi.fn();
    const kernel = await loadKernel(first);
    const worker = FakeWorker.all[0]!;

    // Calling loadKernel again rebinds the active progress listener.
    await loadKernel(second);
    worker.emit({ type: 'progress', progress: { stage: 'running', message: '执行中' } });
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledWith({ stage: 'running', message: '执行中' });

    const resetIdle = resetKernelNamespace();
    const resetMsg = worker.posted.find((m) => m.type === 'reset');
    expect(resetMsg).toBeDefined();
    worker.emit({ type: 'reset-done', id: resetMsg?.id });
    await resetIdle;
    expect(worker.terminated).toBe(false);

    // If a cell is stuck mid-run, resetKernelNamespace terminates the hung worker cleanly.
    const stuck = runCell(kernel, 'while True: pass');
    await vi.waitFor(() => expect(worker.lastRun()).toBeDefined());
    await resetKernelNamespace();
    expect(worker.terminated).toBe(true);
    await expect(stuck).resolves.toMatchObject({ ok: false, errorType: 'KernelError' });
  });
});
