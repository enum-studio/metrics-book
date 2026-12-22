from pathlib import Path
from types import SimpleNamespace
from typing import cast

import pytest

from metrics_book_runner import dbt_parse
from metrics_book_runner.context import JobContext
from metrics_book_runner.dbt_parse import PARSE_FILE, KeptParse


def run(
    root: Path,
    git_sha: str = "a" * 40,
    *,
    bench: bool = False,
    adapter: str = "duckdb",
    secrets: tuple[str, ...] = ("s3cret",),
) -> JobContext:
    return cast(
        JobContext,
        SimpleNamespace(
            git_sha=git_sha,
            project=SimpleNamespace(root=root),
            benchmark_environment={} if bench else None,
            warehouse=SimpleNamespace(dbt_target=lambda: {"type": adapter}),
            secret_values=secrets,
        ),
    )


def test_a_build_seeds_only_later_runs_of_its_commit_and_project(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project, other = tmp_path / "project", tmp_path / "other"
    project.mkdir()
    other.mkdir()
    built = tmp_path / "built"
    built.mkdir()
    (built / PARSE_FILE).write_bytes(b"parsed")
    kept = KeptParse()
    assert not kept.seed(run(project), tmp_path / "before")
    kept.keep(run(project), built)

    target = tmp_path / "next" / "target"
    target.parent.mkdir()
    assert kept.seed(run(project), target)
    assert (target / PARSE_FILE).read_bytes() == b"parsed"
    assert (target / PARSE_FILE).stat().st_mode & 0o777 == 0o660
    # Another commit, another project folder and a benchmark start cold.
    assert not kept.seed(run(project, "b" * 40), tmp_path / "commit")
    assert not kept.seed(run(other), tmp_path / "folder")
    assert not kept.seed(run(project, bench=True), tmp_path / "bench")
    assert not kept.seed(run(project, adapter="postgres"), tmp_path / "adapter")
    assert not kept.seed(run(project, secrets=("rotated",)), tmp_path / "secret")
    # A file already where the seed goes: dbt parses cold, the run goes on.
    (tmp_path / "taken").mkdir()
    (tmp_path / "taken" / PARSE_FILE).write_bytes(b"other")
    assert not kept.seed(run(project), tmp_path / "taken")
    assert not (tmp_path / "commit").exists()
    # Another build of the core, or another dbt, starts cold too.
    build = dbt_parse.check_build()
    monkeypatch.setattr(dbt_parse, "check_build", lambda: build + "-other")
    assert not kept.seed(run(project), tmp_path / "core")
    monkeypatch.setattr(dbt_parse, "check_build", lambda: build)
    real = dbt_parse.version
    monkeypatch.setattr(
        dbt_parse,
        "version",
        lambda name: "0.0.0" if name == "dbt-core" else real(name),
    )
    assert not kept.seed(run(project), tmp_path / "dbt")
    monkeypatch.setattr(dbt_parse, "version", real)

    # A benchmark's build keeps nothing; a link where the file was keeps nothing.
    (built / PARSE_FILE).write_bytes(b"bench")
    kept.keep(run(project, bench=True), built)
    assert kept.seed(run(project), tmp_path / "again")
    assert (tmp_path / "again" / PARSE_FILE).read_bytes() == b"parsed"
    (built / PARSE_FILE).unlink()
    (built / PARSE_FILE).symlink_to(tmp_path / "again" / PARSE_FILE)
    kept.keep(run(project), built)
    assert not kept.seed(run(project), tmp_path / "linked")
