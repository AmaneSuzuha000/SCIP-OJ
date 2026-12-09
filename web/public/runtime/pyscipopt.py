"""A PySCIPOpt-compatible modelling layer for the in-browser practice runtime.

This exists because the course notebooks are written against PySCIPOpt, which
cannot run in a browser: SCIP is a C++ library and Pyodide has no build of it.
Rather than rewrite eleven notebooks, this module implements the small part of
the PySCIPOpt API they actually use and solves with SciPy's HiGHS backend, which
does run under WebAssembly.

Scope is deliberately narrow: only the symbols and methods the course material
uses are provided. Anything else raises NotImplementedError instead of silently
doing something surprising.

This is the PRACTICE runtime. Formal grading never runs this code: it uses real
PySCIPOpt inside the isolated container, so scores are unaffected.
"""

from __future__ import annotations

import math
import time
from numbers import Real

import numpy as np
from scipy.optimize import Bounds, LinearConstraint, milp
from scipy.sparse import csc_matrix

__all__ = ["Model", "quicksum", "Variable", "ConstraintError"]

_INF = float("inf")


class ConstraintError(ValueError):
    """A comparison was used outside addCons, or a constraint is malformed."""


class _Expr:
    """An affine expression: {variable index: coefficient} plus a constant."""

    __slots__ = ("coeffs", "const")

    def __init__(self, coeffs=None, const=0.0):
        self.coeffs = dict(coeffs or {})
        self.const = float(const)

    # ---- arithmetic -------------------------------------------------
    def _merge(self, other, sign):
        if isinstance(other, _Expr):
            out = dict(self.coeffs)
            for idx, value in other.coeffs.items():
                out[idx] = out.get(idx, 0.0) + sign * value
            return _Expr(out, self.const + sign * other.const)
        if isinstance(other, (int, float, np.integer, np.floating)):
            return _Expr(self.coeffs, self.const + sign * float(other))
        return NotImplemented

    def __add__(self, other):
        return self._merge(other, 1.0)

    def __radd__(self, other):
        return self._merge(other, 1.0)

    def __sub__(self, other):
        return self._merge(other, -1.0)

    def __rsub__(self, other):
        return (-self)._merge(other, 1.0)

    def __neg__(self):
        return _Expr({k: -v for k, v in self.coeffs.items()}, -self.const)

    def __mul__(self, other):
        if isinstance(other, (int, float, np.integer, np.floating)):
            factor = float(other)
            return _Expr({k: v * factor for k, v in self.coeffs.items()}, self.const * factor)
        return NotImplemented

    def __rmul__(self, other):
        return self.__mul__(other)

    def __truediv__(self, other):
        if isinstance(other, (int, float, np.integer, np.floating)):
            denom = float(other)
            if denom == 0.0:
                raise ZeroDivisionError("表达式不能除以 0")
            return _Expr({k: v / denom for k, v in self.coeffs.items()}, self.const / denom)
        return NotImplemented

    # ---- comparisons ------------------------------------------------
    def __le__(self, other):
        return self._constraint(other, "<=")

    def __ge__(self, other):
        return self._constraint(other, ">=")

    def __eq__(self, other):  # noqa: D105 - mirrors PySCIPOpt's operator style
        return self._constraint(other, "==")

    def __hash__(self):
        # Comparisons here are not equality tests, so identity hashing keeps
        # variables usable as dictionary keys.
        return object.__hash__(self)

    def _constraint(self, other, sense):
        rhs = other if isinstance(other, _Expr) else _Expr({}, float(other))
        coeffs = dict(self.coeffs)
        for idx, value in rhs.coeffs.items():
            coeffs[idx] = coeffs.get(idx, 0.0) - value
        bound = rhs.const - self.const
        return _Constraint({idx: value for idx, value in coeffs.items() if value != 0.0}, sense, bound)

    def __repr__(self):
        return "Expr(" + repr(self.coeffs) + ", const=" + repr(self.const) + ")"


class Variable(_Expr):
    """A single decision variable. Behaves as a one-term expression."""

    __slots__ = ("index", "name", "vtype", "lb", "ub", "obj")

    def __init__(self, index, name, vtype, lb, ub, obj):
        super().__init__({index: 1.0}, 0.0)
        self.index = index
        self.name = name
        self.vtype = vtype
        self.lb = lb
        self.ub = ub
        self.obj = float(obj)

    def __repr__(self):
        return "Variable(" + self.name + ")"


class _Constraint:
    __slots__ = ("coeffs", "sense", "bound")

    def __init__(self, coeffs, sense, bound):
        self.coeffs = coeffs
        self.sense = sense
        self.bound = bound

    def __bool__(self):
        raise ConstraintError(
            "约束表达式不能当作布尔值使用：请传给 model.addCons(...)，不要放在 if 里"
        )


class _Status:
    """Stringifies like PySCIPOpt's status so 'optimal' comparisons keep working."""

    __slots__ = ("name",)

    def __init__(self, name):
        self.name = name

    def __str__(self):
        return self.name

    def __repr__(self):
        return "Status(" + self.name + ")"

    def __eq__(self, other):
        return str(self) == str(other)

    def __hash__(self):
        return hash(self.name)


OPTIMAL = "optimal"
INFEASIBLE = "infeasible"
UNBOUNDED = "unbounded"
INFORUNBOUND = "inforunbound"
NODELIMIT = "nodelimit"
TIMELIMIT = "timelimit"

_SCIP_STATUS_BY_MILP = {
    0: OPTIMAL,
    2: INFEASIBLE,
    3: UNBOUNDED,
}


def _as_expr(value):
    if isinstance(value, _Expr):
        return value
    return _Expr({}, float(value))


def quicksum(terms):
    """Sum an iterable of expressions, like pyscipopt.quicksum."""
    coeffs = {}
    const = 0.0
    for term in terms:
        if isinstance(term, _Expr):  # includes Variable
            const += term.const
            for idx, value in term.coeffs.items():
                new_val = coeffs.get(idx, 0.0) + value
                if new_val != 0.0:
                    coeffs[idx] = new_val
                elif idx in coeffs:
                    del coeffs[idx]
        elif isinstance(term, (int, float, np.integer, np.floating)):
            const += float(term)
        else:
            raise TypeError(f"Unsupported quicksum term: {type(term).__name__}")
    return _Expr(coeffs, const)


class Model:
    """The subset of pyscipopt.Model the course notebooks use."""

    def __init__(self, name="model"):
        self.name = name
        self._vars: list[Variable] = []
        self._cons: list[_Constraint] = []
        self._objective = None
        self._sense = "minimize"
        self.freeTransform()
        self._verbose = True
        self._params: dict[str, object] = {}

    # ---- building ---------------------------------------------------
    def hideOutput(self, flag=True):
        self._verbose = not flag

    def setParam(self, name, value):
        name = str(name)
        if name in ("limits/time", "limits/gap"):
            if isinstance(value, bool) or not isinstance(value, Real) or not 0 <= value < math.inf:
                raise ValueError(f"{name} must be a finite non-negative real number")
        if name == "display/verblevel":
            self._verbose = bool(value)
        else:
            self._params[name] = value

    def addVar(self, name="", vtype="C", lb=0.0, ub=None, obj=0.0):
        vtype = str(vtype).upper()
        if vtype not in ("C", "B", "I"):
            raise NotImplementedError("暂不支持变量类型 " + str(vtype))
        if vtype == "B":
            lb, ub = 0.0, 1.0
        else:
            if lb is None:
                lb = 0.0
            if ub is None:
                ub = _INF
        var = Variable(len(self._vars), name or ("x" + str(len(self._vars))), vtype, lb, ub, obj)
        self._vars.append(var)
        return var

    def addCons(self, cons, name=""):
        if not isinstance(cons, _Constraint):
            raise ConstraintError("addCons 需要 a <= b、a >= b 或 a == b 形式的约束")
        self._cons.append(cons)

    def setObjective(self, expr, sense="minimize"):
        if sense not in ("minimize", "maximize"):
            raise ValueError("目标方向必须是 minimize 或 maximize")
        self._objective = _as_expr(expr)
        self._sense = sense

    def setMinimize(self):
        self._sense = "minimize"

    def setMaximize(self):
        self._sense = "maximize"

    # ---- solving ----------------------------------------------------
    def freeTransform(self):
        self._solution: dict[int, float] = {}
        self._status = "unknown"
        self._objval = None
        self._gap: float = _INF
        self._solving_time: float = 0.0

    def optimize(self):
        self.freeTransform()
        start = time.perf_counter()
        try:
            self._optimize()
        finally:
            self._solving_time = time.perf_counter() - start

    def _optimize(self):
        if not self._vars:
            raise ConstraintError("模型没有任何变量")

        obj_const = float(self._objective.const) if self._objective is not None else 0.0
        if not math.isfinite(obj_const):
            raise ConstraintError("Objective constant must be finite")

        time_limit = self._params.get("limits/time", math.inf)
        if time_limit == 0.0:
            self._status = TIMELIMIT
            return

        count = len(self._vars)
        c = np.zeros(count)
        if self._objective is not None:
            for idx, value in self._objective.coeffs.items():
                c[idx] = value
        else:
            for var in self._vars:
                if var.obj:
                    c[var.index] = var.obj
        # HiGHS minimizes; negate for a maximization model.
        if self._sense == "maximize":
            c = -c

        integrality = np.zeros(count)
        lower = np.zeros(count)
        upper = np.zeros(count)
        for var in self._vars:
            integrality[var.index] = 1.0 if var.vtype in ("B", "I") else 0.0
            lower[var.index] = var.lb
            upper[var.index] = var.ub

        data, row_idx, col_idx = [], [], []
        lows, highs = [], []
        for con in self._cons:
            if math.isnan(con.bound):
                raise ConstraintError("Constraint bound is NaN")
            low = -_INF if con.sense == "<=" else con.bound
            high = _INF if con.sense == ">=" else con.bound
            if not con.coeffs:
                if low > 1e-9 or high < -1e-9:
                    self._status = INFEASIBLE
                    return
                continue
            row = len(lows)
            for col, value in con.coeffs.items():
                data.append(value)
                row_idx.append(row)
                col_idx.append(col)
            lows.append(low)
            highs.append(high)

        constraints = []
        if lows:
            matrix = csc_matrix((data, (row_idx, col_idx)), shape=(len(lows), count))
            constraints.append(LinearConstraint(matrix, lows, highs))

        options = {}
        if time_limit < 1e19:
            options["time_limit"] = float(time_limit)
        gap_limit = self._params.get("limits/gap", math.inf)
        if gap_limit < 1e19:
            options["mip_rel_gap"] = float(gap_limit)

        result = milp(c=c, constraints=constraints, integrality=integrality,
                      bounds=Bounds(lower, upper), options=options)
        status = _SCIP_STATUS_BY_MILP.get(result.status, "unknown")
        if result.status in (1, 4):
            message = str(getattr(result, "message", "")).lower()
            if result.status == 1 and any(phrase in message for phrase in ("time limit", "timelimit")):
                status = TIMELIMIT
            elif any(phrase in message for phrase in (
                "node limit", "iteration limit", "maximum number of nodes", "maximum number of iterations",
            )):
                status = NODELIMIT

        final_obj = None
        if result.fun is not None:
            raw_obj = float(result.fun)
            if self._sense == "maximize":
                raw_obj = -raw_obj
            final_obj = raw_obj + obj_const
            if not math.isfinite(raw_obj) or not math.isfinite(final_obj):
                # optimize() already cleared the previous incumbent and status.
                return

        self._status = status
        if (status in (OPTIMAL, TIMELIMIT, NODELIMIT) and final_obj is not None
                and result.x is not None and bool(np.all(np.isfinite(result.x)))):
            self._solution = {i: float(result.x[i]) for i in range(count)}
            self._objval = final_obj
            gap = getattr(result, "mip_gap", None)
            if gap is not None:
                gap = float(gap)
                if math.isfinite(gap) and gap >= 0:
                    self._gap = gap
            elif self._status == OPTIMAL or not integrality.any():
                self._gap = 0.0

    # ---- querying ---------------------------------------------------
    def getStatus(self):
        return _Status(self._status)

    def getNSols(self):
        return 1 if self._solution else 0

    def getBestSol(self):
        if not self._solution:
            return None
        return dict(self._solution)

    def getSols(self):
        return [dict(self._solution)] if self._solution else []

    def getSolVal(self, sol, expr):
        if not sol:
            raise ConstraintError("模型尚未得到可行解，无法读取取值")
        if isinstance(expr, Variable):
            return sol[expr.index]
        if isinstance(expr, _Expr):
            return sum(coef * sol[i] for i, coef in expr.coeffs.items()) + expr.const
        if isinstance(expr, (int, float, np.integer, np.floating)):
            return float(expr)
        raise TypeError("getSolVal 需要变量或线性表达式")

    def getVal(self, expr):
        if not self._solution:
            raise ConstraintError("模型尚未得到可行解，无法读取取值")
        if isinstance(expr, Variable):
            return self._solution[expr.index]
        if isinstance(expr, _Expr):
            return sum(coef * self._solution[i] for i, coef in expr.coeffs.items()) + expr.const
        if isinstance(expr, (int, float, np.integer, np.floating)):
            return float(expr)
        raise TypeError("getVal 需要变量、线性表达式或数值")

    def getObjVal(self):
        if self._objval is None:
            raise ConstraintError("模型尚未得到最优解，无法读取目标值")
        return self._objval

    def getNVars(self):
        return len(self._vars)

    def getNConss(self):
        return len(self._cons)

    def getSolvingTime(self):
        return self._solving_time

    def getGap(self):
        return self._gap
