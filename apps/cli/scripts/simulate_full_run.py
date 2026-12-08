"""Predict a full run using mb check's scheduler and committed ledgers."""

import argparse
import json
import math
from collections.abc import Callable, Iterable, Mapping, Sequence
from concurrent.futures import Future
from contextlib import chdir
from dataclasses import asdict, dataclass, replace
from pathlib import Path
from unittest.mock import patch

from typer.testing import CliRunner

from metrics_book.checks import runner
from metrics_book.checks.durations import load_cpu_ledger, load_duration_ledger
from metrics_book.checks.registry import Invocation, Outcome, suite_invocation
from metrics_book.cli import console_app
from metrics_book.output.refusal import RefusalError


@dataclass(frozen=True)
class Prediction:
    name: str
    start_seconds: float
    end_seconds: float
    cost_slots: int
    container_cpus: float = 0.0
    waited_on: tuple[str, ...] = ()


@dataclass(frozen=True)
class Report:
    jobs: int
    container_budget: float | None
    checks: tuple[Prediction, ...]
    total_seconds: float
    critical_path: tuple[str, ...]


class VirtualTime:
    # Execute workers synchronously, but release their futures only at their
    # simulated end. Admission, ordering and holds stay in completed_checks.
    def __init__(self) -> None:
        self.now = 0.0
        self.pending: dict[Future[runner.CheckResult], runner.CheckResult] = {}

    def perf_counter(self) -> float:
        return self.now

    def sleep(self, seconds: float) -> None:
        self.now += seconds

    def submit(
        self, function: Callable[..., runner.CheckResult], *args: object
    ) -> Future[runner.CheckResult]:
        started = self.now
        try:
            result = function(*args)
        finally:
            self.now = started
        future: Future[runner.CheckResult] = Future()
        self.pending[future] = result
        return future

    def wait(
        self, futures: Iterable[Future[runner.CheckResult]], *, return_when: str
    ) -> tuple[set[Future[runner.CheckResult]], set[Future[runner.CheckResult]]]:
        self.now = min(self.pending[future].completed_at for future in futures)
        finished = {
            future
            for future in futures
            if self.pending[future].completed_at == self.now
        }
        for future in finished:
            future.set_result(self.pending.pop(future))
        return finished, set(futures) - finished

    def shutdown(self, *, cancel_futures: bool) -> None:
        self.pending.clear()


def simulate(
    plan: Sequence[Invocation],
    seconds: Mapping[str, float],
    cpus: Mapping[str, float],
    jobs: int,
    root: Path,
    container_budget: float | None = None,
) -> Report:
    missing = {each.name for each in plan} - seconds.keys()
    if missing:
        raise ValueError(f"Missing durations: {sorted(missing)}; use --seconds NAME=S")
    clock = VirtualTime()
    starts: dict[str, float] = {}

    def start(invocation: Invocation, started_ms: int, order: int) -> None:
        starts[invocation.name] = clock.now

    def fake(argv: Sequence[str], cwd: Path) -> Outcome:
        clock.sleep(seconds[argv[0]])
        return Outcome(0, "")

    # No command, postprocessor or deadline is executed in a prediction.
    invocations = [
        replace(
            each,
            argv=(each.name,),
            postprocess=None,
            junit_xml=None,
            deadline_seconds=math.inf,
        )
        for each in plan
    ]
    with (
        patch.object(runner, "time", clock),
        patch.object(runner, "ThreadPoolExecutor", return_value=clock),
        patch.object(runner, "wait", clock.wait),
    ):
        results = [
            result
            for _, result in runner.completed_checks(
                invocations,
                fake,
                root,
                jobs=jobs,
                run_started=0,
                on_start=start,
                expected_seconds=seconds,
                expected_cpus=cpus,
                container_budget=container_budget,
            )
        ]
    by_name = {each.name: each for each in plan}
    rows = [
        Prediction(
            result.name,
            starts[result.name],
            starts[result.name] + seconds[result.name],
            result.cost_slots,
            runner.container_cost(by_name[result.name], cpus),
        )
        for result in sorted(results, key=lambda each: each.start_order)
    ]
    for index, row in enumerate(rows):
        reasons: set[str] = set()
        for moment in {0.0, *(each.end_seconds for each in rows)}:
            if moment >= row.start_seconds:
                continue
            active = [
                each for each in rows if each.start_seconds <= moment < each.end_seconds
            ]
            if any(
                each.name in by_name[row.name].after and each.end_seconds > moment
                for each in rows
            ):
                reasons.add("after")
            elif any(
                by_name[row.name].resources & by_name[each.name].resources
                for each in active
            ):
                reasons.add("resource")
            elif (
                container_budget is not None
                and row.container_cpus > 0
                and any(each.container_cpus for each in active)
                and sum(each.container_cpus for each in active) + row.container_cpus
                > container_budget
            ):
                reasons.add("containers")
            else:
                reasons.add("slots")
        rows[index] = replace(row, waited_on=tuple(sorted(reasons)))
    chain: list[str] = []
    last = max(rows, key=lambda each: each.end_seconds) if rows else None
    total = last.end_seconds if last else 0.0
    while last is not None:
        chain.insert(0, last.name)
        predecessors = [each for each in rows if each.end_seconds == last.start_seconds]
        blockers = [
            each
            for each in predecessors
            if each.name in by_name[last.name].after
            or by_name[each.name].resources & by_name[last.name].resources
        ]
        last = next(iter(blockers or predecessors), None)
    return Report(jobs, container_budget, tuple(rows), total, tuple(chain))


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--plan", type=Path, help="Read saved dry-run JSON")
    parser.add_argument("--jobs", type=int, help="Slot budget (default: plan budget)")
    parser.add_argument("--seconds", action="append", default=[], metavar="NAME=S")
    parser.add_argument(
        "--container-cpus",
        type=float,
        help="Container budget in CPUs (default: the plan's container_budget)",
    )
    parser.add_argument("--json", action="store_true", help="Print one JSON document")
    args = parser.parse_args()
    if args.jobs is not None and args.jobs < 1:
        parser.error("--jobs must be positive")
    if args.container_cpus is not None and not 0 < args.container_cpus < math.inf:
        parser.error("--container-cpus must be positive")
    root = Path(__file__).resolve().parents[3]
    try:
        if args.plan:
            text = args.plan.read_text()
        else:
            arguments = ["check", "--all", "--e2e", "--dry-run", "--json"]
            if args.jobs is not None:
                arguments.extend(["--jobs", str(args.jobs)])
            with chdir(root):
                planned = CliRunner().invoke(console_app(arguments), arguments)
            if planned.exit_code:
                parser.exit(
                    1,
                    planned.output
                    or f"Cannot generate the plan: {planned.exception}\n",
                )
            text = planned.stdout
        document = json.loads(text)
        jobs = args.jobs if args.jobs is not None else int(document["budget"])
        if jobs < 1:
            raise ValueError("The saved plan's budget must be positive")
        plan = [
            Invocation(
                each["name"],
                each["area"],
                tuple(each["argv"]),
                weight=each["weight"],
                after=frozenset(each["after"]),
                resources=frozenset(each["resources"]),
                container_cpus=float(each.get("container_cpus", 0.0)),
                worker_container_cpus=float(each.get("worker_container_cpus", 0.0)),
                most_workers=each.get("most_workers"),
            )
            for each in document["planned"]
        ]
        container_budget = (
            args.container_cpus
            if args.container_cpus is not None
            else document.get("container_budget")
        )
        if jobs != document["budget"] or container_budget != document.get(
            "container_budget"
        ):
            plan = [suite_invocation(each, jobs, container_budget) for each in plan]
        ledger = load_duration_ledger(root)
        cpus = load_cpu_ledger(root)
        if ledger is None or cpus is None:
            raise ValueError("Run from a core checkout with both check ledgers")
        # The plan carries what the scheduler expects, e2e groups' planned
        # seconds included; the ledger fills a plan saved without them.
        seconds = {
            **ledger,
            **{
                each["name"]: float(each["expected_seconds"])
                for each in document["planned"]
                if each.get("expected_seconds") is not None
            },
        }
        for override in args.seconds:
            if "=" not in override:
                raise ValueError(f"{override}: use NAME=SECONDS")
            name, value = override.rsplit("=", 1)
            duration = float(value)
            if name not in {each.name for each in plan} or not 0 < duration < math.inf:
                raise ValueError(
                    f"{override}: use a planned name and positive finite seconds"
                )
            seconds[name] = duration
    except (
        OSError,
        ValueError,
        KeyError,
        TypeError,
        RefusalError,
    ) as error:
        parser.exit(1, f"{error}\n")
    try:
        report = simulate(plan, seconds, cpus, jobs, root, container_budget)
    except ValueError as error:
        parser.exit(1, f"{error}\n")
    if args.json:
        print(json.dumps(asdict(report), indent=2))
    else:
        print(
            f"{'Check':40} {'Start':>9} {'End':>9} {'Slots':>5} {'CPUs':>5}  Waited on"
        )
        for each in report.checks:
            print(
                f"{each.name:40} {each.start_seconds:9.3f} {each.end_seconds:9.3f} "
                f"{each.cost_slots:5} {each.container_cpus:5g}  "
                f"{', '.join(each.waited_on) or '-'}"
            )
        print(f"Container budget: {report.container_budget} CPUs")
        print(f"Total: {report.total_seconds:.3f}s")
        print("Critical path: " + " -> ".join(report.critical_path))


if __name__ == "__main__":
    main()
