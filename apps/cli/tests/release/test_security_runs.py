"""release.py security-runs names what did not run and refuses a release on it."""

import importlib.util
import json
import subprocess
from fnmatch import fnmatch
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
        self.listed = FILES
        # The files of each commit this repository has, as git names them.
        self.trees = {COMMIT: "1" * 40}
        # What git exits with when asked if a commit was made after this one.
        self.after = 1
        self.shallow = "false"

    def __call__(self, argv, cwd, *, env=None, stream=False):
        if argv[0] == "uv":
            return "".join(
                f"{path}::test_one[duckdb]\n{path}::test_two\n"
                for path in argv
                if path.endswith(".py")
            )
        command = argv[1]
        if argv[-1] == "--is-shallow-repository":
            return self.shallow + "\n"
        if argv[1:3] == ["--no-replace-objects", "rev-parse"]:
            commit = argv[-1].removesuffix("^{tree}")
            if commit not in self.trees:
                raise subprocess.CalledProcessError(1, argv)
            return self.trees[commit] + "\n"
        if argv[1:4] == ["--no-replace-objects", "merge-base", "--is-ancestor"]:
            assert argv[4] == COMMIT
            if self.after:
                raise subprocess.CalledProcessError(self.after, argv)
            return ""
        if command == "rev-parse":
            return COMMIT + "\n"
        if command == "ls-files":
            assert argv[2:] == list(release.SECURITY_PATHSPECS)
            return "\n".join(self.listed) + "\n"
        if command == "describe":
            if not self.previous:
                raise subprocess.CalledProcessError(128, argv)
            return self.previous + "\n"
        if "--name-only" in argv:
            return "\n".join(self.changed) + "\n"
        return self.changed[argv[-1]]


def passed(path: str) -> str:
    if path.endswith(".py"):
        return "\n".join(
            f"[gw0] [ 50%] PASSED {path}::{test}@group "
            for test in ("test_one[duckdb]", "test_two")
        )
    relative = path.split("/", 2)[2]
    return f" \x1b[32m\u2713\x1b[39m  parallel  {relative} (3 tests) 12ms"


def proof(
    folder: Path,
    lines: list[str],
    *,
    sha: str = COMMIT,
) -> Path:
    folder.mkdir()
    (folder / "summary.json").write_text(json.dumps(dict(sha=sha)))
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
    bad = proof(tmp_path / "bad", [line])
    assert refused(Git(RUNNER_CHANGE), [good, bad])["failed"] == [E2E]


@pytest.mark.parametrize(
    "line",
    [
        " \u276f  parallel  src/look_security_test.ts (3 tests | 1 failed) 9ms",
        " \u2713  parallel  src/look_security_test.ts (3 tests | 1 skipped) 9ms",
        " \u2713  parallel  src/look_security_test.ts (0 test) 9ms",
        " FAIL  parallel  src/look_security_test.ts [ src/look_security_test.ts ]",
        'This error originated in "src/look_security_test.ts" test file.',
    ],
)
def test_a_vitest_file_that_is_not_clean_refuses(tmp_path, line):
    change = {"apps/web/src/a.ts": "+x\n"}
    lines = [passed(CHAIN), passed(E2E), line]
    value = refused(Git(change), [proof(tmp_path / "one", lines)])
    assert value["failed"] == [WEB]


def one_of_two(path: str) -> str:
    """What -k, -m, a group, a crashed worker or a time limit leaves: less."""
    return f"[gw0] [ 50%] PASSED {path}::test_one[duckdb]@group "


def test_part_of_a_file_is_not_the_file(tmp_path):
    lines = [passed(CHAIN), passed(RUNNER), one_of_two(E2E)]
    value = refused(Git(RUNNER_CHANGE), [proof(tmp_path / "one", lines)])
    assert value["partly_run"] == [E2E] and value["not_run"] == []


def test_two_runs_that_together_pass_every_test_count(tmp_path):
    first = proof(tmp_path / "one", [passed(CHAIN), passed(RUNNER), one_of_two(E2E)])
    other = proof(tmp_path / "two", [f"{E2E}::test_two PASSED [100%]"])
    result = release.security_runs(
        Path("."), "1.2.3", [first, other], run=Git(RUNNER_CHANGE)
    )
    assert result["ok"]


def test_a_run_of_another_commit_does_not_count(tmp_path):
    lines = [passed(path) for path in NEEDED]
    folder = proof(tmp_path / "one", lines, sha="b" * 40)
    git = Git(RUNNER_CHANGE)
    value = refused(git, [folder])
    assert value["not_run"] == NEEDED
    unknown = dict(results=str(folder), reason="a commit unknown here: fetch it")
    assert value["ignored_results"] == [unknown]

    git.trees["b" * 40] = "2" * 40
    value = refused(git, [folder])
    assert value["not_run"] == NEEDED
    assert value["ignored_results"] == [{**unknown, "reason": "another commit"}]


def test_a_run_of_another_commit_with_the_same_files_counts(tmp_path):
    folder = proof(tmp_path / "one", [passed(p) for p in NEEDED], sha="b" * 40)
    git = Git(RUNNER_CHANGE)
    git.trees["b" * 40] = git.trees[COMMIT]
    result = release.security_runs(Path("."), "1.2.3", [folder], run=git)
    assert (result["ok"], result["commit"]) == (True, COMMIT)
    assert result["ignored_results"] == []

    # A failure there counts as much as a pass.
    red = f"[gw0] [ 50%] FAILED {RUNNER}::test_two "
    broken = proof(tmp_path / "two", [red], sha="b" * 40)
    with pytest.raises(release.RefusedError) as error:
        release.security_runs(Path("."), "1.2.3", [folder, broken], run=git)
    assert error.value.result["value"]["failed"] == [RUNNER]


@pytest.mark.parametrize(
    ("answer", "shallow", "reason"),
    [
        (0, "false", "a commit made after this one"),
        (128, "false", "a commit git cannot place"),
        # The history that would show it is not there.
        (1, "true", "a commit git cannot place"),
    ],
)
def test_a_run_of_a_later_commit_with_the_same_files_does_not_count(
    tmp_path, answer, shallow, reason
):
    # `main` holds the change by then, and some tests do less without a change.
    folder = proof(tmp_path / "one", [passed(p) for p in NEEDED], sha="b" * 40)
    git = Git(RUNNER_CHANGE)
    git.trees["b" * 40] = git.trees[COMMIT]
    git.after, git.shallow = answer, shallow
    value = refused(git, [folder])
    assert value["not_run"] == NEEDED
    assert value["ignored_results"] == [dict(results=str(folder), reason=reason)]


def test_one_changed_byte_or_file_mode_makes_it_another_version(tmp_path):
    def git(*arguments: str) -> str:
        return release.execute(
            ["git", "-c", "user.name=t", "-c", "user.email=t@example.com", *arguments],
            tmp_path,
        ).strip()

    def commit() -> str:
        git("add", "--all")
        git("commit", "--quiet", "--allow-empty", "--no-verify", "--message", "x")
        return git("rev-parse", "HEAD")

    git("init", "--quiet")
    script = tmp_path / "run.sh"
    script.write_text("exit 0\n")
    script.chmod(0o644)
    first = commit()
    same = commit()
    assert first != same
    assert release.other_files(tmp_path, first, same, release.execute) is None
    later = release.other_files(tmp_path, same, first, release.execute)
    assert later == "a commit made after this one"
    # A squash merge: the tested commit is on a branch that main never holds.
    squash = git("commit-tree", f"{first}^{{tree}}", "-m", "squash")
    assert squash not in (first, same)
    assert release.other_files(tmp_path, same, squash, release.execute) is None

    script.write_text("exit 1\n")
    byte = commit()
    script.write_text("exit 0\n")
    script.chmod(0o755)
    mode = commit()
    (tmp_path / "notes.md").write_text("")
    script.chmod(0o644)
    added = commit()
    # Git can be told to read one commit as another; the check does not follow.
    git("replace", byte, same)
    assert git("rev-parse", f"{byte}^{{tree}}") == git("rev-parse", f"{same}^{{tree}}")
    for other in (byte, mode, added, "b" * 40):
        assert release.other_files(tmp_path, other, same, release.execute), other


@pytest.mark.parametrize(
    "sha", ["b" * 40, "a" * 40 + "~1", "HEAD", "main", "a" * 12, "", None, 7]
)
def test_a_run_whose_files_differ_or_are_unknown_does_not_count(tmp_path, sha):
    folder = proof(tmp_path / "one", [passed(p) for p in NEEDED], sha=sha)
    git = Git(RUNNER_CHANGE)
    git.trees["b" * 40] = "2" * 40
    # A name can move to other files after the run, so only a full id is asked for.
    names = ("a" * 40 + "~1", "HEAD", "main", "a" * 12, "")
    git.trees |= dict.fromkeys(names, git.trees[COMMIT])
    value = refused(git, [folder])
    assert value["not_run"] == NEEDED
    assert [each["reason"] for each in value["ignored_results"]] == ["another commit"]


@pytest.mark.parametrize(
    "line",
    [
        "2 checks: 2 passed",
        "[gw0] [ 50%] PASSED stack/runner/tests/test_lock.py::test_a ",
    ],
)
def test_a_log_that_names_no_security_test_is_reported(tmp_path, line):
    folder = proof(tmp_path / "one", [line])
    value = refused(Git(RUNNER_CHANGE), [folder])
    assert value["ignored_results"][0]["reason"] == "its log names no security test"


def test_only_test_sources_are_listed_not_their_snapshots():
    names = ["a_security_test.ts", "a_security_test.stack.test.ts"]
    spec = release.SECURITY_PATHSPECS
    assert all(any(fnmatch(n, pattern) for pattern in spec) for n in names)
    assert not any(fnmatch("a_security_test.ts.snap", pattern) for pattern in spec)


@pytest.mark.parametrize(
    ("path", "areas"),
    [
        ("apps/api/src/a.ts", {"apps/api"}),
        ("stack/compose.yml", None),
        ("stack/postgres/init/03_sync_roles.sql", None),
        ("stack/cerbos/config.yaml", None),
        ("stack/testkit/testkit/__init__.py", None),
        ("stack/runner/src/load.py", {"stack/runner"}),
        (".github/workflows/release.yml", None),
        ("apps/cli/src/metrics_book/assets/skills/a/SKILL.md", {"apps/cli"}),
        ("README.md", set()),
        ("packages/client/src/a.ts", {"apps/web"}),
        ("templates/ecommerce/pages/a.yml", {"apps/cli"}),
        ("docs/decisions/release.md", set()),
        ("pnpm-lock.yaml", None),
    ],
)
def test_the_area_of_a_changed_file(path, areas):
    assert release.area_of(path) == areas


def test_version_lines_alone_need_no_area_and_a_real_change_does():
    bump = '-version = "1.2.2"\n+version = "1.2.3"\n'
    git = Git({"apps/api/package.json": bump, "stack/runner/pyproject.toml": bump})
    assert release.changed_areas(Path("."), "1.2.3", git) == set()
    git = Git({"apps/api/package.json": bump + '+"zod": "11.2.30"\n'})
    assert release.changed_areas(Path("."), "1.2.3", git) == {
        "apps/api",
        "stack/e2e",
        "stack/tests",
    }


def test_a_file_that_belongs_to_no_area_needs_every_security_file():
    value = refused(Git({"uv.lock": '+name = "x"\n'}), [])
    assert value["required"] == FILES


PLAIN = "stack/runner/tests/jobs/rollback_test.py"
GATED = "stack/e2e/test_gated.py"
UNBUILT = "apps/site/src/pages/test_ask.py"
SITE_PAGE = "apps/site/src/pages/test_links.py"
HELPER = "stack/runner/src/runner/restore_test.py"


def ids_in(*paths: str) -> str:
    return "".join(f"{p}::test_one[duckdb]\n{p}::test_two\n" for p in paths)


@pytest.fixture
def repository(tmp_path):
    """Five test files and a module that only has a test's name.

    pytest leaves GATED out of its area, and cannot import UNBUILT."""
    for path in (GATED, UNBUILT, HELPER):
        (tmp_path / path).parent.mkdir(parents=True)
        text = "def run(): ..." if path == HELPER else "def test_one(): ..."
        (tmp_path / path).write_text(text + "\n")

    def run(argv, cwd, *, env=None, stream=False):
        if argv[0] == "uv":
            target = argv[-1]
            if target in ("apps/site", UNBUILT):
                listing = ids_in(SITE_PAGE) if target == "apps/site" else ""
                raise subprocess.CalledProcessError(2, argv, output=listing)
            if target == GATED:
                return ids_in(GATED)
            return ids_in(*(p for p in (PLAIN, RUNNER, E2E) if p.startswith(target)))
        if argv[-1] == "--is-shallow-repository":
            return "false\n"
        if argv[1:3] == ["--no-replace-objects", "rev-parse"]:
            # This commit, one with the same files and one with others.
            trees = {COMMIT: "1" * 40, "c" * 40: "1" * 40, "b" * 40: "2" * 40}
            return trees[argv[-1].removesuffix("^{tree}")] + "\n"
        if argv[1:3] == ["--no-replace-objects", "merge-base"]:
            raise subprocess.CalledProcessError(1, argv)
        if argv[1] == "rev-parse":
            return COMMIT + "\n"
        assert argv[2:] == list(release.PYTEST_PATHSPECS)
        return "\n".join([PLAIN, RUNNER, E2E, GATED, UNBUILT, SITE_PAGE, HELPER])

    return tmp_path, run


def test_pytest_runs_names_what_pytest_finds_and_no_run_passed(repository):
    root, run = repository
    folder = proof(root / "one", [passed(RUNNER), one_of_two(E2E)])
    other = proof(root / "two", [passed(PLAIN)], sha="b" * 40)
    empty = proof(root / "three", ["2 checks: 2 passed"])
    result = release.pytest_runs(root, "1.2.3", [folder, other, empty], run=run)
    assert result["ok"] and (result["found"], result["passed"]) == (5, 1)
    assert result["not_run"] == sorted([PLAIN, GATED, SITE_PAGE])
    assert result["partly_run"] == [E2E] and result["failed"] == []
    assert result["not_collected"] == [UNBUILT]
    assert result["ignored_results"] == [
        dict(results=str(other), reason="another commit"),
        dict(results=str(empty), reason="its log names no test found"),
    ]


@pytest.mark.parametrize("path", [PLAIN, GATED, UNBUILT])
def test_pytest_runs_keeps_a_failure_although_a_later_run_passed(repository, path):
    root, run = repository
    bad = proof(root / "bad", [f"FAILED {path}::test_two - AssertionError"])
    files = (PLAIN, RUNNER, E2E, GATED, SITE_PAGE)
    # A commit with the same files counts here too.
    good = proof(root / "good", [passed(p) for p in files], sha="c" * 40)
    result = release.pytest_runs(root, "1.2.3", [bad, good], run=run)
    assert result["failed"] == [path]
    assert result["passed"] == (5 if path == UNBUILT else 4)
    assert result["not_run"] == []


def test_security_runs_stops_when_pytest_cannot_collect(tmp_path):
    folder = proof(tmp_path / "one", [passed(path) for path in NEEDED])
    git = Git(RUNNER_CHANGE)

    def broken(argv, cwd, **options):
        listing = git(argv, cwd, **options)
        if argv[0] == "uv":
            raise subprocess.CalledProcessError(2, argv, output=listing)
        return listing

    with pytest.raises(subprocess.CalledProcessError):
        release.security_runs(Path("."), "1.2.3", [folder], run=broken)


def test_a_repository_with_no_previous_tag_is_refused():
    with pytest.raises(release.RefusedError) as error:
        release.security_runs(Path("."), "1.2.3", [], run=Git({}, previous=""))
    assert error.value.result["code"] == "release.no_previous_tag"


def test_the_command_refuses_with_exit_1_and_names_the_files(capsys):
    git = Git(RUNNER_CHANGE)
    assert release.main(["security-runs", "1.2.3"], root=Path("."), run=git) == 1
    answer = json.loads(capsys.readouterr().out)
    assert answer["value"]["not_run"] == NEEDED
