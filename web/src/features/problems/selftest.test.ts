import { spawnSync } from 'node:child_process';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { runCell } from '@/features/notebook/kernel';
import { runLocalSelfTest } from './selftest';

vi.mock('@/features/notebook/kernel', () => ({
  loadKernel: vi.fn(),
  resetKernelNamespace: vi.fn(),
  runCell: vi.fn(),
}));

const submission = `
import io, sys
from itertools import permutations

calls = 0
sys.stdout = io.StringIO()

def solve(instance):
    global calls
    calls += 1
    assert calls == 1, 'submission module must be fresh for each case'
    print('student output')
    sys.stdout = io.StringIO()
    n, costs = instance['n'], instance['costs']
    def cost(columns):
        return sum(costs[i][j] for i, j in enumerate(columns))
    columns = min(permutations(range(n)), key=cost)
`;

describe('local P002 grading harness', () => {
  beforeEach(() => {
    vi.mocked(runCell).mockImplementation(async (_, harness) => {
      const python = process.platform === 'win32' ? 'python' : 'python3';
      const result = spawnSync(python, ['-'], {
        input: harness, encoding: 'utf8', timeout: 5000,
        env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
      });
      if (result.error) throw result.error;
      return {
        ok: result.status === 0, stdout: result.stdout, error: result.stderr || null, errorType: null,
      };
    });
  });

  it.each([
    "{'objective': cost(columns), 'solution': {f'{i},{j}': 1 for i, j in enumerate(columns)}}",
    "{'objective': cost(columns), 'solution': [[int(j == col) for j in range(n)] for col in columns]}",
  ])('gives full credit to valid JSON from a fresh module', async (output) => {
    const result = await runLocalSelfTest('P002', `${submission}    return ${output}`);
    expect(result.ok).toBe(true);
    expect(result.score).toBe(100);
    expect(result.cases?.map(({ name, score }) => [name, score])).toEqual([
      ['公开样例 (3×3)', 100], ['最小边界 (2×2)', 100],
      ['平局与等值边界 (4×4)', 100], ['中等压力算例 (6×6)', 100],
    ]);
    expect(result.stdout.split(/\r?\n/)).toEqual(Array(4).fill('student output'));
  });

  it.each([
    "{'objective': cost(columns), 'solution': {(i, j): 1 for i, j in enumerate(columns)}}",
    "{'objective': cost(columns), 'solution': {f'{i},{j}': 1 for i, j in enumerate(columns)}, 'extra': float('nan')}",
    "{'objective': cost(columns), 'solution': {f'{i},{j}': 1 for i, j in enumerate(columns)}, 'extra': float('inf')}",
  ])('scores zero when the output cannot cross the JSON wire', async (output) => {
    const result = await runLocalSelfTest('P002', `${submission}    return ${output}`);
    expect(result.ok).toBe(false);
    expect(result.score).toBe(0);
    expect(result.cases).toHaveLength(4);
    for (const testCase of result.cases ?? []) {
      expect(testCase.score).toBe(0);
      expect(testCase.detail).toContain('JSON 序列化');
    }
  });
});
