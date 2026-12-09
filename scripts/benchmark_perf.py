"""Measure local modeling, exact private oracles, and production asset size."""
from __future__ import annotations

import importlib.util
import math
from pathlib import Path
from statistics import median
import sys
from time import perf_counter

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from judge.private_instances import private_assignment, private_knapsack


def measure(operation, repeats=1):
    samples = []
    for _ in range(repeats):
        start = perf_counter()
        result = operation()
        samples.append((perf_counter() - start) * 1000)
    return median(samples), result


def benchmark_modeling():
    try:
        import numpy  # noqa: F401
        import scipy.optimize  # noqa: F401
    except ImportError as exc:
        print(f"Modeling benchmarks skipped: {exc}")
        return

    spec = importlib.util.spec_from_file_location("practice_shim", ROOT / "web/public/runtime/pyscipopt.py")
    shim = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(shim)

    model = shim.Model()
    variables = [model.addVar() for _ in range(5000)]
    for size in (1500, 5000):
        terms = variables[:size]
        elapsed, expr = measure(lambda: shim.quicksum(iter(terms)), repeats=7)
        assert len(expr.coeffs) == size and all(value == 1 for value in expr.coeffs.values())
        print(f"quicksum({size}): {elapsed:.3f} ms (median of 7)")

    def build_assignment(n):
        model = shim.Model()
        model.hideOutput()
        # Each row has a unique cheapest column, at cost i + 1.
        x = [[model.addVar(vtype="B", obj=i + 1 + 2 * abs(i - j)) for j in range(n)] for i in range(n)]
        for i in range(n):
            model.addCons(shim.quicksum(x[i]) == 1)
            model.addCons(shim.quicksum(x[j][i] for j in range(n)) == 1)
        return model

    build_assignment(2).optimize()
    for n in (25, 50, 100, 150):
        build_ms, model = measure(lambda: build_assignment(n))
        solve_ms, _ = measure(model.optimize, repeats=3)
        expected = n * (n + 1) // 2
        actual = model.getObjVal()
        assert str(model.getStatus()) == "optimal" and math.isclose(actual, expected, rel_tol=0, abs_tol=1e-9)
        print(f"assign n={n}: build {build_ms:.3f} ms, optimize {solve_ms:.3f} ms (median of 3), "
              f"total {build_ms + solve_ms:.3f} ms, objective {actual:g} = {expected}")


def main():
    benchmark_modeling()
    for oracle in (private_knapsack, private_assignment):
        elapsed, _ = measure(lambda: [oracle(seed) for seed in range(50)])
        print(f"{oracle.__name__} x50: {elapsed:.3f} ms")

    assets = ROOT / "web/dist/assets"
    if not assets.is_dir():
        print("web/dist/assets absent: build the web app to measure assets")
        return
    files = {path: path.stat().st_size for path in assets.rglob("*") if path.is_file()}
    maps = [size for path, size in files.items() if path.suffix == ".map"]
    print(f"web/dist/assets: {sum(files.values()) / 1024:.3f} KiB, {len(files)} files, "
          f"{len(maps)} .map files ({sum(maps) / 1024:.3f} KiB)")


if __name__ == "__main__":
    main()
