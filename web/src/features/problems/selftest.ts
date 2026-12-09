import {
  loadKernel,
  resetKernelNamespace,
  runCell,
  type KernelProgress,
} from '@/features/notebook/kernel';

type Breakdown = { F: number; C: number; I: number; O: number };
type SelfTestCase = {
  name: string;
  ok: boolean;
  score: number;
  breakdown: Breakdown;
  elapsedMs: number;
  detail: string;
};

export interface SelfTestResult {
  ok: boolean;
  summary: string;
  stdout: string;
  error: string | null;
  score?: number;
  breakdown?: Breakdown;
  elapsedMs?: number;
  cases?: SelfTestCase[];
}

type HarnessReport = Omit<SelfTestResult, 'stdout' | 'error' | 'elapsedMs'>;
const MARKER = '__SCIP_OJ_SELFTEST__=';

const casesByProblem: Record<string, Array<[name: string, instance: object]>> = {
  P001: [
    ['公开样例 (n=5)', { n: 5, weights: [2, 3, 4, 5, 9], values: [3, 4, 5, 8, 10], capacity: 10 }],
    ['边界紧约束 (n=6)', { n: 6, weights: [6, 5, 5, 4, 3, 2], values: [11, 10, 10, 7, 5, 4], capacity: 10 }],
    ['中等压力算例 (n=18)', {
      n: 18,
      weights: [13, 8, 17, 5, 21, 4, 12, 7, 23, 3, 16, 9, 11, 19, 2, 14, 6, 10],
      values: [24, 16, 29, 11, 35, 7, 20, 14, 38, 6, 30, 19, 21, 31, 0, 28, 9, 18],
      capacity: 64,
    }],
  ],
  P002: [
    ['公开样例 (3×3)', { n: 3, costs: [[4, 2, 8], [2, 3, 7], [5, 8, 3]] }],
    ['最小边界 (2×2)', { n: 2, costs: [[5, 1], [2, 4]] }],
    ['平局与等值边界 (4×4)', { n: 4, costs: [[0, 0, 5, 5], [0, 0, 5, 5], [4, 4, 1, 1], [4, 4, 1, 1]] }],
    ['中等压力算例 (6×6)', { n: 6, costs: [
      [9, 4, 8, 6, 7, 3], [6, 7, 3, 2, 8, 9], [5, 8, 7, 4, 6, 5],
      [7, 3, 8, 9, 5, 6], [6, 5, 9, 6, 3, 8], [8, 6, 5, 7, 4, 8],
    ] }],
  ],
};

function buildHarness(problemId: string | undefined, code: string): string {
  const cases = Object.hasOwn(casesByProblem, problemId ?? '') ? casesByProblem[problemId!] : [];
  return String.raw`
import json, math, sys
from collections.abc import Mapping
from copy import deepcopy
from time import perf_counter

def _knapsack_optimum(instance):
    # Exact 0-1 knapsack DP in pseudo-polynomial O(n * capacity) time.
    capacity = instance['capacity']
    dp = [0] * (capacity + 1)
    for weight, value in zip(instance['weights'], instance['values']):
        for remaining in range(capacity, weight - 1, -1):
            dp[remaining] = max(dp[remaining], dp[remaining - weight] + value)
    return dp[capacity]

def _assignment_optimum(instance):
    n = instance['n']
    costs = instance['costs']
    # Hungarian algorithm: O(n^3) with exact integer reduced costs.
    row_potential = [0] * (n + 1)
    col_potential = [0] * (n + 1)
    matched_row = [0] * (n + 1)  # Column 0 starts each augmenting path.
    predecessor = [0] * (n + 1)
    for row in range(1, n + 1):
        matched_row[0] = row
        col = 0
        slack = [None] * (n + 1)
        visited = [False] * (n + 1)
        while True:
            visited[col] = True
            active_row = matched_row[col]
            delta = None
            next_col = 0
            for candidate in range(1, n + 1):
                if visited[candidate]:
                    continue
                reduced = costs[active_row - 1][candidate - 1] - row_potential[active_row] - col_potential[candidate]
                if slack[candidate] is None or reduced < slack[candidate]:
                    slack[candidate] = reduced
                    predecessor[candidate] = col
                if delta is None or slack[candidate] < delta:
                    delta = slack[candidate]
                    next_col = candidate
            for candidate in range(n + 1):
                if visited[candidate]:
                    row_potential[matched_row[candidate]] += delta
                    col_potential[candidate] -= delta
                else:
                    slack[candidate] -= delta
            col = next_col
            if matched_row[col] == 0:
                break
        while col:
            previous_col = predecessor[col]
            matched_row[col] = matched_row[previous_col]
            col = previous_col
    return sum(costs[matched_row[col] - 1][col - 1] for col in range(1, n + 1))

def _finite(value):
    number = float(value)
    if not math.isfinite(number):
        raise ValueError('解包含 NaN 或 Infinity')
    return number

def _vector(solution, n):
    if isinstance(solution, (str, bytes, bytearray)):
        raise ValueError('solution 不能是字符串或字节序列')
    if isinstance(solution, Mapping):
        return [_finite(solution[i] if i in solution else solution.get(str(i), 0.0)) for i in range(n)]
    seq = list(solution)
    if len(seq) != n:
        raise ValueError(f'solution 长度 {len(seq)} != {n}')
    return [_finite(v) for v in seq]

def _matrix(solution, n):
    if isinstance(solution, (str, bytes, bytearray)):
        raise ValueError('solution 不能是字符串或字节序列')
    if isinstance(solution, Mapping):
        def entry(i, j):
            for key in ((i, j), f'{i},{j}', f'{i}-{j}', i*n+j, str(i*n+j)):
                if key in solution:
                    return _finite(solution[key])
            row = solution.get(i, solution.get(str(i)))
            if isinstance(row, Mapping):
                return _finite(row[j] if j in row else row.get(str(j), 0.0))
            return 0.0
        return [[entry(i, j) for j in range(n)] for i in range(n)]
    seq = list(solution)
    if len(seq) == n and all(isinstance(row, (list, tuple)) and len(row) == n for row in seq):
        return [[_finite(v) for v in row] for row in seq]
    if len(seq) == n*n:
        return [[_finite(v) for v in seq[i*n:(i+1)*n]] for i in range(n)]
    raise ValueError(f'solution 形状应为 {n}×{n} 矩阵或长度为 {n*n} 的列表')

def _grade(result, instance, breakdown):
    # Mirror the default F/C/I/O policy in judge/common.py.
    if not isinstance(result, Mapping):
        return '返回值必须是 dict'
    for key in ('objective', 'solution'):
        if key not in result:
            return f'缺少 {key}'
    try:
        obj = _finite(result['objective'])
    except (TypeError, ValueError, OverflowError):
        return 'objective 必须是有限数值'
    breakdown['F'] = 10

    eps = 1e-5
    n = instance['n']
    assignment = 'costs' in instance
    if assignment:
        matrix = _matrix(result['solution'], n)
        values = [v for row in matrix for v in row]
        if any(v < -eps or v > 1 + eps for v in values):
            return '解超出 [0,1]'
        if any(abs(sum(row) - 1.0) > eps for row in matrix):
            return '解的行和不为 1'
        if any(abs(sum(col) - 1.0) > eps for col in zip(*matrix)):
            return '解的列和不为 1'
    else:
        values = _vector(result['solution'], n)
        load = sum(w * v for w, v in zip(instance['weights'], values))
        if load - instance['capacity'] > eps:
            return f'超出背包容量（载重 {load:g}）'
        if any(v < -eps or v > 1 + eps for v in values):
            return '解超出 [0,1]'
    breakdown['C'] = 35
    if any(abs(v - round(v)) > eps for v in values):
        return '解必须为 0-1 整数'
    breakdown['I'] = 10

    if assignment:
        recomputed = sum(instance['costs'][i][j] * matrix[i][j] for i in range(n) for j in range(n))
    else:
        recomputed = sum(v * b for v, b in zip(instance['values'], values))
    if abs(obj - recomputed) > eps:
        return f'objective={obj:g} 与解的目标值 {recomputed:g} 不一致'

    optimum = _assignment_optimum(instance) if assignment else _knapsack_optimum(instance)
    gap = (obj - optimum if assignment else optimum - obj) / max(1.0, abs(optimum))
    # Scale the same tiered raw objective points (0–35) as the formal judge.
    raw = 35 if gap <= 1e-4 else 26 if gap <= .01 else 17 if gap <= .05 else 8 if gap <= .10 else 0
    breakdown['O'] = round(raw * 45 / 35)
    return f'目标 {obj:g}，最优 {optimum:g}，相对差距 {max(0.0, gap):.2%}'

def _load_solve(code):
    stdout = sys.stdout
    try:
        _ns = {'__name__': 'submission'}
        exec(code, _ns)
        solve = _ns.get('solve')
        if not callable(solve):
            raise ValueError('未找到可调用函数 solve(instance)')
        return solve
    finally:
        sys.stdout = stdout

def _selftest(code, cases):
    compiled = compile(code, '<submission>', 'exec')
    if not cases:
        _load_solve(compiled)
        return {'ok': True, 'summary': '语法检查通过，已定义 solve(instance) 函数'}
    reports = []
    for name, _instance in cases:
        breakdown = dict.fromkeys(('F', 'C', 'I', 'O'), 0)
        start = perf_counter()
        stdout = sys.stdout
        try:
            _solve = _load_solve(compiled)
            _raw = _solve(deepcopy(_instance))
            try:
                _serialized = json.dumps(_raw, allow_nan=False, ensure_ascii=False)
                _result = json.loads(_serialized)
            except (TypeError, ValueError) as _ser_exc:
                raise ValueError(f'返回值无法通过 JSON 序列化，请检查元组键及 NaN 或 Infinity：{_ser_exc}') from _ser_exc
            detail = _grade(_result, _instance, breakdown)
        except (Exception, SystemExit) as exc:
            # The formal runner awards zero when solve raises or output cannot be decoded.
            breakdown = dict.fromkeys(breakdown, 0)
            detail = f'{type(exc).__name__}: {exc}'[:400]
        finally:
            sys.stdout = stdout
        score = sum(breakdown.values())
        reports.append({'name': name, 'ok': score >= 90, 'score': score, 'breakdown': breakdown,
                        'elapsedMs': round((perf_counter() - start) * 1000), 'detail': detail})
    passed = sum(report['ok'] for report in reports)
    score = round(sum(report['score'] for report in reports) / len(reports))
    return {'ok': score >= 90, 'summary': f'{passed}/{len(reports)} 组算例通过，平均 {score} 分', 'score': score,
            'breakdown': {key: round(sum(r['breakdown'][key] for r in reports) / len(reports)) for key in breakdown},
            'cases': reports}

_report = _selftest(${JSON.stringify(code)}, ${JSON.stringify(cases)})
print('\n' + ${JSON.stringify(MARKER)} + json.dumps(_report, ensure_ascii=False))
`;
}

export async function runLocalSelfTest(
  problemId: string | undefined,
  code: string,
  onProgress?: (progress: KernelProgress) => void,
): Promise<SelfTestResult> {
  await resetKernelNamespace();
  const kernel = await loadKernel(onProgress);
  const res = await runCell(kernel, buildHarness(problemId, code));
  const lines = res.stdout.split('\n');
  let report: HarnessReport | null = null;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]!;
    if (!line.startsWith(MARKER)) continue;
    try {
      report = JSON.parse(line.slice(MARKER.length)) as HarnessReport;
      lines.splice(index, 1);
      break;
    } catch {
      // Preserve student output even if it happens to contain the marker.
    }
  }
  const stdout = lines.join('\n').trimEnd();
  if (!res.ok || !report) {
    return {
      ok: false,
      summary: '本地自测未通过',
      stdout,
      error: res.error ?? '未收到本地自测结果',
      elapsedMs: res.elapsedMs,
    };
  }
  return { ...report, stdout, error: null, elapsedMs: res.elapsedMs };
}
