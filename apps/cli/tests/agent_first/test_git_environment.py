import os
import subprocess
import sys
from pathlib import Path
from textwrap import dedent

import pytest
from cli_support import Repository, copy_core_checkout
from conventions.conventions_support import run_check
from docker_test_support import GIT_REPOSITORY_ENV
from skills.skills_support import LocalUpstream
from test_rotation_support import full_test, rotation_cases
from upgrade.upgrade_support import commit

from metrics_book.dbt_packages import _GIT_REPOSITORY_VARIABLES


def test_git_repository_environment_matches_git() -> None:
    actual = subprocess.check_output(
        ["git", "rev-parse", "--local-env-vars"], text=True
    ).splitlines()
    assert set(GIT_REPOSITORY_ENV) == {*actual, "GIT_NAMESPACE"}
    assert "GIT_CEILING_DIRECTORIES" not in GIT_REPOSITORY_ENV
    # Without Git on PATH, mb check drops this fixed list from every check.
    assert set(GIT_REPOSITORY_ENV) == _GIT_REPOSITORY_VARIABLES


def test_git_identity_can_set_repository_configuration() -> None:
    count = os.environ.get("GIT_CONFIG_COUNT")
    assert count == "2"
    assert subprocess.check_output(["git", "config", "maintenance.auto"]) == b"false\n"


@pytest.mark.parametrize(
    "helper",
    ["repository", "copy", "conventions", "upstream", "upgrade", "e2e", "rotation"],
)
def test_git_helpers_ignore_inherited_repository(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, repo_root: Path, helper: str
) -> None:
    scratch, source, project = (
        tmp_path / name for name in ("scratch", "source", "project")
    )
    for root in (scratch, source, project):
        root.mkdir()
    victim = Repository(scratch)
    victim.git("config", "user.name", "Scratch owner")
    victim.write("sentinel")
    victim.commit()
    seed = Repository(source)
    seed.write("README.md", "source\n")
    seed.commit()
    before = {
        path.relative_to(scratch): path.read_bytes()
        for path in (scratch / ".git").rglob("*")
        if path.is_file()
    }
    for name, value in {
        "GIT_DIR": scratch / ".git",
        "GIT_WORK_TREE": scratch,
        "GIT_INDEX_FILE": scratch / ".git/index",
        "GIT_COMMON_DIR": scratch / ".git",
        "GIT_OBJECT_DIRECTORY": scratch / ".git/objects",
        "GIT_CONFIG_PARAMETERS": "'core.bare'='true'",
    }.items():
        monkeypatch.setenv(name, str(value))
    if helper == "repository":
        repository = Repository(project)
        repository.write("own")
        repository.commit()
    elif helper == "copy":
        copy_core_checkout(source, project)
        assert (project / "README.md").read_text() == "source\n"
    elif helper == "conventions":
        assert run_check(project).returncode == 0
    elif helper == "upstream":
        LocalUpstream(project).commit("owner/package", {"own": "content"})
    elif helper == "upgrade":
        subprocess.run(
            ["git", "init", "-q"],
            cwd=project,
            env={k: v for k, v in os.environ.items() if k not in GIT_REPOSITORY_ENV},
            check=True,
        )
        commit(project)
    elif helper == "rotation":
        project = source
        # A release run sets MB_TEST_ROTATION=all, which selects every case.
        monkeypatch.delenv("MB_TEST_ROTATION", raising=False)
        monkeypatch.setenv(
            "MB_TEST_ROTATION_BASE", seed.git("rev-parse", "HEAD").strip()
        )
        assert not full_test(["README.md"], root=source)
        assert len(rotation_cases(["a", "b"], 1, ["README.md"], root=source)) == 1
    else:
        monkeypatch.syspath_prepend(str(repo_root / "stack/e2e"))
        from e2e_support import run

        run(["git", "init", "-q"], cwd=project)
    assert {
        path.relative_to(scratch): path.read_bytes()
        for path in (scratch / ".git").rglob("*")
        if path.is_file()
    } == before
    assert (
        project / ("owner/package" if helper == "upstream" else "") / ".git"
    ).is_dir()


@pytest.mark.parametrize("workers", [0, 2])
def test_pytest_clears_git_before_collection_and_until_exit(
    repo_root: Path, tmp_path: Path, workers: int
) -> None:
    victim = tmp_path / "victim.config"
    victim.write_text("[review]\n\tprobe = original\n")
    repository = tmp_path / "inherited"
    clean = {
        key: value for key, value in os.environ.items() if key not in GIT_REPOSITORY_ENV
    }
    subprocess.run(
        ["git", "init", str(repository)], env=clean, check=True, capture_output=True
    )
    inherited = dict(clean)
    inherited.update({name: str(repository / ".git") for name in GIT_REPOSITORY_ENV})
    inherited.update(
        GIT_CONFIG=str(victim),
        GIT_CONFIG_COUNT="1",
        GIT_CONFIG_PARAMETERS="'review.inherited=dirty'",
        GIT_CONFIG_KEY_0="review.inherited",
        GIT_CONFIG_VALUE_0="dirty",
        GIT_IMPLICIT_WORK_TREE="0",
        GIT_NO_REPLACE_OBJECTS="1",
        GIT_WORK_TREE=str(repository),
        GIT_NAMESPACE="inherited",
        GIT_PREFIX="inherited/",
        GIT_REPLACE_REF_BASE="refs/inherited/",
        GIT_CEILING_DIRECTORIES=str(tmp_path),
        GIT_CONFIG_KEY_1="review.stale",
        GIT_CONFIG_VALUE_1="dirty",
    )
    inherited = {
        key: value
        for key, value in inherited.items()
        if not key.startswith(("MB_CLI_RUN_", "PYTEST_XDIST_"))
    }
    inherited["PYTHONPATH"] = os.pathsep.join((str(tmp_path), str(repo_root)))
    (tmp_path / "probe_plugin.py").write_text(
        dedent(f"""\
        import atexit
        import os
        import runpy
        from pathlib import Path
        import pytest
        from docker_test_support import GIT_CONFIG_PAIRS, GIT_REPOSITORY_ENV
        hooks = runpy.run_path({str(repo_root / "conftest.py")!r})
        pytest_configure = hooks["pytest_configure"]
        pytest_configure_node = hooks["pytest_configure_node"]
        def check() -> None:
            present = set(GIT_REPOSITORY_ENV).intersection(set(os.environ))
            present |= set(k for k in os.environ if k.startswith(GIT_CONFIG_PAIRS))
            assert not present, present
        def pytest_sessionfinish(session: pytest.Session) -> None: check()
        def pytest_unconfigure(config: pytest.Config) -> None: check()
        def finish() -> None:
            check()
            worker = os.environ.get("PYTEST_XDIST_WORKER", "")
            Path({str(tmp_path / "finished")!r} + worker).write_text("clean")
        atexit.register(finish)
        """)
    )
    (tmp_path / "test_probe.py").write_text(
        dedent(f"""\
        import os
        import subprocess
        from pathlib import Path
        from probe_plugin import check
        from docker_test_support import GIT_REPOSITORY_ENV
        root = Path({str(tmp_path)!r})
        worker = os.environ.get("PYTEST_XDIST_WORKER", "main")
        project = root / ("project-" + worker)
        clean = {{k:v for k,v in os.environ.items() if k not in GIT_REPOSITORY_ENV}}
        subprocess.run(["git", "init", str(project)], env=clean, check=True,
                       capture_output=True)
        subprocess.run(["git", "-C", str(project), "config", "review.probe", "written"],
                       check=True)
        (root / ("config-written-" + worker)).write_text("written")
        assert Path({str(victim)!r}).read_text() == "[review]\\n\\tprobe = original\\n"
        check()
        assert not any(k.startswith("MB_CLI_RUN_") for k in os.environ)
        ceiling = os.environ.get("GIT_CEILING_DIRECTORIES")
        assert ceiling == {str(tmp_path)!r}
        def test_body() -> None: check()
        """)
    )
    result = subprocess.run(
        [
            sys.executable,
            "-m",
            "pytest",
            "--noconftest",
            "-p",
            "probe_plugin",
            "-c",
            os.devnull,
            f"--rootdir={tmp_path}",
            str(tmp_path / "test_probe.py"),
            "-n",
            str(workers),
            "-q",
        ],
        cwd=tmp_path,
        env=inherited,
        capture_output=True,
        text=True,
        check=False,
        timeout=300,
    )
    assert result.returncode == 0, result.stdout + result.stderr
    assert (tmp_path / "finished").read_text() == "clean"
    if workers:
        assert (tmp_path / "finishedgw0").read_text() == "clean"
        assert (tmp_path / "finishedgw1").read_text() == "clean"
    assert victim.read_text() == "[review]\n\tprobe = original\n"
