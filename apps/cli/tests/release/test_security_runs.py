"""release.py security-runs names what did not run and refuses a release on it."""

import importlib.util
import json
import subprocess
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[2] / "scripts/release.py"
SPEC = importlib.util.spec_from_file_location("release_runs", SCRIPT)
assert SPEC and SPEC.loader
release = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(release)

COMMIT = "a" * 40
CHAIN = release.ALWAYS_RUN
RUNNER = "stack/runner/tests/jobs/lineage_security_test.py"
E2E = "stack/e2e/volume_security_test.py"
WEB = "apps/web/src/look_security_test.ts"
SITE = "apps/site/src/logos_security_test.ts"
FILES = sorted([CHAIN, RUNNER, E2E, WEB, SITE])


class Git:
    """The git answers for a release that changed the given files."""

    def __init__(self, changed: dict[str, str], previous: str = "v1.2.2"):
        self.changed, self.previous = changed, previous

    def __call__(self, argv, cwd, *, env=None, stream=False):
        command = argv[1]
        if command == "rev-parse":
            return COMMIT + "\n"
        if command == "ls-files":
            return "\n".join(FILES) + "\n"
        if command == "describe":
            if not self.previous:
                raise subprocess.CalledProcessError(128, argv)
            return self.previous + "\n"
        if "--name-only" in argv:
            return "\n".join(self.changed) + "\n"
        return self.changed[argv[-1]]


def passed(path: str) -> str:
    if path.endswith(".py"):
        return f"[gw0] [ 50%] PASSED {path}::test_one[duckdb]@group "
    relative = path.split("/", 2)[2]
    return f" \x1b[32m\u2713\x1b[39m  parallel  {relative} (3 tests) 12ms"


def proof(
    folder: Path,
    lines: list[str],
    *,
    command: str = "uv run pytest -v",
    sha: str = COMMIT,
    exit_code: int = 0,
    timed_out: bool = False,
) -> Path:
    folder.mkdir()
    (folder / "summary.json").write_text(
        json.dumps(
            dict(sha=sha, command=command, exit_code=exit_code, timed_out=timed_out)
        )
    )
    (folder / "log.txt").write_text("\n".join(lines) + "\n")
    return folder


def refused(git: Git, results: list[Path]) -> dict:
    with pytest.raises(release.RefusedError) as error:
        release.security_runs(Path("."), "1.2.3", results, run=git)
    assert error.value.result["code"] == "release.security_runs_missing"
    return error.value.result["value"]


RUNNER_CHANGE = {"stack/runner/src/load.py": "+x = 1\n"}
NEEDED = sorted([CHAIN, RUNNER, E2E])


def test_with_no_results_every_security_file_is_named():
    value = refused(Git(RUNNER_CHANGE), [])
    assert value["required"] == NEEDED
    assert value["not_run"] == NEEDED
    assert value["not_required_not_run"] == sorted([SITE, WEB])


def test_the_changed_areas_run_green_pass_and_the_rest_are_still_named(tmp_path):
    folder = proof(tmp_path / "one", [passed(path) for path in NEEDED])
    result = release.security_runs(Path("."), "1.2.3", [folder], run=Git(RUNNER_CHANGE))
    assert result["ok"] and result["required"] == 3
    assert result["not_required_not_run"] == sorted([SITE, WEB])


def test_one_missing_file_refuses(tmp_path):
    folder = proof(tmp_path / "one", [passed(CHAIN), passed(RUNNER)])
    assert refused(Git(RUNNER_CHANGE), [folder])["not_run"] == [E2E]


@pytest.mark.parametrize(
    "line",
    [
        f"[gw1] [ 60%] FAILED {E2E}::test_two@group ",
        f"FAILED {E2E}::test_two - AssertionError",
        f"{E2E}::test_two SKIPPED (no docker) [ 60%]",
        f"SKIPPED [1] {E2E}:12: no docker",
        f"ERROR {E2E}",
    ],
)
def test_a_failure_or_a_skip_in_any_run_refuses(tmp_path, line):
    good = proof(tmp_path / "good", [passed(path) for path in NEEDED])
    bad = proof(tmp_path / "bad", [line], exit_code=1)
    assert refused(Git(RUNNER_CHANGE), [good, bad])["failed"] == [E2E]


@pytest.mark.parametrize(
    "line",
    [
        " \u276f  parallel  src/look_security_test.ts (3 tests | 1 failed) 9ms",
        " \u2713  parallel  src/look_security_test.ts (3 tests | 1 skipped) 9ms",
        " \u2713  parallel  src/look_security_test.ts (0 test) 9ms",
        " FAIL  parallel  src/look_security_test.ts [ src/look_security_test.ts ]",
    ],
)
def test_a_vitest_file_that_is_not_clean_refuses(tmp_path, line):
    change = {"apps/web/src/a.ts": "+x\n"}
    lines = [passed(CHAIN), passed(E2E), line]
    value = refused(Git(change), [proof(tmp_path / "one", lines, exit_code=1)])
    assert value["failed"] == [WEB]


@pytest.mark.parametrize(
    "command",
    [
        "uv run pytest -v -k stopped",
        "uv run pytest -v -x",
        "uv run pytest -v --maxfail=1",
        "uv run pytest -v -m not docker",
        f"uv run pytest -v {E2E}::test_one",
    ],
)
def test_part_of_a_file_is_not_the_file(tmp_path, command):
    rest = proof(tmp_path / "rest", [passed(CHAIN), passed(RUNNER)])
    part = proof(tmp_path / "part", [passed(E2E)], command=command)
    assert refused(Git(RUNNER_CHANGE), [rest, part])["partly_run"] == [E2E]


@pytest.mark.parametrize(
    ("other", "reason"),
    [
        ({"sha": "b" * 40}, "another commit"),
        ({"timed_out": True}, "the run did not end"),
        ({"exit_code": 143}, "the run did not end"),
    ],
)
def test_a_run_of_another_commit_or_cut_short_does_not_count(tmp_path, other, reason):
    folder = proof(tmp_path / "one", [passed(path) for path in NEEDED], **other)
    value = refused(Git(RUNNER_CHANGE), [folder])
    assert value["not_run"] == NEEDED
    assert value["ignored_results"] == [dict(results=str(folder), reason=reason)]


@pytest.mark.parametrize(
    ("path", "areas"),
    [
        ("apps/api/src/a.ts", {"apps/api"}),
        ("stack/compose.yml", {"stack/e2e", "stack/tests"}),
        ("packages/client/src/a.ts", {"apps/web"}),
        ("templates/ecommerce/pages/a.yml", {"apps/cli"}),
        ("docs/decisions/release.md", set()),
        ("apps/cli/PYPI.md", set()),
        ("pnpm-lock.yaml", None),
    ],
)
def test_the_area_of_a_changed_file(path, areas):
    assert release.area_of(path) == areas


def test_version_lines_alone_need_no_area_and_a_real_change_does():
    bump = '-version = "1.2.2"\n+version = "1.2.3"\n'
    git = Git({"apps/api/package.json": bump, "stack/runner/pyproject.toml": bump})
    assert release.changed_areas(Path("."), "1.2.3", git) == set()
    git = Git({"apps/api/package.json": bump + '+"zod": "4"\n'})
    assert release.changed_areas(Path("."), "1.2.3", git) == {
        "apps/api",
        "stack/e2e",
        "stack/tests",
    }


def test_a_file_that_belongs_to_no_area_needs_every_security_file():
    value = refused(Git({"uv.lock": '+name = "x"\n'}), [])
    assert value["required"] == FILES


def test_a_repository_with_no_previous_tag_is_refused():
    with pytest.raises(release.RefusedError) as error:
        release.security_runs(Path("."), "1.2.3", [], run=Git({}, previous=""))
    assert error.value.result["code"] == "release.no_previous_tag"


def test_the_command_refuses_with_exit_1_and_names_the_files(capsys):
    git = Git(RUNNER_CHANGE)
    assert release.main(["security-runs", "1.2.3"], root=Path("."), run=git) == 1
    answer = json.loads(capsys.readouterr().out)
    assert answer["value"]["not_run"] == NEEDED
