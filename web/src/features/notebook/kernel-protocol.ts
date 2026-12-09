/** Shared by the kernel worker and the page that drives it. */

export const RUNTIME_CACHE_NAME = 'scip-oj-pyodide-v0.28.0';
export const RUNTIME_READY_MARKER = '.scip-oj-ready';

export interface KernelProgress {
  stage: 'loading' | 'packages' | 'ready' | 'running';
  message: string;
}

export interface CellResult {
  ok: boolean;
  stdout: string;
  error: string | null;
  errorType: string | null;
  elapsedMs?: number;
}
