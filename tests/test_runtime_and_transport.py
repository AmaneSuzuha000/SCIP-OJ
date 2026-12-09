"""Unit tests for the browser pyscipopt shim, grading transport diagnostics, and sandbox pipe runner."""
from __future__ import annotations

import hashlib
import hmac
import importlib.util
import io
import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
import urllib.error
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

_HAS_SCIPY = (
    importlib.util.find_spec("numpy") is not None
    and importlib.util.find_spec("scipy") is not None
)


def _load_shim():
    spec = importlib.util.spec_from_file_location(
        "scip_oj_pyscipopt_shim",
        ROOT / "web" / "public" / "runtime" / "pyscipopt.py",
    )
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


@unittest.skipUnless(_HAS_SCIPY, "numpy/scipy required to execute HiGHS shim tests")
class PySCIPOptShimTests(unittest.TestCase):
    def test_solution_apis_objective_constant_and_var_obj_fallback(self):
        shim = _load_shim()
        # 1) Variable obj= fallback without setObjective(), plus setParam & getBestSol/getSolVal
        m1 = shim.Model("var-obj")
        m1.setParam("display/verblevel", 0)
        m1.setParam("limits/time", 5)
        self.assertFalse(m1._verbose)
        self.assertEqual(m1._params["limits/time"], 5)

        x = m1.addVar("x", vtype="B", obj=10.0)
        y = m1.addVar("y", vtype="B", obj=6.0)
        m1.addCons(x + y <= 1)
        m1.setMaximize()
        m1.optimize()

        self.assertEqual(m1.getStatus(), "optimal")
        self.assertEqual(m1.getNSols(), 1)
        self.assertEqual(len(m1.getSols()), 1)
        best = m1.getBestSol()
        self.assertIsNotNone(best)
        self.assertAlmostEqual(m1.getObjVal(), 10.0)
        self.assertAlmostEqual(m1.getSolVal(best, x), 1.0)
        self.assertAlmostEqual(m1.getSolVal(best, y), 0.0)
        self.assertAlmostEqual(m1.getSolVal(best, 2 * x + 3), 5.0)
        self.assertAlmostEqual(m1.getSolVal(best, 7), 7.0)

        # 2) Explicit setObjective with non-zero constant term must be preserved in getObjVal()
        m2 = shim.Model("obj-const")
        m2.hideOutput()
        a = m2.addVar("a", vtype="I", lb=1, ub=4)
        b = m2.addVar("b", vtype="I", lb=None, ub=4)
        m2.addCons((a + b) / 2 >= 1.5)
        m2.setObjective(5 * a + 2 * b + 12.5, "minimize")
        m2.optimize()
        self.assertEqual(m2.getStatus(), "optimal")
        self.assertAlmostEqual(m2.getObjVal(), 5 * 1 + 2 * 2 + 12.5)
        self.assertAlmostEqual(m2.getVal(7), 7.0)
        self.assertAlmostEqual(m2.getVal(a + b), 3.0)
        with self.assertRaises(ZeroDivisionError):
            _ = a / 0

        # 3) Infeasible model must expose zero solutions cleanly
        m3 = shim.Model("infeasible")
        z = m3.addVar("z", vtype="B")
        m3.addCons(z >= 1)
        m3.addCons(z <= 0)
        m3.optimize()
        self.assertEqual(m3.getStatus(), "infeasible")
        self.assertEqual(m3.getNSols(), 0)
        self.assertIsNone(m3.getBestSol())
        self.assertEqual(m3.getSols(), [])
        with self.assertRaises(shim.ConstraintError):
            m3.getSolVal(None, z)

    def test_quicksum_accumulates_without_merging_and_prunes_exact_zeros(self):
        import numpy as np

        shim = _load_shim()
        model = shim.Model()
        variables = [model.addVar() for _ in range(1500)]
        x = variables[0]
        terms = [*variables, -x, 0 * x, 1e-20 * x, np.int64(2), np.float64(1.5)]
        with mock.patch.object(shim._Expr, "_merge", side_effect=AssertionError("copied an expression")):
            total = shim.quicksum(iter(terms))
            cancelled = shim.quicksum([x, -x, 0 * x])
        self.assertEqual(cancelled.coeffs, {})
        self.assertEqual(total.coeffs[x.index], 1e-20)
        self.assertEqual(len(total.coeffs), len(variables))
        self.assertEqual(total.const, 3.5)
        self.assertEqual(sum(variables[:2]).coeffs, {0: 1.0, 1: 1.0})
        self.assertEqual((1 - x).coeffs, {0: -1.0})
        self.assertEqual((1 - x).const, 1.0)

    def test_sparse_model_options_and_free_transform(self):
        from scipy.sparse import issparse

        shim = _load_shim()
        model = shim.Model()
        x = model.addVar(vtype="b")
        y = model.addVar(vtype="i", lb=None)
        z = model.addVar(vtype="c", lb=None, ub=0.5)
        self.assertEqual((x.vtype, y.vtype, z.vtype, y.lb, z.lb), ("B", "I", "C", 0.0, 0.0))
        model.addCons(shim.quicksum([]) <= 1)
        model.addCons(x + y <= 2)
        model.setObjective(2 * x + y + z, "maximize")
        model.setParam("limits/time", 5)
        model.setParam("limits/gap", 0.0)
        with mock.patch.object(shim, "milp", wraps=shim.milp) as solve:
            model.optimize()
        args = solve.call_args.kwargs
        self.assertEqual(args["options"], {"time_limit": 5.0, "mip_rel_gap": 0.0})
        matrix = args["constraints"][0].A
        self.assertTrue(issparse(matrix))
        self.assertEqual(matrix.shape, (1, 3))
        self.assertEqual(matrix.nnz, 2)
        self.assertEqual(model.getNConss(), 2)
        self.assertEqual(model.getStatus(), shim.OPTIMAL)
        self.assertAlmostEqual(model.getObjVal(), 3.5)
        self.assertEqual(model.getGap(), 0.0)
        self.assertGreater(model.getSolvingTime(), 0.0)

        model.freeTransform()
        self.assertEqual(model.getStatus(), "unknown")
        self.assertEqual(model.getSolvingTime(), 0.0)
        self.assertEqual(model.getGap(), float("inf"))
        self.assertEqual(model.getNSols(), 0)
        self.assertIsNone(model.getBestSol())
        with self.assertRaises(shim.ConstraintError):
            model.getObjVal()
        model.addCons(x <= 0)
        model.optimize()
        self.assertEqual(model.getNConss(), 3)
        self.assertAlmostEqual(model.getObjVal(), 2.5)

    def test_constant_constraints_before_solver(self):
        shim = _load_shim()
        model = shim.Model()
        x = model.addVar(ub=1)
        model.addCons(shim.quicksum([]) <= 1)
        model.addCons(x - x == 1e-10)
        model.setObjective(x, "maximize")
        with mock.patch.object(shim, "milp", wraps=shim.milp) as solve:
            model.optimize()
        self.assertEqual(solve.call_args.kwargs["constraints"], [])
        self.assertEqual(model.getStatus(), shim.OPTIMAL)
        self.assertEqual(model.getGap(), 0.0)

        for make_constraint in (lambda v: v - v <= -1, lambda v: 0 * v >= 1):
            with self.subTest(constraint=make_constraint):
                model = shim.Model()
                x = model.addVar(ub=1)
                model.optimize()
                model.addCons(make_constraint(x))
                with mock.patch.object(shim, "milp") as solve:
                    model.optimize()
                solve.assert_not_called()
                self.assertEqual(model.getStatus(), shim.INFEASIBLE)
                self.assertEqual(model.getNSols(), 0)
                self.assertIsNone(model.getBestSol())
                self.assertEqual(model.getGap(), float("inf"))
                with self.assertRaises(shim.ConstraintError):
                    model.getObjVal()

        model = shim.Model()
        model.addVar()
        model.addCons(shim.quicksum([]) == float("nan"))
        with mock.patch.object(shim, "milp") as solve, self.assertRaises(shim.ConstraintError):
            model.optimize()
        solve.assert_not_called()

    def test_invalid_limits_and_zero_time_limit(self):
        shim = _load_shim()
        model = shim.Model()
        model.addVar(vtype="B")
        for name in ("limits/time", "limits/gap"):
            for value in (-1, float("nan"), float("inf"), True, "1", None):
                with self.subTest(name=name, value=value), self.assertRaises(ValueError):
                    model.setParam(name, value)

        model.optimize()
        self.assertEqual(model.getNSols(), 1)
        model.setParam("limits/time", 0)
        with mock.patch.object(shim, "milp") as solve:
            model.optimize()
        solve.assert_not_called()
        self.assertEqual(model.getStatus(), shim.TIMELIMIT)
        self.assertEqual(model.getNSols(), 0)
        self.assertIsNone(model.getBestSol())
        self.assertEqual(model.getGap(), float("inf"))
        with self.assertRaises(shim.ConstraintError):
            model.getObjVal()

    def test_limit_statuses_and_incumbent_validation(self):
        shim = _load_shim()
        model = shim.Model()
        model.addVar(vtype="B")
        model.setParam("limits/time", 1e19)
        model.setParam("limits/gap", 1e20)
        inf = float("inf")
        nan = float("nan")
        cases = (
            (1, "Time limit reached", shim.TIMELIMIT, [1], 1, 0.25, True, 0.25),
            (1, "Time limit reached while processing node data", "timelimit", [1], 1, 0.25, True, 0.25),
            (1, "Timelimit reached after a node limit was set", "timelimit", [1], 1, 0.25, True, 0.25),
            (1, "Iteration or time limit reached", "timelimit", [1], 1, 0.25, True, 0.25),
            (1, "", "unknown", [1], 1, 0.25, False, inf),
            (1, "Stopped while processing node data", "unknown", [1], 1, 0.25, False, inf),
            (1, "Iteration limit reached", "nodelimit", [1], 1, 0.25, True, 0.25),
            (4, "Node limit reached", shim.NODELIMIT, [1], 1, 0.25, True, 0.25),
            (4, "Iteration limit reached", shim.NODELIMIT, [1], 1, -1, True, inf),
            (4, "Solver error while processing node data", "unknown", [1], 1, 0.25, False, inf),
            (2, "Infeasible", shim.INFEASIBLE, [1], 1, None, False, inf),
            (3, "Unbounded", shim.UNBOUNDED, [1], 1, None, False, inf),
            (1, "Time limit reached", shim.TIMELIMIT, None, 1, None, False, inf),
            (1, "Time limit reached", shim.TIMELIMIT, [nan], 1, None, False, inf),
            (0, "Optimal", "unknown", [1], inf, None, False, inf),
            (0, "Optimal", shim.OPTIMAL, [1], 1, nan, True, inf),
        )
        for code, message, status, x, fun, gap, has_solution, expected_gap in cases:
            with self.subTest(message=message, x=x, fun=fun, gap=gap):
                result = SimpleNamespace(status=code, message=message, x=x, fun=fun, mip_gap=gap)
                with mock.patch.object(shim, "milp", return_value=result) as solve:
                    model.optimize()
                self.assertEqual(solve.call_args.kwargs["options"], {})
                self.assertEqual(model.getStatus(), status)
                self.assertEqual(model.getNSols(), int(has_solution))
                self.assertEqual(model.getGap(), expected_gap)
                if has_solution:
                    self.assertEqual(model.getObjVal(), 1.0)
                else:
                    self.assertIsNone(model.getBestSol())


    def test_objective_overflow_clears_incumbent(self):
        shim = _load_shim()
        model = shim.Model()
        x = model.addVar(ub=1)
        model.optimize()
        self.assertEqual(model.getNSols(), 1)
        model.setObjective(x + 1e308)
        result = SimpleNamespace(status=0, x=[1], fun=1e308, mip_gap=0)
        with mock.patch.object(shim, "milp", return_value=result):
            model.optimize()
        self.assertEqual(model.getStatus(), "unknown")
        self.assertEqual(model.getNSols(), 0)
        self.assertIsNone(model.getBestSol())
        self.assertEqual(model.getGap(), float("inf"))
        with self.assertRaises(shim.ConstraintError):
            model.getObjVal()

    def test_non_finite_objective_constant_is_rejected_before_solving(self):
        shim = _load_shim()
        model = shim.Model()
        x = model.addVar(ub=1)
        for constant in (float("inf"), float("nan")):
            with self.subTest(constant=constant):
                model.setObjective(x + constant)
                with mock.patch.object(shim, "milp") as solve, self.assertRaises(shim.ConstraintError):
                    model.optimize()
                solve.assert_not_called()
                self.assertEqual(model.getStatus(), "unknown")
                self.assertEqual(model.getNSols(), 0)


class GradingTransportTests(unittest.TestCase):
    def test_callback_extracts_error_or_messages_and_signs_payload(self):
        import scripts.grading_transport as gt

        with tempfile.TemporaryDirectory() as tmp:
            old_cwd = Path.cwd()
            os.chdir(tmp)
            try:
                tmp_dir = Path(tmp) / "_grading_tmp"
                tmp_dir.mkdir()
                (tmp_dir / "report.json").write_text(
                    json.dumps(
                        {
                            "status": "system_error",
                            "score": None,
                            "passed": False,
                            "messages": ["first reason", "second reason"],
                        },
                        ensure_ascii=False,
                    ),
                    encoding="utf-8",
                )

                captured = {}

                class _Resp:
                    status = 200

                    def __enter__(self):
                        return self

                    def __exit__(self, *args):
                        return False

                def fake_urlopen(req, timeout=25):
                    captured["url"] = req.full_url
                    captured["headers"] = dict(req.header_items())
                    captured["raw"] = req.data
                    return _Resp()

                env = {
                    "SUBMISSION_ID": "sub-1",
                    "GRADING_ID": "grd-1",
                    "GITHUB_RUN_ID": "99",
                    "GITHUB_RUN_ATTEMPT": "2",
                    "GRADE_CALLBACK_SECRET": "top-secret-hmac",
                    "SUPABASE_URL": "https://example.supabase.co/",
                }
                with mock.patch.dict(os.environ, env, clear=False), mock.patch.object(
                    gt.urllib.request, "urlopen", side_effect=fake_urlopen
                ):
                    gt.callback()

                body = json.loads(captured["raw"].decode("utf-8"))
                self.assertEqual(body["status"], "system_error")
                self.assertEqual(body["error_message"], "first reason; second reason")
                expected_sig = hmac.new(
                    b"top-secret-hmac", captured["raw"], hashlib.sha256
                ).hexdigest()
                sig_header = {k.lower(): v for k, v in captured["headers"].items()}["x-grade-signature"]
                self.assertEqual(sig_header, expected_sig)
            finally:
                os.chdir(old_cwd)

    def test_drain_records_http_code_without_leaking_credentials(self):
        import scripts.grading_transport as gt

        calls = []

        def fake_rpc(name, body):
            calls.append((name, body))
            if name == "recover_grading_jobs":
                return {"recovered": 0}
            if name == "lease_grading_dispatches":
                return [
                    {
                        "submission_id": "s1",
                        "grading_id": "g1",
                        "problem_id": "P001",
                        "lease_token": "tok-1",
                    },
                    {
                        "submission_id": "s2",
                        "grading_id": "g2",
                        "problem_id": "P002",
                        "lease_token": "tok-2",
                    },
                ]
            return None

        seq = [
            urllib.error.HTTPError(
                url="https://api.github.com/...",
                code=422,
                msg="Unprocessable",
                hdrs=None,
                fp=io.BytesIO(b""),
            ),
            TimeoutError("timed out"),
        ]

        def fake_request_json(url, body, headers):
            exc = seq.pop(0)
            raise exc

        env = {
            "GITHUB_REPOSITORY": "AmaneSuzuha000/SCIP-OJ",
            "GH_TOKEN": "ghs_DO_NOT_LEAK_TOKEN",
            "SUPABASE_URL": "https://example.supabase.co",
            "SUPABASE_SERVICE_ROLE_KEY": "srv_DO_NOT_LEAK",
        }
        with mock.patch.dict(os.environ, env, clear=False), mock.patch.object(
            gt, "rpc", side_effect=fake_rpc
        ), mock.patch.object(gt, "request_json", side_effect=fake_request_json):
            gt.drain()

        finishes = [body for name, body in calls if name == "finish_grading_dispatch"]
        self.assertEqual(len(finishes), 2)
        self.assertEqual(finishes[0]["p_error"], "GitHub dispatch HTTP 422; retry is safe")
        self.assertEqual(finishes[1]["p_error"], "TimeoutError: dispatch unconfirmed")
        for item in finishes:
            self.assertNotIn("ghs_DO_NOT_LEAK_TOKEN", item["p_error"])
            self.assertNotIn("srv_DO_NOT_LEAK", item["p_error"])

    def test_drain_finishes_second_job_after_first_finish_raises(self):
        import scripts.grading_transport as gt

        jobs = [dict(submission_id=f"s{i}", grading_id=f"g{i}", problem_id="P001", lease_token=f"l{i}")
                for i in range(2)]
        finished = []
        failure = RuntimeError("first finish failed")

        def fake_rpc(name, body):
            if name == "lease_grading_dispatches":
                self.assertEqual(body, {"p_limit": 9})
                return jobs
            if name == "finish_grading_dispatch":
                if body["p_grading_id"] == "g0":
                    raise failure
                finished.append(body["p_grading_id"])

        env = {"GITHUB_REPOSITORY": "test/repo", "GH_TOKEN": "test-token"}
        with mock.patch.dict(os.environ, env), mock.patch.object(gt, "rpc", side_effect=fake_rpc), \
                mock.patch.object(gt, "request_json") as request, self.assertRaises(ExceptionGroup) as raised:
            gt.drain()

        self.assertEqual(raised.exception.exceptions, (failure,))
        self.assertEqual(finished, ["g1"])
        self.assertEqual([call.args[1]["inputs"]["grading_id"] for call in request.call_args_list], ["g0", "g1"])

    def test_drain_dispatches_and_finishes_four_jobs_with_three_workers(self):
        import scripts.grading_transport as gt

        jobs = [dict(submission_id=f"s{i}", grading_id=f"g{i}", problem_id="P001", lease_token=f"l{i}")
                for i in range(4)]
        barrier = threading.Barrier(3, timeout=5)
        dispatch_threads = set()
        lock = threading.Lock()

        def fake_request(url, body, headers):
            with lock:
                dispatch_threads.add(threading.get_ident())
            if body["inputs"]["grading_id"] != "g3":
                barrier.wait()

        def fake_rpc(name, body):
            if name == "lease_grading_dispatches":
                return jobs
            return None

        env = {"GITHUB_REPOSITORY": "test/repo", "GH_TOKEN": "test-token"}
        with mock.patch.dict(os.environ, env), mock.patch.object(gt, "rpc", side_effect=fake_rpc) as rpc, \
                mock.patch.object(gt, "request_json", side_effect=fake_request) as request:
            gt.drain()

        self.assertEqual(len(dispatch_threads), 3)
        self.assertEqual(request.call_count, 4)
        self.assertCountEqual(
            [call.args[1] for call in rpc.call_args_list if call.args[0] == "finish_grading_dispatch"],
            [dict(p_grading_id=job["grading_id"], p_lease_token=job["lease_token"], p_error=None) for job in jobs],
        )


class SandboxPipeRunnerTests(unittest.TestCase):
    def _make_fake_proc(self, stdout_bytes: bytes, stderr_bytes: bytes = b"", returncode: int = 0, hang_timeout: bool = False):
        proc = mock.MagicMock()
        proc.stdin = io.BytesIO()
        proc.stdout = io.BytesIO(stdout_bytes)
        proc.stderr = io.BytesIO(stderr_bytes)
        if hang_timeout:
            proc.wait.side_effect = [subprocess.TimeoutExpired(cmd="docker", timeout=5), 0]
        else:
            proc.wait.return_value = returncode
        return proc

    def test_run_isolated_parses_result_line(self):
        from judge import sandbox

        payload = sandbox.RESULT_PREFIX.encode() + json.dumps({"objective": 7, "solution": [1, 0]}).encode() + b"\n"
        fake_proc = self._make_fake_proc(payload, returncode=0)
        with tempfile.TemporaryDirectory() as tmp:
            code_path = Path(tmp) / "sub.py"
            code_path.write_text("def solve(i): return {}\n", encoding="utf-8")
            with mock.patch.object(sandbox.subprocess, "Popen", return_value=fake_proc):
                res, err = sandbox._run_isolated(code_path, {"n": 2}, 5)
        self.assertEqual(res, {"objective": 7, "solution": [1, 0]})
        self.assertIsNone(err)

    def test_run_isolated_rejects_stdout_over_output_limit(self):
        from judge import sandbox

        oversized = b"A" * (sandbox.OUTPUT_LIMIT + 4096)
        fake_proc = self._make_fake_proc(oversized, returncode=0)
        with tempfile.TemporaryDirectory() as tmp:
            code_path = Path(tmp) / "spam.py"
            code_path.write_text("def solve(i): return {}\n", encoding="utf-8")
            with mock.patch.object(sandbox.subprocess, "Popen", return_value=fake_proc):
                res, err = sandbox._run_isolated(code_path, {"n": 1}, 5)
        self.assertIsNone(res)
        self.assertEqual(err, "代码标准输出超过 1 MiB 限制")

    def test_run_isolated_handles_timeout_and_docker_start_error(self):
        from judge import sandbox
        from judge.errors import SystemJudgeError

        with tempfile.TemporaryDirectory() as tmp:
            code_path = Path(tmp) / "loop.py"
            code_path.write_text("def solve(i): return {}\n", encoding="utf-8")

            timeout_proc = self._make_fake_proc(b"", hang_timeout=True)
            with mock.patch.object(sandbox.subprocess, "Popen", return_value=timeout_proc):
                res, err = sandbox._run_isolated(code_path, {}, 3)
            self.assertIsNone(res)
            self.assertEqual(err, "超过 3s 时间限制")
            timeout_proc.kill.assert_called_once()

            fail_start_proc = self._make_fake_proc(b"", stderr_bytes=b"daemon missing", returncode=125)
            with mock.patch.object(sandbox.subprocess, "Popen", return_value=fail_start_proc):
                with self.assertRaises(SystemJudgeError):
                    sandbox._run_isolated(code_path, {}, 3)

    def test_cidfile_cleanup_only_after_abnormal_exit(self):
        from judge import sandbox
        from judge.errors import SystemJudgeError

        for code, timeout, cleanup in [(0, False, False), (2, False, False), (125, False, True),
                                       (137, False, True), (-9, False, True), (0, True, True)]:
            with self.subTest(code=code, timeout=timeout):
                proc = self._make_fake_proc(b"", returncode=code, hang_timeout=timeout)

                def create_cidfile(args, **kwargs):
                    Path(args[args.index("--cidfile") + 1]).write_text("abc123", encoding="utf-8")
                    return proc

                with mock.patch.object(sandbox.subprocess, "Popen", side_effect=create_cidfile), \
                        mock.patch.object(sandbox.subprocess, "run") as docker_rm:
                    if code == 125:
                        with self.assertRaises(SystemJudgeError):
                            sandbox._run_isolated(Path("submission.py"), {}, 3)
                    else:
                        sandbox._run_isolated(Path("submission.py"), {}, 3)
                if cleanup:
                    docker_rm.assert_called_once()
                    self.assertEqual(docker_rm.call_args.args[0], ["docker", "rm", "-f", "abc123"])
                else:
                    docker_rm.assert_not_called()

    def test_sandbox_worker_frames_result_despite_trailing_no_newline_and_stdout_swap(self):
        from judge import sandbox_worker

        with tempfile.TemporaryDirectory() as tmp:
            sub = Path(tmp) / "sub.py"
            sub.write_text(
                "import io, sys\n"
                "def solve(inst):\n"
                "    print('debug without newline', end='')\n"
                "    sys.stdout = io.StringIO()\n"
                "    return {'objective': 4, 'solution': [0, 1]}\n",
                encoding="utf-8",
            )
            fake_in = io.StringIO('{"n": 2}\n')
            fake_out = io.StringIO()
            with mock.patch.object(sandbox_worker, "STUDENT_FILE", sub), mock.patch.object(
                sys, "stdin", fake_in
            ), mock.patch.object(sys, "stdout", fake_out):
                rc = sandbox_worker.main()

            self.assertEqual(rc, 0)
            lines = fake_out.getvalue().splitlines()
            result_lines = [
                line[len(sandbox_worker.RESULT_PREFIX):]
                for line in lines
                if line.startswith(sandbox_worker.RESULT_PREFIX)
            ]
            self.assertEqual(len(result_lines), 1)
            self.assertEqual(json.loads(result_lines[0]), {"objective": 4, "solution": [0, 1]})


if __name__ == "__main__":
    unittest.main()
