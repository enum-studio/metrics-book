"""Advisory comparisons with the core's committed duration ledger."""

import json
import math
from decimal import Decimal
from pathlib import Path

from metrics_book.checks.runner import CheckResult
from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError, refuse

LEDGER = Path("docs/build/check-durations.json")
CPU_LEDGER = Path("docs/build/check-cpu.json")


def _invalid(value: object, ledger: Path, field: str | None = None) -> RefusalError:
    cpu = ledger == CPU_LEDGER
    return refuse(
        codes.CHECK_CPU_LEDGER_INVALID if cpu else codes.CHECK_DURATION_LEDGER_INVALID,
        f"The {'CPU' if cpu else 'duration'} ledger must be a JSON object "
        + (
            "with [busy CPUs, positive integer workers] pairs"
            if cpu
            else "with positive finite numbers"
        ),
        field=str(ledger) if field is None else field,
        value=value if isinstance(value, str) else json.dumps(value),
        suggestion=f"Fix {ledger}: map each check name to positive "
        f"{'[busy CPUs, measured workers] pairs' if cpu else 'seconds'}",
    )


def load_duration_ledger(root: Path) -> dict[str, float] | None:
    return _load_ledger(root, LEDGER)


def load_cpu_ledger(root: Path) -> dict[str, float] | None:
    """Return busy CPUs per worker from [busy CPUs, measured workers] pairs."""
    return _load_ledger(root, CPU_LEDGER)


def _load_ledger(root: Path, path: Path) -> dict[str, float] | None:
    ledger = root / path
    if not ledger.is_file():
        return None
    try:
        data: object = json.loads(ledger.read_text(encoding="utf-8"))
    except UnicodeDecodeError as error:
        raise _invalid(f"not UTF-8 at byte {error.start}", path) from None
    except json.JSONDecodeError as error:
        where = f"line {error.lineno} column {error.colno}"
        raise _invalid(f"{error.msg} at {where}", path) from None
    if not isinstance(data, dict):
        raise _invalid(data, path)
    expected: dict[str, float] = {}
    for name, entry in data.items():
        value = entry
        workers = 1
        if path == CPU_LEDGER:
            if (
                not isinstance(value, list)
                or len(value) != 2
                or type(value[1]) is not int
                or value[1] < 1
            ):
                raise _invalid(value, path, f"{path}:{name}")
            value, workers = value
        if (
            isinstance(value, bool)
            or not isinstance(value, (int, float))
            or value <= 0
            or (isinstance(value, float) and not math.isfinite(value))
        ):
            raise _invalid(value, path, f"{path}:{name}")
        expected[name] = value / workers
    return expected


def hit_deadline(result: CheckResult) -> bool:
    """Whether the check was killed at its deadline, so its time is no duration."""
    return any(each.get("code") == codes.CHECK_DEADLINE for each in result.findings)


def duration_warnings(
    results: list[CheckResult], expected: dict[str, float], planned_names: set[str]
) -> list[dict[str, object]]:
    warnings: list[dict[str, object]] = [
        {
            "code": codes.CHECK_DURATION_STALE,
            "name": name,
            "measured_seconds": None,
            "expected_seconds": expected[name],
            "message": f"{name} is in {LEDGER} but absent from the full check plan",
            "suggestion": f"Remove the stale {name} entry from {LEDGER}",
        }
        for name in sorted(expected.keys() - planned_names)
    ]
    missing: set[str] = set()
    for result in results:
        seconds = result.duration_ms / 1000
        baseline = expected.get(result.name)
        if baseline is None:
            if result.name in missing:
                continue
            missing.add(result.name)
            code = codes.CHECK_DURATION_MISSING
            message = (
                f"{result.name} took {seconds:g}s; no expected duration in {LEDGER}"
            )
        elif Decimal(result.duration_ms) > Decimal(str(baseline)) * 1500:
            code = codes.CHECK_DURATION_EXCEEDED
            message = (
                f"{result.name} took {seconds:g}s; expected {baseline:g}s "
                "(more than 50% over)"
            )
        else:
            continue
        killed = hit_deadline(result)
        warnings.append(
            {
                "code": code,
                "name": result.name,
                "measured_seconds": seconds,
                "expected_seconds": baseline,
                "message": message
                + ("; it was stopped at its deadline" if killed else ""),
                "suggestion": (
                    f"Keep the {result.name} entry in {LEDGER}: a deadline kill is "
                    "not a duration. Record one from a run where it finishes"
                )
                if killed
                else (
                    f"Update the {result.name} entry in {LEDGER} from a quiet Mac "
                    "mb check --all --json run: checks[].name and duration_ms / 1000"
                ),
            }
        )
    return warnings
