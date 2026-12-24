import gzip
import hashlib
import importlib.util
import io
import json
import subprocess
import sys
import tarfile
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[2] / "scripts/release.py"
SPEC = importlib.util.spec_from_file_location("release", SCRIPT)
assert SPEC and SPEC.loader
release = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(release)
SOURCES = (
    "apps/cli/pyproject.toml",
    "apps/cli/src/metrics_book/__init__.py",
    "stack/runner/pyproject.toml",
    "apps/api/package.json",
    "packages/app/package.json",
    "packages/client/package.json",
    "packages/tokens/package.json",
    "examples/ecommerce/stack.yml",
)
ROOT = Path(__file__).resolve().parents[4]


def test_every_version_source_is_tested_and_the_repository_keeps_one_version():
    assert tuple(release.VERSION_SOURCES) == SOURCES
    versions = {path: release.read_version(ROOT, path) for path in SOURCES}
    assert len(set(versions.values())) == 1, versions


class RecordingRunner:
    def __init__(self, previous="", old_format=1, ancestor=True):
        self.previous, self.old_format, self.ancestor = previous, old_format, ancestor
        self.calls = []

    def __call__(self, argv, cwd, *, env=None, stream=False):
        self.calls.append((argv, cwd, env))
        if argv[1] == "describe":
            if not self.previous:
                raise subprocess.CalledProcessError(128, argv)
            return self.previous
        if argv[1] == "show":
            return f"FORMAT = {self.old_format}\n"
        if argv[1] == "merge-base" and not self.ancestor:
            raise subprocess.CalledProcessError(1, argv)
        if argv[1] == "log":
            return "2026-11-01T00:00:00Z"
        if argv[0] == "gh":
            return (Path(__file__).parent / "fixtures/pull_requests.json").read_text()
        return ""


def checkout(root, version="1.2.3"):
    for path in SOURCES:
        content = f'version = "{version}"\n'
        if path.endswith("package.json"):
            content = json.dumps({"version": version}) + "\n"
        elif path.endswith("stack.yml"):
            content = f"core: {version}\n"
        elif path.endswith("__init__.py"):
            content = f'__version__ = "{version}"\n'
        write(root, path, content)
    write(root, release.FORMAT_FILE, "FORMAT = 1\n")
    write(
        root,
        release.CHANGELOG,
        "# Changes\n\n## Unreleased: next\n\nPending.\n\n"
        "## 1.2.3 (2026-10-01)\n\nOld.\n",
    )
    write(root, release.MIGRATIONS, "")
    write(root, release.DOCS_VERSIONS, "[]\n")
    return root


def write(root, path, content):
    file = root / path
    file.parent.mkdir(parents=True, exist_ok=True)
    file.write_text(content)


def snapshot(root):
    return {
        str(p.relative_to(root)): p.read_bytes() for p in root.rglob("*") if p.is_file()
    }


@pytest.mark.parametrize("dry_run", [False, True])
def test_no_unreleased_writes_nothing(tmp_path, capsys, dry_run):
    root = checkout(tmp_path)
    write(root, release.CHANGELOG, "# Changes\n")
    before = snapshot(root)
    assert (
        release.main(
            ["prepare", "2.0.0"] + (["--dry-run"] if dry_run else []),
            root=root,
            run=RecordingRunner(),
        )
        == 1
    )
    assert json.loads(capsys.readouterr().out) == dict(
        ok=False,
        code=release.NO_UNRELEASED_ENTRY,
        field=release.CHANGELOG,
        value=None,
        rule="An Unreleased heading is required.",
        suggestion="Add ## Unreleased.",
    )
    assert snapshot(root) == before


@pytest.mark.parametrize(
    "command,value",
    [("prepare", "v2.0.0"), ("check-tag", "2.0.0"), ("prepare", "2.0.0\n")],
)
def test_invalid_version(tmp_path, command, value, capsys):
    assert (
        release.main([command, value], root=checkout(tmp_path), run=RecordingRunner())
        == 1
    )
    assert json.loads(capsys.readouterr().out)["code"] == release.VERSION_INVALID


@pytest.mark.parametrize("dry_run", [False, True])
def test_prepare(tmp_path, dry_run):
    root, runner = checkout(tmp_path), RecordingRunner()
    before = snapshot(root)
    prs = json.loads(
        (Path(__file__).parent / "fixtures/pull_requests.json").read_text()
    )
    result = release.prepare(
        root, "2.0.0", prs, "2026-11-03", run=runner, dry_run=dry_run
    )
    entry = (
        "## 2.0.0 (2026-11-03)\n\nProject format 1. "
        "To upgrade: `mb upgrade 2.0.0`.\n\n"
        "- New ([#9](https://example.com/9))\n- Old ([#2](https://example.com/2))\n"
    )
    assert result["entry"] == entry
    assert set(result["changed"]) == {*SOURCES, release.CHANGELOG}
    if dry_run:
        assert snapshot(root) == before and runner.calls == []
    else:
        assert [call[0] for call in runner.calls] == [
            ["pnpm", "--filter", "@metrics-book/api", "openapi"],
            ["pnpm", "--filter", "@metrics-book/client", "gen:api"],
            ["uv", "lock"],
            ["uv", "run", "python", "apps/cli/scripts/sync_assets.py"],
            ["uv", "run", "python", "apps/cli/scripts/sync_pypi_readme.py"],
        ]
        assert all(call[1] == root for call in runner.calls)
        assert all("2.0.0" in (root / path).read_text() for path in SOURCES)
        assert (
            (root / release.CHANGELOG).read_text()
            == "# Changes\n\n## Unreleased\n\nNothing yet.\n\n"
            + entry
            + "\n## 1.2.3 (2026-10-01)\n\nOld.\n"
        )


@pytest.mark.parametrize("previous,expected", [("v1.2.3", [9]), ("", [9, 2])])
def test_prepare_discovers_prs(tmp_path, capsys, previous, expected):
    runner = RecordingRunner(previous)
    assert (
        release.main(
            ["prepare", "2.0.0", "--dry-run"], root=checkout(tmp_path), run=runner
        )
        == 0
    )
    result = json.loads(capsys.readouterr().out)
    assert (
        result["ok"] and result["command"] == "prepare" and result["version"] == "2.0.0"
    )
    assert [p["number"] for p in result["pull_requests"]] == expected
    assert result["entry"].startswith(
        f"## 2.0.0 ({release.datetime.now(release.UTC).date()})"
    )
    assert runner.calls[0][0] == [
        "gh",
        "pr",
        "list",
        "--state",
        "merged",
        "--base",
        "main",
        "--limit",
        "1000",
        "--json",
        "number,title,url,mergedAt",
    ]
    assert runner.calls[1][0][-1] == "HEAD"


@pytest.mark.parametrize("path", SOURCES)
def test_tag_version_mismatch(tmp_path, path):
    root = checkout(tmp_path)
    write(root, path, (root / path).read_text().replace("1.2.3", "1.2.2"))
    with pytest.raises(release.RefusedError) as error:
        release.check_tag(root, "v1.2.3", run=RecordingRunner())
    assert error.value.result["code"] == release.VERSION_MISMATCH
    assert error.value.result["field"] == path


@pytest.mark.parametrize("path", SOURCES)
def test_verify_refuses_mismatched_version_before_proofs(tmp_path, capsys, path):
    root, runner = checkout(tmp_path), RecordingRunner()
    write(root, path, (root / path).read_text().replace("1.2.3", "1.2.2"))
    assert release.main(["verify", "1.2.3", "--heavy"], root=root, run=runner) == 1
    result = json.loads(capsys.readouterr().out)
    assert result["code"] == release.VERSION_MISMATCH
    assert result["field"] == path
    assert runner.calls == []


@pytest.mark.parametrize(
    "previous,old,ancestor,version,migration,code",
    [
        ("", 1, True, "1.2.3", "", None),
        ("v1.2.2", 1, True, "1.2.3", "", None),
        ("", 1, False, "1.2.3", "", release.NOT_ON_MAIN),
        ("v1.2.2", 0, True, "1.2.3", "from_format=0", release.FORMAT_NEEDS_MAJOR),
        ("v1.2.2", 0, True, "2.0.0", "", release.FORMAT_NEEDS_MIGRATION),
        ("v1.2.2", 0, True, "2.0.0", "from_format=0", None),
        ("v0.1.3", 0, True, "0.1.4", "from_format=0", release.FORMAT_NEEDS_MAJOR),
        ("v0.1.3", 0, True, "0.2.0", "from_format=0", None),
        ("v0.9.0", 0, True, "1.0.0", "from_format=0", None),
    ],
)
def test_tag_rules(tmp_path, previous, old, ancestor, version, migration, code):
    root, runner = checkout(tmp_path, version), RecordingRunner(previous, old, ancestor)
    write(root, release.CHANGELOG, f"## {version} (2026-11-03)\n\nNotes.\n")
    write(root, release.MIGRATIONS, migration)
    if code:
        with pytest.raises(release.RefusedError) as error:
            release.check_tag(root, f"v{version}", run=runner)
        assert error.value.result["code"] == code
    else:
        assert release.check_tag(root, f"v{version}", run=runner)["ok"]
    assert (
        ["git", "merge-base", "--is-ancestor", "HEAD", "origin/main"],
        root,
        None,
    ) in runner.calls
    if previous and ancestor:
        # The last release is looked for before this commit, then read.
        asked = [argv[-1] for argv, _, _ in runner.calls if argv[0] == "git"]
        assert asked.count("HEAD^") == 1
        reads = [at for at, last in enumerate(asked) if last.startswith(previous)]
        assert reads and asked.index("HEAD^") < min(reads)
    assert all("pytest" not in argv for argv, _, _ in runner.calls)


def test_verify_without_heavy_checks_versions_and_runs_no_suite(tmp_path, capsys):
    runner = RecordingRunner()
    checkout(tmp_path, "2.0.0")
    assert release.main(["verify", "2.0.0"], root=tmp_path, run=runner) == 0
    result = json.loads(capsys.readouterr().out)
    assert result["command"] == "verify" and result["heavy_proofs"] is False
    assert runner.calls == []


@pytest.mark.parametrize("dry_run", [False, True])
def test_verify_runs_heavy_proofs_locally(tmp_path, capsys, monkeypatch, dry_run):
    runner = RecordingRunner()
    if dry_run:
        monkeypatch.syspath_prepend(str(SCRIPT.parent))
        import release_dry_run

        monkeypatch.setattr(release_dry_run, "run", runner)
        release_dry_run.verify_heavy_proofs(tmp_path)
    else:
        checkout(tmp_path, "2.0.0")
        argv = ["verify", "2.0.0", "--heavy"]
        assert release.main(argv, root=tmp_path, run=runner) == 0
        assert json.loads(capsys.readouterr().out)["heavy_proofs"] is True
    ((argv, directory, environment), (e2e, _, e2e_environment)) = runner.calls
    assert argv[:4] == ["uv", "run", "--frozen", "mb"]
    assert argv[4:] == ["check", "--all", "--json"]
    assert e2e[:4] == ["uv", "run", "--frozen", "pytest"]
    assert e2e[4:] == ["stack/e2e", "-q", "-n", "4", "--dist", "loadgroup"]
    assert directory == tmp_path
    program = "import os; print(os.environ.get('MB_TEST_ROTATION', 'absent'))"
    assert [
        subprocess.check_output(
            [sys.executable, "-c", program], env=e, text=True
        ).strip()
        for e in (environment, e2e_environment)
    ] == ["all", "all"]
    assert environment["MB_WARNING_SWEEP"] == "full"
    assert e2e_environment["MB_WARNING_SWEEP"] == "full"
    assert environment["MB_E2E_UPGRADES"] == "full"


@pytest.mark.parametrize("failure", [1, 2])
def test_release_stops_at_the_first_failed_step(tmp_path, failure):
    calls = []

    def failed(argv, cwd, *, env=None, stream=False):
        calls.append(argv)
        if len(calls) >= failure:
            raise subprocess.CalledProcessError(1, argv)
        return ""

    with pytest.raises(subprocess.CalledProcessError):
        release.verify_heavy_proofs(tmp_path, run=failed)
    assert len(calls) == failure


class ChecksRunner:
    """Answers `git rev-parse` and `gh run list` the way release-checks would."""

    def __init__(self, runs, *, gh_output=None):
        self.runs, self.calls = runs, []
        self.gh_output = json.dumps(runs) if gh_output is None else gh_output

    def __call__(self, argv, cwd, *, env=None, stream=False):
        self.calls.append(argv)
        return "abc123\n" if argv[0] == "git" else self.gh_output


GREEN = dict(
    status="completed",
    conclusion="success",
    url="https://x/runs/2",
    headSha="abc123",
    createdAt="2026-12-21T10:00:00Z",
)
EARLIER = dict(GREEN, url="https://x/runs/1", createdAt="2026-12-21T09:00:00Z")
LATER = dict(GREEN, url="https://x/runs/3", createdAt="2026-12-21T11:00:00Z")


@pytest.mark.parametrize(
    "runs,green",
    [
        ([GREEN], True),
        # The newest run on the commit decides, whatever order gh lists them in.
        ([GREEN, dict(EARLIER, conclusion="failure")], True),
        ([dict(EARLIER, conclusion="failure"), GREEN], True),
        ([dict(LATER, conclusion="failure"), GREEN], False),
        ([GREEN, dict(LATER, conclusion="failure")], False),
        ([GREEN, dict(LATER, status="in_progress", conclusion="")], False),
        ([], False),
        ([dict(GREEN, conclusion="failure")], False),
        ([dict(GREEN, status="in_progress", conclusion="")], False),
        ([dict(GREEN, conclusion="cancelled")], False),
        ([dict(GREEN, conclusion="skipped")], False),
        # A run of another commit never counts, even when gh lists it.
        ([dict(GREEN, headSha="def456")], False),
    ],
)
def test_checks_run_needs_the_newest_run_of_this_commit_to_be_green(
    tmp_path, runs, green
):
    root, runner = checkout(tmp_path), ChecksRunner(runs)
    if green:
        result = release.checks_run(root, "1.2.3", run=runner)
        assert (result["commit"], result["url"]) == ("abc123", GREEN["url"])
    else:
        with pytest.raises(release.RefusedError) as error:
            release.checks_run(root, "1.2.3", run=runner)
        assert error.value.result["code"] == release.CHECKS_NOT_GREEN
        assert error.value.result["value"]["commit"] == "abc123"
        assert all(
            r["headSha"] == "abc123" for r in error.value.result["value"]["runs"]
        )
    gh = next(call for call in runner.calls if call[0] == "gh")
    assert gh[gh.index("--commit") + 1] == "abc123"
    assert gh[gh.index("--workflow") + 1] == "release-checks.yml"
    # The repository is named, so GH_REPO in the environment cannot swap it.
    assert gh[gh.index("--repo") + 1] == "enum-studio/metrics-book"
    assert "headSha" in gh[gh.index("--json") + 1]


@pytest.mark.parametrize("answer", ["not json", "{}", '[{"status": "completed"}]'])
def test_checks_run_refuses_an_answer_it_cannot_read_without_a_traceback(
    tmp_path, answer
):
    root = checkout(tmp_path)
    runner = ChecksRunner([], gh_output=answer)
    with pytest.raises(release.RefusedError) as error:
        release.checks_run(root, "1.2.3", run=runner)
    assert error.value.result["code"] == release.CHECKS_NOT_GREEN
    assert "reason" in error.value.result["value"]


def test_checks_run_reports_a_gh_failure_as_a_refusal(tmp_path, capsys):
    root = checkout(tmp_path)

    def failing(argv, cwd, *, env=None, stream=False):
        if argv[0] == "git":
            return "abc123\n"
        raise subprocess.CalledProcessError(1, argv)

    assert release.main(["checks-run", "1.2.3"], root=root, run=failing) == 1
    assert json.loads(capsys.readouterr().out)["ok"] is False


def test_checks_run_is_a_command_and_refuses_a_bad_version(tmp_path, capsys):
    root, runner = checkout(tmp_path), ChecksRunner([GREEN])
    assert release.main(["checks-run", "1.2.3"], root=root, run=runner) == 0
    assert json.loads(capsys.readouterr().out)["command"] == "checks-run"
    assert release.main(["checks-run", "v1.2.3"], root=root, run=runner) == 1
    assert json.loads(capsys.readouterr().out)["code"] == release.VERSION_INVALID


@pytest.mark.parametrize("command", ["check-tag", "notes"])
def test_missing_changelog_entry(tmp_path, command):
    root = checkout(tmp_path, "2.0.0")
    with pytest.raises(release.RefusedError) as error:
        release.check_tag(
            root, "v2.0.0", run=RecordingRunner()
        ) if command == "check-tag" else release.notes(root, "2.0.0")
    assert error.value.result["code"] == release.CHANGELOG_MISSING


def test_notes_link_the_public_docs(tmp_path):
    root = checkout(tmp_path)
    write(
        root,
        release.CHANGELOG,
        "## 2.0.0 (2026-11-03)\n\nSee [the quickstart](/docs/quickstart/) and "
        "[the design](https://github.com/enum-studio/metrics-book).\n",
    )
    assert release.notes(root, "2.0.0").startswith(
        "See [the quickstart](https://metricsbook.io/docs/quickstart/) and "
        "[the design](https://github.com/enum-studio/metrics-book).\n\n"
    )


def test_notes_read_as_a_github_release(tmp_path):
    root = checkout(tmp_path)
    write(
        root,
        release.CHANGELOG,
        "## Unreleased\n\nNothing yet.\n\n"
        "## 2.0.0 (2026-11-03)\n\nA lead that the changelog\nwraps at eighty.\n\n"
        "### Sign-in\n\n- **Password sign-in.** Turn it\n  on in `stack.yml`.\n"
        "  ([#162](https://github.com/enum-studio/metrics-book/pull/162),\n"
        "  [#9](https://github.com/enum-studio/metrics-book/pull/9))\n"
        "  - a nested item\n\n| a |\n| b |\n\n```\nkeep\nthis\n```\n\n"
        "## 1.4.0 (2026-11-01)\n\nOlder.\n",
    )
    body, footer = release.notes(root, "2.0.0").split("\n\n## Install or upgrade\n")
    assert body == (
        "A lead that the changelog wraps at eighty.\n\n### Sign-in\n\n"
        "- **Password sign-in.** Turn it on in `stack.yml`. (#162, #9)\n"
        "  - a nested item\n\n| a |\n| b |\n\n```\nkeep\nthis\n```"
    )
    assert "uv tool install metrics-book==2.0.0" in footer
    assert "Then run `mb upgrade 2.0.0` in each project." in footer
    assert footer.endswith(
        "**Full changelog**: [v1.4.0...v2.0.0]"
        "(https://github.com/enum-studio/metrics-book/compare/v1.4.0...v2.0.0)\n"
    )


def test_first_release_notes_have_no_comparison(tmp_path):
    root = checkout(tmp_path)
    write(root, release.CHANGELOG, "## 2.0.0 (2026-11-03)\n\nFirst.\n")
    assert "Full changelog" not in release.notes(root, "2.0.0")


def test_notes_and_pr_file(tmp_path, capsys):
    root = checkout(tmp_path)
    file = Path(__file__).parent / "fixtures/pull_requests.json"
    assert (
        release.main(
            ["prepare", "2.0.0", "--pull-requests", str(file), "--date", "2026-11-03"],
            root=root,
            run=RecordingRunner(),
        )
        == 0
    )
    capsys.readouterr()
    out = root / "notes.md"
    assert release.main(["notes", "2.0.0", "--out", str(out)], root=root) == 0
    assert out.read_text() == release.notes(root, "2.0.0")
    assert (
        out.read_text().startswith("Project format 1.")
        and "## 2.0.0" not in out.read_text()
    )


def test_docs_archive(tmp_path):
    root, runner = checkout(tmp_path), RecordingRunner()
    write(root, "apps/docs/dist/index.html", "Docs")
    write(root, "apps/docs/dist/z/a.txt", "A")
    write(root, "apps/docs/dist/z.txt", "Z")
    (root / "apps/docs/dist/link").symlink_to("index.html")
    (root / "apps/docs/dist/hard").hardlink_to(root / "apps/docs/dist/index.html")
    result = release.docs_archive(root, "1.2.3", root / "out", run=runner)
    data = Path(result["path"]).read_bytes()
    (root / "apps/docs/dist/index.html").touch()
    assert release.docs_archive(root, "1.2.3", root / "out", run=runner) == result
    assert Path(result["path"]).read_bytes() == data
    assert (
        result["bytes"] == len(data)
        and result["sha256"] == hashlib.sha256(data).hexdigest()
    )
    assert int.from_bytes(data[4:8], "little") == 0
    with tarfile.open(fileobj=io.BytesIO(gzip.decompress(data))) as archive:
        assert archive.getnames() == ["hard", "index.html", "z", "z.txt", "z/a.txt"]
        assert all(
            m.mtime == m.uid == m.gid == 0 and not (m.issym() or m.islnk())
            for m in archive
        )
    assert runner.calls == 2 * [
        (
            ["pnpm", "--filter", "@metrics-book/docs", "build"],
            root,
            {"MB_DOCS_SITE": "1", "MB_DOCS_BASE": "/docs/1.2.3"},
        )
    ]


def test_docs_missing_and_entry(tmp_path):
    root = checkout(tmp_path)
    with pytest.raises(release.RefusedError) as error:
        release.docs_archive(root, "1.2.3", root / "out", run=RecordingRunner())
    assert error.value.result["code"] == release.DOCS_BUILD_MISSING
    release.docs_entry(root, "1.2.3", "a" * 64, "https://example.com/docs.tar.gz")
    text = (root / release.DOCS_VERSIONS).read_text()
    assert (
        text
        == json.dumps(
            [
                dict(
                    version="1.2.3",
                    url="https://example.com/docs.tar.gz",
                    sha256="a" * 64,
                )
            ],
            indent=2,
        )
        + "\n"
    )
    with pytest.raises(release.RefusedError) as error:
        release.docs_entry(root, "1.2.3", "b" * 64, "url")
    assert error.value.result["code"] == release.DUPLICATE_DOCS_ENTRY
    assert (root / release.DOCS_VERSIONS).read_text() == text
    (root / release.DOCS_VERSIONS).unlink()
    with pytest.raises(release.RefusedError) as error:
        release.docs_entry(root, "1.2.3", "a" * 64, "url")
    assert error.value.result["field"] == release.DOCS_VERSIONS


def test_usage(tmp_path, capsys):
    assert release.main(["prepare"], root=tmp_path) == 2
    assert json.loads(capsys.readouterr().out)["ok"] is False


def test_prepare_preflights_every_source(tmp_path):
    root = checkout(tmp_path)
    write(root, SOURCES[-1], "format: 1\n")
    before = snapshot(root)
    with pytest.raises(release.RefusedError):
        release.prepare(root, "2.0.0", [], "2026-11-03", run=RecordingRunner())
    assert snapshot(root) == before


def test_tool_failure_is_a_json_refusal(tmp_path, capsys):
    def failed(argv, cwd, *, env=None, stream=False):
        raise subprocess.CalledProcessError(7, argv, output="tool diagnostics")

    assert (
        release.main(
            ["docs-archive", "1.2.3", "--out", str(tmp_path / "out")],
            root=tmp_path,
            run=failed,
        )
        == 1
    )
    assert json.loads(capsys.readouterr().out) == dict(
        ok=False,
        code="release.tool_failed",
        field="command",
        value=dict(
            argv=["pnpm", "--filter", "@metrics-book/docs", "build"], exit_code=7
        ),
        rule="Release tools must exit 0.",
        suggestion="Fix the tool failure and rerun the release command.",
    )


def test_io_failure_is_a_json_refusal(tmp_path, capsys):
    root = checkout(tmp_path)
    out = root / "missing/notes.md"
    assert release.main(["notes", "1.2.3", "--out", str(out)], root=root) == 1
    assert json.loads(capsys.readouterr().out) == dict(
        ok=False,
        code="release.io_failed",
        field=str(out),
        value=2,
        rule="Release files must be readable and writable.",
        suggestion="Fix the file path or permissions and rerun the release command.",
    )


def test_execute_returns_stdout_and_passes_stderr_through(tmp_path, capfd):
    # A release proof runs for hours; its progress on stderr must reach the log.
    argv = [
        sys.executable,
        "-c",
        "import sys; print('answer'); print('progress', file=sys.stderr)",
    ]
    assert release.execute(argv, tmp_path) == "answer\n"
    assert capfd.readouterr().err == "progress\n"


def test_streamed_proof_output_reaches_stderr_and_stdout_stays_json(
    tmp_path, capfd, monkeypatch
):
    # pytest writes its progress and failure summary to stdout; a streamed
    # proof must show it on stderr and leave stdout to release.py's JSON.
    child = [
        sys.executable,
        "-c",
        "import sys; print('pytest progress'); print('diagnostic', file=sys.stderr)",
    ]
    monkeypatch.setattr(release, "release_proof_environment", lambda: {})
    monkeypatch.setattr(
        release,
        "execute",
        lambda argv, cwd, *, env=None, stream=False, _real=release.execute: _real(
            child, cwd, env=env, stream=stream
        ),
    )
    root = checkout(tmp_path, "2.0.0")
    argv = ["verify", "2.0.0", "--heavy"]
    assert release.main(argv, root=root, run=release.execute) == 0
    captured = capfd.readouterr()
    assert json.loads(captured.out)["command"] == "verify"
    assert captured.err.count("pytest progress") == 2
    assert captured.err.count("diagnostic") == 2


def test_the_current_format_has_a_migration_check_tag_can_find():
    from metrics_book.project import FORMAT
    from metrics_book.upgrade.migrations import MIGRATIONS

    text = (Path(__file__).parents[4] / release.MIGRATIONS).read_text()
    for migration in MIGRATIONS:
        assert f"from_format={migration.from_format}" in text
    if FORMAT > 1:
        assert f"from_format={FORMAT - 1}" in text


class PromiseRunner(RecordingRunner):
    """The last release with this promise.yml, or without one."""

    def __init__(self, promise: str | None):
        super().__init__(previous="v0.9.0")
        self.promise = promise

    def __call__(self, argv, cwd, *, env=None, stream=False):
        if argv[1] == "ls-tree":
            return release.PROMISE_FILE if self.promise is not None else ""
        if argv[1] == "show" and argv[2].endswith(release.PROMISE_FILE):
            return self.promise
        return super().__call__(argv, cwd, env=env, stream=stream)


OLD_PROMISE = """\
classes: [mb-card]
modifiers: [primary]
trend: [area]
attributes: [data-status]
tokens: ["--mb-ink"]
tokens_when_chosen: ["--mb-table-row"]
"""


@pytest.mark.parametrize(
    "old,new,version,gone",
    [
        (None, "classes: []\n", "0.9.1", []),
        (OLD_PROMISE, OLD_PROMISE, "0.9.1", []),
        # Added names, a class that moves between lists and a chosen token that
        # is now always there break nothing.
        (
            OLD_PROMISE,
            "classes: [mb-card, primary, mb-new]\ntrend: [area]\n"
            "attributes: [data-status]\n"
            'tokens: ["--mb-ink", "--mb-table-row"]\n',
            "0.9.1",
            [],
        ),
        (
            OLD_PROMISE,
            "classes: []\nmodifiers: [primary]\ntrend: [area]\n"
            'tokens: []\ntokens_when_chosen: ["--mb-table-row", "--mb-ink"]\n',
            "0.9.1",
            ["--mb-ink", "data-status", "mb-card"],
        ),
        (OLD_PROMISE, None, "0.9.1", None),
        (OLD_PROMISE, None, "0.10.0", []),
        (OLD_PROMISE, "classes: []\n", "1.0.0", []),
    ],
)
def test_a_promised_name_goes_only_with_a_breaking_version(
    tmp_path, old, new, version, gone
):
    root = checkout(tmp_path, version)
    write(root, release.CHANGELOG, f"## {version} (2026-11-03)\n\nNotes.\n")
    if new is not None:
        write(root, release.PROMISE_FILE, new)
    if gone == []:
        assert release.check_tag(root, f"v{version}", run=PromiseRunner(old))["ok"]
        return
    with pytest.raises(release.RefusedError) as refused:
        release.check_tag(root, f"v{version}", run=PromiseRunner(old))
    assert refused.value.result["code"] == release.PROMISE_NEEDS_MAJOR
    if gone is not None:
        assert refused.value.result["value"] == gone
