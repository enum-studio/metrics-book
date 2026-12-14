"""Advisory comparisons with the core's committed duration ledger."""

import json
import math
from collections.abc import Mapping, Sequence
from decimal import Decimal
from pathlib import Path
from statistics import fmean

from metrics_book.checks.runner import CheckResult, is_replayed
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


def cpu_ledger_warnings(
    results: list[CheckResult],
    expected: Mapping[str, float],
    used_ms: int | None,
    duration_ms: int,
    *,
    load: Sequence[float] = (),
    cpus: int = 1,
) -> list[dict[str, object]]:
    """A warning when the run needed far more CPU than the ledger says it would.

    A check without an entry counts as the slots it held, and is named. used_ms is
    what the machine used during the run, image builds included. It
    must pass the recorded work by a quarter and by a whole CPU, which leaves out
    a machine's own background work. A machine with every CPU busy can use no
    more, however much waits, so an average load above 1.5 times its CPUs warns
    too. load is sampled each minute; its first sample is from before the run.
    """
    ran = [each for each in results if not is_replayed(each) and each.duration_ms]
    recorded_ms = sum(
        (
            expected[each.name] * each.workers
            if each.name in expected
            else each.cost_slots
        )
        * each.duration_ms
        for each in ran
    )
    if not ran or used_ms is None:
        return []
    average_load = round(fmean(load[1:]), 1) if load[1:] else None
    overloaded = average_load is not None and average_load > 1.5 * cpus
    low = used_ms > 1.25 * recorded_ms and used_ms - recorded_ms > duration_ms
    if not overloaded and not low:
        return []
    used, recorded = (round(each / duration_ms, 1) for each in (used_ms, recorded_ms))
    missing = sorted(each.name for each in ran if each.name not in expected)
    return [
        {
            "code": codes.CHECK_CPU_LEDGER_LOW,
            "used_cpus": used,
            "recorded_cpus": recorded,
            "average_load": average_load,
            "missing": missing,
            "message": f"the machine used {used:g} CPUs during this run"
            + (f" at an average load of {average_load:g}" if overloaded else "")
            + f" and {CPU_LEDGER} counts {recorded:g}"
            + (f"; it has no entry for {', '.join(missing)}" if missing else ""),
            "suggestion": "If nothing else ran on the machine, run the heaviest "
            "checks alone and record what they used: mb check --help has the command",
        }
    ]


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
