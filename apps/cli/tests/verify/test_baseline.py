import json
import os
import subprocess
import sys
from dataclasses import asdict
from itertools import pairwise
from pathlib import Path

import pytest
from typer.testing import CliRunner
from verify_support import OLD_RUN, READER, RUN, Api, Clock

from metrics_book.cli import app
from metrics_book.output.refusal import RefusalError
from metrics_book.verify.baseline import (
    Baseline,
    MetricNumbers,
    Point,
    Principal,
    capture,
    read,
    write,
)

JAN = ("2026-01-01", "123.45")


def baseline_of(**metrics: MetricNumbers) -> Baseline:
    return Baseline(
        "https://metrics.example.com",
        "2026-11-01T00:00:00Z",
        "b" * 40,
        READER,
        metrics
        or {
            "sales": MetricNumbers(
                "orders", (Point("2026-01-01", "1.2300"),), "2026-01-01"
            )
        },
    )


def refused(work: object, field: str) -> RefusalError:
    with pytest.raises(RefusalError) as failure:
        assert callable(work)
        work()
    assert failure.value.refusals[0].code == "verify.baseline_unreadable"
    assert failure.value.refusals[0].field == field
    return failure.value


def test_private_exclusive_roundtrip(tmp_path: Path) -> None:
    baseline = baseline_of()
    path = tmp_path / "baseline"
    write(baseline, path)
    assert path.stat().st_mode & 0o777 == 0o600
    assert read(path) == baseline
    refused(lambda: write(baseline, path), "--out")
    link = tmp_path / "link"
    link.symlink_to(path)
    refused(lambda: write(baseline, link), "--out")
    assert read(path) == baseline


@pytest.mark.parametrize(
    "baseline,field",
    [
        (Baseline("o", "t", "b" * 40, READER, {}), "metrics"),
        (
            Baseline(
                "o", "t", "b" * 40, READER, {"sales": MetricNumbers("orders", ())}
            ),
            "points",
        ),
        (
            Baseline(
                "o",
                "t",
                "b" * 40,
                READER,
                {"sales": MetricNumbers("orders", (Point("2026-01-01", "1"),))},
                unanswered=("other",),
            ),
            "unanswered",
        ),
    ],
    ids=["no metrics", "no closed month", "an unanswered metric"],
)
def test_a_baseline_that_compares_nothing_is_refused_both_ways(
    tmp_path: Path, baseline: Baseline, field: str
) -> None:
    refused(lambda: write(baseline, tmp_path / "baseline"), field)
    assert not (tmp_path / "baseline").exists()
    (tmp_path / "forged").write_text(json.dumps(asdict(baseline)))
    (tmp_path / "forged").chmod(0o600)
    refused(lambda: read(tmp_path / "forged"), field)


def good_document() -> dict[str, object]:
    return {
        "version": 1,
        "origin": "o",
        "captured_at": "2026-11-01T00:00:00Z",
        "git_sha": "b" * 40,
        "principal": {"id": "a", "kind": "service_account", "roles": ["viewer"]},
        "metrics": {
            "m": {
                "dataset": "d",
                "period": "12m",
                "window_start": "2026-01-01",
                "window_end": "2026-01-01",
                "points": [{"start": "2026-01-01", "value": "1.5"}],
            }
        },
        "no_series": [],
        "unanswered": [],
    }


def mutated(**changes: object) -> dict[str, object]:
    return {**good_document(), **changes}


@pytest.mark.parametrize(
    "document",
    [
        None,
        {},
        mutated(version=2),
        mutated(version=True),
        mutated(metrics=[]),
        mutated(principal=None),
        mutated(principal={"id": "a", "kind": "service_account", "roles": "viewer"}),
        mutated(no_series="m"),
        mutated(
            metrics={
                "m": {
                    "dataset": "d",
                    "period": "12m",
                    "window_start": "2026-01-01",
                    "points": [{"start": "January", "value": "1"}],
                }
            }
        ),
        mutated(
            metrics={
                "m": {
                    "dataset": "d",
                    "period": "12m",
                    "window_start": "2026-01-01",
                    "points": [{"start": "2026-01-01", "value": "NaN"}],
                }
            }
        ),
        mutated(
            metrics={
                "m": {
                    "dataset": "d",
                    "period": "12m",
                    "window_start": "soon",
                    "points": [{"start": "2026-01-01", "value": "1"}],
                }
            }
        ),
        mutated(served_run_id=""),
        mutated(served_run_id="run-7"),
        mutated(served_run_id=7),
    ],
)
def test_invalid_baseline(tmp_path: Path, document: object) -> None:
    path = tmp_path / "baseline"
    path.write_text(json.dumps(document))
    path.chmod(0o600)
    refused(lambda: read(path), "--baseline")


def test_the_good_document_reads(tmp_path: Path) -> None:
    path = tmp_path / "baseline"
    path.write_text(json.dumps(good_document()))
    path.chmod(0o600)
    assert read(path).principal == Principal("a", "service_account", ("viewer",))


def test_read_refuses_open_modes_and_links(tmp_path: Path) -> None:
    path = tmp_path / "baseline"
    write(baseline_of(), path)
    path.chmod(0o644)
    refused(lambda: read(path), "--baseline")
    path.chmod(0o600)
    link = tmp_path / "link"
    link.symlink_to(path)
    refused(lambda: read(link), "--baseline")
    refused(lambda: read(tmp_path), "--baseline")


def test_read_validates_without_assert(tmp_path: Path) -> None:
    path = tmp_path / "baseline"
    path.write_text(json.dumps(mutated(version=2)))
    path.chmod(0o600)
    code = (
        "import sys\n"
        "from pathlib import Path\n"
        "from metrics_book.verify.baseline import read\n"
        "try:\n"
        "    read(Path(sys.argv[1]))\n"
        "except Exception as error:\n"
        "    print(type(error).__name__)\n"
    )
    done = subprocess.run(
        [sys.executable, "-O", "-c", code, str(path)],
        capture_output=True,
        text=True,
        check=True,
    )
    assert done.stdout.strip() == "RefusalError"


def test_write_refuses_a_linked_or_shared_folder(tmp_path: Path) -> None:
    real = tmp_path / "real"
    real.mkdir()
    linked = tmp_path / "linked"
    linked.symlink_to(real)
    refused(lambda: write(baseline_of(), linked / "baseline"), "--out")
    shared = tmp_path / "shared"
    shared.mkdir()
    shared.chmod(0o777)
    refused(lambda: write(baseline_of(), shared / "baseline"), "--out")
    assert list(real.iterdir()) == [] and list(shared.iterdir()) == []


def git(*arguments: str, cwd: Path) -> None:
    environment = {**os.environ, "GIT_CEILING_DIRECTORIES": str(cwd.parent)}
    subprocess.run(["git", *arguments], cwd=cwd, env=environment, check=True)


def test_write_refuses_a_path_git_would_commit(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("GIT_CEILING_DIRECTORIES", str(tmp_path.parent))
    git("init", "-q", ".", cwd=tmp_path)
    (tmp_path / "data").mkdir()
    (tmp_path / "data/kept.csv").write_text("x")
    git("add", "data/kept.csv", cwd=tmp_path)
    refused(lambda: write(baseline_of(), tmp_path / "data/baseline.json"), "--out")
    refused(lambda: write(baseline_of(), tmp_path / "baseline.json"), "--out")
    (tmp_path / ".gitignore").write_text(".metrics_book/state/\n")
    write(baseline_of(), tmp_path / ".metrics_book/state/verify_baseline.json")


def test_project_gitignore_covers_the_default_path(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book.assets import ASSETS
    from metrics_book.verify.baseline import DEFAULT_PATH

    monkeypatch.setenv("GIT_CEILING_DIRECTORIES", str(tmp_path.parent))
    git("init", "-q", ".", cwd=tmp_path)
    (tmp_path / ".gitignore").write_text((ASSETS / "project/gitignore").read_text())
    git("check-ignore", "-q", "--", str(DEFAULT_PATH), cwd=tmp_path)


def test_capture_reads_closed_months_and_the_window(api: Api) -> None:
    api.add(
        "sales",
        JAN,
        ("2026-02-01", None),
        ("2026-03-01", "7"),
        partial=("2026-04-01",),
    )
    api.hide("hidden")
    result = capture(api.client(), READER)
    assert result.metrics == {
        "sales": MetricNumbers(
            "orders",
            (Point(*JAN), Point("2026-03-01", "7")),
            "2026-01-01",
            "2026-03-01",
        )
    }
    assert result.no_series == ("hidden",)
    assert result.unanswered == ()
    assert result.principal == READER
    assert api.values_parameters == [
        {
            "period": "12m",
            "grain": "month",
            "compare": "none",
            "format": "json",
            "breakdown": "none",
        }
    ]


def test_capture_records_the_served_run_and_it_survives_a_roundtrip(
    api: Api, tmp_path: Path
) -> None:
    api.add("sales", JAN)
    taken = capture(api.client(), READER)
    assert taken.served_run_id == RUN
    write(taken, tmp_path / "baseline")
    assert read(tmp_path / "baseline").served_run_id == RUN


@pytest.mark.parametrize("served", [["A" * 8 + RUN[8:]], [RUN, "A" * 8 + RUN[8:]]])
def test_a_malformed_served_run_is_refused_and_writes_nothing(
    api: Api, tmp_path: Path, served: list[str | None]
) -> None:
    api.add("sales", JAN)
    api.served = served
    out = tmp_path / "baseline.json"
    taken = CliRunner().invoke(app, ["verify-baseline", "--out", str(out), "--json"])
    assert taken.exit_code == 1, taken.output
    refusal = json.loads(taken.stdout)["refusals"][0]
    assert (refusal["code"], refusal["field"]) == (
        "verify.baseline_unreadable",
        "served_run_id",
    )
    assert not out.exists()


def test_a_publish_during_capture_is_refused(api: Api) -> None:
    api.add("sales", JAN)
    api.served = [OLD_RUN, RUN]
    error = refused(lambda: capture(api.client(), READER), "served_run_id")
    assert error.refusals[0].value == f"{OLD_RUN} -> {RUN}"


@pytest.mark.parametrize(
    "periods,expected", [(["3m", "6m"], "6m"), (["3m", "12m", "24m"], "12m")]
)
def test_capture_asks_the_longest_useful_period(
    api: Api, periods: list[str], expected: str
) -> None:
    api.add("sales", JAN, periods=periods)
    capture(api.client(), READER)
    assert api.values_parameters[0]["period"] == expected


def test_a_metric_without_periods_is_unanswered_not_a_crash(api: Api) -> None:
    api.add("sales", JAN, periods=[])
    assert capture(api.client(), READER).unanswered == ("sales",)


def test_capture_starts_one_metric_every_two_seconds_and_says_how_long(
    api: Api, clock: Clock
) -> None:
    for name in "abcd":
        api.add(name, JAN)
    said: list[str] = []
    capture(api.client(), READER, progress=said.append)
    assert clock.sleeps == pytest.approx([2.1, 2.1, 2.1])
    assert "4 metrics" in said[0] and "9 seconds" in said[0]


def test_capture_waits_the_retry_after_the_api_names(api: Api, clock: Clock) -> None:
    api.add("sales", JAN)
    api.refuse_values["sales"] = [(429, "7"), (429, "11")]
    result = capture(api.client(), READER)
    assert clock.sleeps == [7, 11]
    assert result.unanswered == () and "sales" in result.metrics


def test_a_metric_still_limited_when_the_budget_ends_is_unanswered(
    api: Api, clock: Clock
) -> None:
    api.add("sales", JAN)
    api.add("later", JAN)
    # Two metrics are budgeted 2 * 5 + 120 = 130 seconds.
    api.refuse_values["sales"] = [(429, "13")] * 99
    result = capture(api.client(), READER)
    assert result.unanswered == ("sales", "later")
    assert result.metrics == {}
    assert clock() - 1000 == 130
    assert not any(path.endswith("/metrics/later") for path in api.paths)


def test_other_refusals_are_not_retried(api: Api, clock: Clock) -> None:
    api.add("sales", JAN)
    api.refuse_values["sales"] = [(403, None)]
    assert capture(api.client(), READER).unanswered == ("sales",)
    assert clock.sleeps == []


def test_catalog_cap_stops_before_metric_reads(api: Api) -> None:
    for index in range(501):
        api.add(f"m{index}", JAN)
    with pytest.raises(RefusalError) as failure:
        capture(api.client(), READER)
    refusal = failure.value.refusals[0]
    assert (refusal.code, refusal.field, refusal.value) == (
        "verify.baseline_unreadable",
        "metrics",
        501,
    )
    assert not any("/metrics/" in path for path in api.paths)


def test_a_truncated_catalog_is_refused(api: Api) -> None:
    api.add("sales", JAN)
    api.truncated = True
    refused(lambda: capture(api.client(), READER), "metrics")
    assert not any("/metrics/" in path for path in api.paths)


@pytest.mark.parametrize("kind", ["link", "shared"])
def test_write_refuses_redirected_ancestors(tmp_path: Path, kind: str) -> None:
    ancestor = tmp_path / "ancestor"
    if kind == "link":
        real = tmp_path / "real"
        real.mkdir()
        ancestor.symlink_to(real)
    else:
        ancestor.mkdir()
        ancestor.chmod(0o777)
    refused(lambda: write(baseline_of(), ancestor / "new" / "baseline"), "--out")


def test_private_baseline_under_a_sticky_shared_ancestor_is_refused(
    tmp_path: Path,
) -> None:
    ancestor = tmp_path / "shared"
    private = ancestor / "private"
    ancestor.mkdir(mode=0o700)
    private.mkdir(mode=0o700)
    target = private / "baseline"
    baseline = baseline_of()
    write(baseline, target)
    assert read(target) == baseline

    ancestor.chmod(0o1777)
    refused(lambda: read(target), "--baseline")
    new = private / "new"
    refused(lambda: write(baseline, new), "--out")
    assert not new.exists()


def test_write_refuses_nonfinite_numbers(tmp_path: Path) -> None:
    refused(
        lambda: write(
            baseline_of(sales=MetricNumbers("orders", (Point("2026-01-01", "NaN"),))),
            tmp_path / "baseline",
        ),
        "points",
    )


def test_retries_are_paced_as_well_as_successful_metrics(
    api: Api, clock: Clock, monkeypatch: pytest.MonkeyPatch
) -> None:
    api.add("sales", JAN)
    api.refuse_values["sales"] = [(429, "1"), (429, "1")]
    original = api.reply
    starts = []

    def reply(path: str, parameters: dict[str, str]):
        if path.endswith("/values"):
            starts.append(clock())
        return original(path, parameters)

    monkeypatch.setattr(api, "reply", reply)
    capture(api.client(), READER)
    assert all(b - a >= 2.1 - 1e-8 for a, b in pairwise(starts))


def test_capture_uses_one_series_and_never_compares_more_than_twelve_months(
    api: Api,
) -> None:
    api.add("sales", ("2024-01-01", "1"), ("2026-01-01", "2"), periods=["24m"])
    result = capture(api.client(), READER)
    assert api.values_parameters[0]["breakdown"] == "none"
    assert result.metrics["sales"].points == (Point("2026-01-01", "2"),)


def test_read_refuses_a_symlinked_parent(tmp_path: Path) -> None:
    real = tmp_path / "real"
    real.mkdir()
    write(baseline_of(), real / "baseline")
    link = tmp_path / "linked"
    link.symlink_to(real)
    refused(lambda: read(link / "baseline"), "--baseline")


def test_a_git_error_cannot_authorize_a_baseline_path(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    git("init", "-q", ".", cwd=tmp_path)
    monkeypatch.setenv("GIT_CONFIG_COUNT", "1")
    monkeypatch.setenv("GIT_CONFIG_KEY_0", "invalid_key")
    monkeypatch.setenv("GIT_CONFIG_VALUE_0", "test")
    refused(lambda: write(baseline_of(), tmp_path / "baseline"), "--out")


def test_retry_after_cannot_spend_beyond_the_budget(api: Api, clock: Clock) -> None:
    api.add("sales", JAN)
    api.refuse_values["sales"] = [(429, "999")]
    assert capture(api.client(), READER).unanswered == ("sales",)
    assert clock.sleeps == []


@pytest.mark.parametrize("start", ["2026-09-01", "2026-09-01T00:00:00Z"])
def test_baseline_storage_preserves_a_calendar_periods_shape(
    tmp_path: Path, start: str
) -> None:
    baseline = baseline_of(
        sales=MetricNumbers("orders", (Point(start, "1"),), start, start)
    )
    path = tmp_path / "baseline"
    write(baseline, path)
    assert read(path) == baseline


@pytest.mark.parametrize(
    "starts",
    [
        ["2026-02-30"],
        ["2026-09-01T00:00:01Z"],
        ["2026-09-01", "2026-09-01T00:00:00Z"],
    ],
)
def test_invalid_or_duplicate_days_cannot_be_written_or_read(
    tmp_path: Path, starts: list[str]
) -> None:
    baseline = baseline_of(
        sales=MetricNumbers("orders", tuple(Point(start, "1") for start in starts))
    )
    refused(lambda: write(baseline, tmp_path / "baseline"), "sales.points")
    forged = tmp_path / "forged"
    forged.write_text(json.dumps(asdict(baseline)))
    forged.chmod(0o600)
    with pytest.raises(RefusalError) as failure:
        read(forged)
    assert failure.value.refusals[0].code == "verify.baseline_unreadable"
