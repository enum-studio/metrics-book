from dataclasses import dataclass, field

from metrics_book.remote.client import ApiClient
from metrics_book.remote.contracts import WireReply
from metrics_book.verify.baseline import Principal

ORIGIN = "https://metrics.example.com"
SHA = "a" * 40
RUN = "11111111-1111-4111-8111-111111111111"
OLD_RUN = "22222222-2222-4222-8222-222222222222"
READER = Principal("agent_readonly", "service_account", ("ops_reader", "viewer"))
OPS_CHECKS = (
    "deployment",
    "catalog",
    "first_job",
    "queue",
    "postgres",
    "anfra",
    "containers",
    "crash_dumps",
    "sizing",
)
DETAIL = dict.fromkeys(
    (
        "label",
        "summary",
        "definition",
        "when_to_use",
        "formula",
        "aql",
        "dataset",
        "format",
        "owner",
        "freshness",
    )
) | {
    "tags": [],
    "related_terms": [],
    "reports": [],
    "from_template": False,
    "catalog": {"git_sha": "a", "synced_at": "2026-01-01T00:00:00Z"},
    "lineage_summary": {"marts": [], "root_columns": [], "truncated": False},
    **{
        key: {"anchors": [], "truncated": False}
        for key in ("built_from", "used_by", "mentions", "mentioned_by")
    },
}


class Clock:
    """Time that only moves when the code under test sleeps."""

    def __init__(self) -> None:
        self.now = 1000.0
        self.sleeps: list[float] = []

    def __call__(self) -> float:
        return self.now

    def sleep(self, seconds: float) -> None:
        self.sleeps.append(seconds)
        self.now += seconds


@dataclass
class Metric:
    """What the fake answers for one metric; a point is (start, value, partial)."""

    points: list[tuple[str, str | None, bool]]
    periods: list[str] | None
    dataset: str = "orders"


@dataclass
class Api:
    """A deployment that answers only GET, scripted by the test."""

    roles: list[str] = field(default_factory=lambda: ["ops_reader", "viewer"])
    git_sha: str = SHA
    metrics: dict[str, Metric] = field(default_factory=dict)
    failing_doctor: set[str] = field(default_factory=set)
    missing_doctor: set[str] = field(default_factory=set)
    # Evidence of a doctor check whose collector did not measure it.
    doctor_evidence: dict[str, str] = field(default_factory=dict)
    budgets: list[dict[str, object]] = field(default_factory=list)
    truncated: bool = False
    diff: tuple[int, str] = (404, "not_found")
    # Answers a metric's values call gives before its real one: (status, Retry-After).
    refuse_values: dict[str, list[tuple[int, str | None]]] = field(default_factory=dict)
    # The run each served-run read returns; the last one repeats.
    served: list[str | None] = field(default_factory=lambda: [RUN])
    # Each known run's started_at; None leaves it out, as an older API does.
    runs: dict[str, str | None] = field(
        default_factory=lambda: {
            RUN: "2026-11-02T10:00:00.000Z",
            OLD_RUN: "2026-11-01T10:00:00.000Z",
        }
    )
    paths: list[str] = field(default_factory=list)
    values_parameters: list[dict[str, str]] = field(default_factory=list)
    review_report: dict[str, object] = field(
        default_factory=lambda: {
            "enabled": False,
            "verified": True,
            "git_sha": SHA,
        }
    )

    def add(
        self,
        name: str,
        *closed: tuple[str, str | None],
        partial: tuple[str, ...] = (),
        periods: list[str] | None = None,
    ) -> None:
        """Months that ended (a value, or None for no data) and months still open."""
        points = [(start, value, False) for start, value in closed]
        points += [(start, "999", True) for start in partial]
        self.metrics[name] = Metric(points, ["12m"] if periods is None else periods)

    def hide(self, name: str) -> None:
        """A metric the catalog lists but that has no series."""
        self.metrics[name] = Metric([], None)

    def reply(self, path: str, parameters: dict[str, str]) -> WireReply:
        self.paths.append(path)
        if path.endswith("/verify/review"):
            return WireReply(200, self.review_report, None, None)
        if path.endswith("/whoami"):
            return WireReply(
                200,
                {
                    "id": "agent_readonly",
                    "kind": "service_account",
                    "roles": self.roles,
                },
                None,
                None,
            )
        if path.endswith("/rollback/current"):
            run_id = self.served.pop(0) if len(self.served) > 1 else self.served[0]
            return WireReply(200, {"run_id": run_id}, None, None)
        if "/ops/runs/" in path:
            run_id = path.split("/")[-1]
            if run_id not in self.runs:
                return WireReply(404, {"error": "ops_not_found"}, None, None)
            run = self.report([])
            if (started_at := self.runs[run_id]) is not None:
                run["started_at"] = started_at
            return WireReply(200, run, None, None)
        if path.endswith("/doctor"):
            return WireReply(200, self.report(self.doctor_checks()), None, None)
        if path.endswith("/check"):
            return WireReply(200, self.report(self.budgets), None, None)
        if "/diff/" in path:
            status, error = self.diff
            return WireReply(status, {"error": error}, None, None)
        if path.endswith("/catalog/tree"):
            return WireReply(200, self.tree(), None, None)
        name = path.split("/")[-2] if path.endswith("/values") else path.split("/")[-1]
        metric = self.metrics[name]
        if not path.endswith("/values"):
            values = None
            if metric.periods is not None:
                values = {
                    "matures_after_days": 0,
                    "date": "day",
                    "periods": metric.periods,
                    "period": "12m",
                    "compare": "none",
                    "grain": "month",
                    "breakdowns": {},
                    "breakdown": "none",
                }
            detail = {**DETAIL, "id": f"metric:{name}", "name": name, "values": values}
            return WireReply(200, detail, None, None)
        self.values_parameters.append(parameters)
        if scripted := self.refuse_values.get(name):
            status, retry = scripted.pop(0)
            return WireReply(
                status,
                {"error": "invalid_query" if status == 400 else "rate_limited"},
                None,
                retry,
            )
        answer = {
            "metric": name,
            "through": None,
            "period": parameters["period"],
            "from": "2025-12-01",
            "to": "2026-11-30",
            "grain": "month",
            "compare": "none",
            "headline": {
                "value": None,
                "comparison": None,
                "change": None,
                "verdict": None,
            },
            "series": [
                {
                    "name": "current",
                    "points": [
                        {"start": start, "value": value, "partial": partial}
                        for start, value, partial in metric.points
                    ],
                }
            ],
            "breakdown": None,
            "aql": "aql",
            "aql_exact": True,
            "csv_url": "/values",
        }
        return WireReply(200, answer, None, None)

    def doctor_checks(self) -> list[dict[str, object]]:
        return [
            {
                "code": "ops_health",
                "field": name,
                # The wire contract has no value where nothing was measured.
                "value": None
                if self.doctor_evidence.get(name) == "no_evidence"
                else "bad"
                if name in self.failing_doctor
                else "ok",
                "rule": "healthy",
                "passed": name not in self.failing_doctor,
                "suggestion": "mb ops doctor",
                "evidence": self.doctor_evidence.get(name, "measured"),
            }
            for name in OPS_CHECKS
            if name not in self.missing_doctor
        ]

    def report(self, checks: list[dict[str, object]]) -> dict[str, object]:
        return {
            "as_of": "2026-11-03T00:00:00Z",
            "git_sha": self.git_sha,
            "items": [],
            "next_cursor": None,
            "checks": checks,
        }

    def tree(self) -> dict[str, object]:
        return {
            "domains": [
                {
                    "name": "sales",
                    "metrics": [
                        {"name": n, "dataset": m.dataset, "label": None, "tier": None}
                        for n, m in self.metrics.items()
                    ],
                }
            ],
            "truncated": self.truncated,
            "bridge": None,
            "datasets": [],
            "terms": [],
            "catalog": {"git_sha": SHA, "synced_at": "2026-11-03T00:00:00Z"},
        }

    def client(self) -> ApiClient:
        return ApiClient(ORIGIN)
