import json
import os
import shlex
import shutil
import subprocess
import sys
from pathlib import Path

import pytest
import testkit
import yaml
from dbt.config.project import package_config_from_data
from dbt.task.deps import _create_sha1_hash
from docker_test_support import GIT_REPOSITORY_ENV

from metrics_book.agent_evals.offline_packages import build_mirrors, verify_mirrors
from metrics_book.dbt_rules.harness import HarnessError


@pytest.mark.parametrize("fails", [False, True])
def test_package_git_discovery_refuses_when_git_is_unavailable(
    tmp_path: Path, fails: bool
) -> None:
    if fails:
        binary = shutil.which("false")
        assert binary is not None
        (tmp_path / "git").symlink_to(binary)
    result = subprocess.run(
        [
            sys.executable,
            "-c",
            """
import json
from metrics_book.dbt_packages import package_git_environment
from metrics_book.output.refusal import RefusalError
try:
    package_git_environment()
except RefusalError as error:
    refusal = error.refusals[0]
    print(json.dumps([refusal.code, refusal.field, refusal.value, refusal.suggestion]))
""",
        ],
        env={**os.environ, "PATH": str(tmp_path)},
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, result.stderr
    code, field, value, suggestion = json.loads(result.stdout)
    assert (code, field, value) == ("project.unusable", "git", "unavailable")
    assert suggestion and "Git" in suggestion
    assert "Traceback" not in result.stderr


def test_package_git_discovery_is_cached_outside_the_checkout(tmp_path: Path) -> None:
    binary = shutil.which("git")
    assert binary is not None
    checkout = tmp_path / "checkout"
    subprocess.run([binary, "init", "-q", str(checkout)], check=True)
    scripts = tmp_path / "bin"
    scripts.mkdir()
    queries = tmp_path / "queries"
    wrapper = scripts / "git"
    wrapper.write_text(
        f"#!/bin/sh\npwd >> {shlex.quote(str(queries))}\n"
        f'exec {shlex.quote(binary)} "$@"\n'
    )
    wrapper.chmod(0o700)
    subprocess.run(
        [
            sys.executable,
            "-c",
            "from metrics_book.dbt_packages import package_git_environment; "
            "package_git_environment(); package_git_environment()",
        ],
        cwd=checkout,
        env={**os.environ, "PATH": str(scripts) + os.pathsep + os.defpath},
        check=True,
        capture_output=True,
    )
    assert queries.read_text().splitlines() == ["/"]


def test_package_git_environment_preserves_transport_settings(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from metrics_book.dbt_packages import package_git_environment

    actual = git(Path.cwd(), "rev-parse", "--local-env-vars").splitlines()
    for name in GIT_REPOSITORY_ENV:
        monkeypatch.setenv(name, "inherited")
    for name in ("GIT_SSL_CAINFO", "GIT_ASKPASS", "GIT_TERMINAL_PROMPT"):
        monkeypatch.setenv(name, "transport")
    environment = package_git_environment()
    assert not set(environment).intersection({*actual, "GIT_NAMESPACE"})
    assert environment["GIT_TERMINAL_PROMPT"] == "0"
    assert environment["GIT_SSL_CAINFO"] == "transport"
    assert environment["GIT_ASKPASS"] == "transport"


def test_locked_package_ignores_global_signing_configuration(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    config = tmp_path / "config"
    config.write_text("[commit]\n\tgpgsign = true\n[gpg]\n\tprogram = false\n")
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", str(config))
    assert (locked_package(tmp_path / "transform") / ".git/HEAD").is_file()


def git(root: Path, *arguments: str, environment: dict[str, str] | None = None) -> str:
    return subprocess.check_output(
        ["git", "-C", str(root), *arguments],
        stdin=subprocess.DEVNULL,
        text=True,
        stderr=subprocess.PIPE,
        env=environment,
    ).strip()


def locked_package(transform: Path) -> Path:
    package = transform / "dbt_packages/helper"
    package.mkdir(parents=True)
    git(package, "init", "-q")
    git(package, "config", "user.name", "Fixture")
    git(package, "config", "user.email", "fixture@example.invalid")
    (package / "dbt_project.yml").write_text("name: helper\nversion: 1.0.0\n")
    git(package, "add", ".")
    environment = dict(
        os.environ, GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1"
    )
    git(package, "commit", "-qm", "Create fixture", environment=environment)
    entry = {
        "git": "https://github.com/metrics-book-eval/helper.git",
        "revision": git(package, "rev-parse", "HEAD"),
    }
    declarations = {"packages": [entry]}
    (transform / "packages.yml").write_text(yaml.safe_dump(declarations))
    (transform / "package-lock.yml").write_text(
        yaml.safe_dump(
            {
                "packages": [{"name": "helper", **entry}],
                "sha1_hash": _create_sha1_hash(
                    package_config_from_data(declarations, declarations).packages
                ),
            }
        )
    )
    return package


@pytest.mark.parametrize("attack", [None, "revision", "package", "object"])
def test_offline_mirrors_bind_packages_to_reviewed_objects(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, attack: str | None
) -> None:
    transform = tmp_path / "transform"
    locked_package(transform)
    lock = yaml.safe_load((transform / "package-lock.yml").read_text())
    mirrors = tmp_path / "mirrors"
    build_mirrors(transform, mirrors)
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", str(mirrors / "config"))
    if attack in ("revision", "package"):
        lock["packages"][0]["revision" if attack == "revision" else "git"] = (
            "a" * 40 if attack == "revision" else "https://example.invalid/unknown.git"
        )
        (transform / "package-lock.yml").write_text(yaml.safe_dump(lock))
    elif attack == "object":
        mirror = mirrors / "helper.git"
        git(mirror, "repack", "-a", "-d")
        (pack,) = (mirror / "objects/pack").glob("*.pack")
        data = bytearray(pack.read_bytes())
        data[len(data) // 2] ^= 1
        pack.chmod(0o600)
        pack.write_bytes(data)
    if attack:
        with pytest.raises(HarnessError, match=r"eval_package_(unavailable|corrupt)"):
            verify_mirrors(transform, mirrors)
        return
    environment = os.environ.copy()
    config = tmp_path / "invalid-config"
    config.write_text("[invalid")
    with monkeypatch.context() as patch:
        patch.setenv("GIT_CONFIG_GLOBAL", str(config))
        verify_mirrors(transform, mirrors, environment=environment)
    clone = tmp_path / "clone"
    git(tmp_path, "clone", "--depth", "1", lock["packages"][0]["git"], str(clone))
    assert git(clone, "rev-parse", "HEAD") == lock["packages"][0]["revision"]
    assert (clone / "dbt_project.yml").read_text() == "name: helper\nversion: 1.0.0\n"
    denied = subprocess.run(
        [
            "git",
            "clone",
            "https://example.invalid/unknown.git",
            str(tmp_path / "denied"),
        ],
        check=False,
        stdin=subprocess.DEVNULL,
        env=os.environ.copy(),
        capture_output=True,
        text=True,
    )
    assert denied.returncode != 0
    assert "transport 'https' not allowed" in denied.stderr


@pytest.mark.parametrize("redirect_git", [False, True])
def test_readonly_checks_reinstall_packages_in_private_state(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, redirect_git: bool
) -> None:
    from metrics_book.dbt_packages import validate_installed
    from metrics_book.dbt_rules.harness import dev_harness

    root = tmp_path / "project"
    testkit.project(root, "offline_test")
    transform = root / "transform"
    package = locked_package(transform)
    mirrors = tmp_path / "mirrors"
    build_mirrors(transform, mirrors)
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", str(mirrors / "config"))
    if redirect_git:
        elsewhere = tmp_path / "elsewhere"
        elsewhere.mkdir()
        git(elsewhere, "init", "-q")
        config = elsewhere / ".git/config"
        before = config.read_bytes()
        monkeypatch.setenv("GIT_DIR", str(elsewhere / ".git"))
        monkeypatch.setenv("GIT_WORK_TREE", str(elsewhere))
        validate_installed(transform)
    (package / "dbt_project.yml").write_text("name: tampered\n")
    (root / "unrelated").write_text("Outside the dbt check inputs.\n")
    transform.chmod(0o500)
    try:
        with dev_harness(transform) as harness:
            assert not (harness.project.parent / "unrelated").exists()
            validate_installed(harness.project)
            assert (
                harness.project / "dbt_packages/helper/dbt_project.yml"
            ).read_text() == "name: helper\nversion: 1.0.0\n"
            harness.dbt("parse")
        if redirect_git:
            assert config.read_bytes() == before
        assert (package / "dbt_project.yml").read_text() == "name: tampered\n"
    finally:
        transform.chmod(0o700)
