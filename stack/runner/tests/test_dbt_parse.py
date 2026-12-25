from importlib.metadata import version
from pathlib import Path
from types import SimpleNamespace
from typing import cast

import pytest

from metrics_book_runner.context import JobContext
from metrics_book_runner.dbt_parse import PARSE_FILE, KeptParse
from metrics_book_runner.new_locks import check_build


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
    assert not KeptParse().seed(run(project), tmp_path / "before")

    def kept() -> KeptParse:
        parse = KeptParse()
        parse.keep(run(project), built)
        return parse

    target = tmp_path / "next" / "target"
    target.parent.mkdir()
    assert kept().seed(run(project), target)
    assert (target / PARSE_FILE).read_bytes() == b"parsed"
    assert (target / PARSE_FILE).stat().st_mode & 0o777 == 0o660

    # Another commit, project folder, adapter or set of secrets starts cold,
    # and the parse is not used again after it.
    for later in (
        run(project, "b" * 40),
        run(other),
        run(project, adapter="bigquery"),
        run(project, secrets=("rotated",)),
    ):
        parse = kept()
        assert not parse.seed(later, tmp_path / "cold")
        assert not parse.seed(run(project), tmp_path / "cold")
    assert not (tmp_path / "cold").exists()
    # A benchmark neither uses it nor ends it.
    parse = kept()
    assert not parse.seed(run(project, bench=True), tmp_path / "bench")
    assert parse.seed(run(project), tmp_path / "after_bench")

    # Another build of the core, or another dbt, starts cold too.
    parse = kept()
    with monkeypatch.context() as patched:
        patched.setattr(
            "metrics_book_runner.dbt_parse.check_build", lambda: check_build() + "x"
        )
        assert not parse.seed(run(project), tmp_path / "core")
    parse = kept()
    with monkeypatch.context() as patched:
        patched.setattr(
            "metrics_book_runner.dbt_parse.version",
            lambda name: "0.0.0" if name == "dbt-core" else version(name),
        )
        assert not parse.seed(run(project), tmp_path / "dbt")

    # A file already where the seed goes: dbt parses cold, the run goes on.
    (tmp_path / "taken").mkdir()
    (tmp_path / "taken" / PARSE_FILE).write_bytes(b"other")
    assert not kept().seed(run(project), tmp_path / "taken")

    # A benchmark's build keeps nothing; a link where the file was keeps nothing.
    parse = kept()
    (built / PARSE_FILE).write_bytes(b"bench")
    parse.keep(run(project, bench=True), built)
    assert parse.seed(run(project), tmp_path / "again")
    assert (tmp_path / "again" / PARSE_FILE).read_bytes() == b"parsed"
    (built / PARSE_FILE).unlink()
    (built / PARSE_FILE).symlink_to(tmp_path / "again" / PARSE_FILE)
    parse.keep(run(project), built)
    assert not parse.seed(run(project), tmp_path / "linked")
