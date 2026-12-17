import importlib.util
import json
import os
import signal
import subprocess
import sys
import tarfile
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[2] / "scripts/release_dry_run.py"


@pytest.fixture
def release_dry_run(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.syspath_prepend(str(SCRIPT.parent))
    spec = importlib.util.spec_from_file_location("release_dry_run", SCRIPT)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.mark.parametrize(
    "exit_code,output,successful",
    [
        (0, '{"ok": true}', True),
        (1, '{"ok": false}', False),
        (2, '{"ok": false}', False),
        (1, '{"ok": true}', False),
        (0, '{"ok": false}', False),
        (0, "{}", False),
        (0, '{"ok": 1}', False),
        (0, "[]", False),
        (0, "not-json", False),
    ],
)
def test_installed_project_check_must_succeed(
    tmp_path: Path, release_dry_run, exit_code: int, output: str, successful: bool
) -> None:
    executable = tmp_path / "mb"
    executable.write_text(
        f"#!{sys.executable}\n"
        "import sys\n"
        "assert sys.argv[1:] == ['check', '--json']\n"
        f"print({output!r})\n"
        "print('private diagnostic must not escape', file=sys.stderr)\n"
        f"sys.exit({exit_code})\n"
    )
    executable.chmod(0o700)
    if successful:
        assert release_dry_run.check_project(tmp_path, executable) == 0
    else:
        with pytest.raises(release_dry_run.DryRunError) as error:
            release_dry_run.check_project(tmp_path, executable)
        assert error.value.result["code"] == release_dry_run.CHECK_FAILED
        assert error.value.result["field"] == "mb_check"
        assert error.value.result["value"]["exit_code"] == exit_code
        assert "private diagnostic" not in json.dumps(error.value.result)


@pytest.mark.parametrize("heavy", [False, True])
def test_dry_run_runs_the_heavy_proofs_only_when_asked(
    release_dry_run, monkeypatch: pytest.MonkeyPatch, heavy: bool
) -> None:
    proved: list[Path] = []
    monkeypatch.setattr(release_dry_run, "verify_heavy_proofs", proved.append)

    def stop(argv: list[str], **_: object) -> str:
        raise release_dry_run.DryRunError("stop", "command", argv, "", "")

    monkeypatch.setattr(release_dry_run, "run", stop)
    with pytest.raises(release_dry_run.DryRunError) as error:
        release_dry_run.dry_run("1.2.3", True, False, [], heavy=heavy)
    # Building starts at once: the first command is the commit to label.
    assert error.value.result["value"] == ["git", "rev-parse", "HEAD"]
    assert proved == ([release_dry_run.ROOT] if heavy else [])


REFUSED = "Error: PUBLIC_BASE_URL is not set\n    at required (config.js:331:11)\n"


@pytest.mark.parametrize(
    "exit_code,output,passes",
    [
        (1, REFUSED, True),
        (
            1,
            "Error [ERR_PACKAGE_PATH_NOT_EXPORTED]: Package subpath './waterfall'",
            False,
        ),
        (1, "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'pg'", False),
        (1, "SyntaxError: Unexpected token 'export'", False),
        (1, REFUSED + "Error [ERR_MODULE_NOT_FOUND]: Cannot find module", False),
        # Matched on the error, never the exit code: neither silence nor 0 passes.
        (0, "", False),
        (1, "Error: something else\n", False),
    ],
)
def test_the_api_image_must_load_its_code_before_it_refuses_its_settings(
    release_dry_run, monkeypatch: pytest.MonkeyPatch, exit_code, output, passes
) -> None:
    calls: list[list[str]] = []

    def docker(argv: list[str], **_: object) -> subprocess.CompletedProcess[str]:
        calls.append(argv)
        started = argv[:2] == ["docker", "run"]
        return subprocess.CompletedProcess(
            argv, exit_code if started else 0, "", output if started else ""
        )

    monkeypatch.setattr(release_dry_run.subprocess, "run", docker)
    built = {"repository": "127.0.0.1:5000/metrics-book-api", "digest": "sha256:ab"}

    if passes:
        found = release_dry_run.check_api_start(built, "linux/amd64")
        assert found["refused_with"] == "Error: PUBLIC_BASE_URL is not set"
    else:
        with pytest.raises(release_dry_run.DryRunError) as error:
            release_dry_run.check_api_start(built, "linux/amd64")
        assert error.value.result["code"] == release_dry_run.API_START
    started, removed = calls
    assert (
        "--network=none" in started and "-e" not in started and "--env" not in started
    )
    assert started[-3:] == ["node", f"{built['repository']}@sha256:ab", "dist/main.js"]
    assert removed == ["docker", "image", "rm", f"{built['repository']}@sha256:ab"]


@pytest.mark.parametrize("held", ["registry", "builder"])
def test_a_second_dry_run_refuses_and_leaves_the_first_ones_alone(
    tmp_path: Path, release_dry_run, monkeypatch: pytest.MonkeyPatch, held: str
) -> None:
    # Another dry run on the same Docker holds one of the fixed names.
    taken = (
        release_dry_run.REGISTRY_NAME if held == "registry" else release_dry_run.BUILDER
    )
    commands: list[list[str]] = []

    def docker(argv: list[str], **_: object) -> subprocess.CompletedProcess[str]:
        commands.append(argv)
        return subprocess.CompletedProcess(argv, 0 if taken in argv else 1, "", "")

    monkeypatch.setattr(release_dry_run, "STATE", tmp_path / "state")
    monkeypatch.setattr(release_dry_run, "run", lambda argv, **_: "abc123\n")
    monkeypatch.setattr(release_dry_run.subprocess, "run", docker)

    with pytest.raises(release_dry_run.DryRunError) as error:
        release_dry_run.dry_run("1.2.3", True, False, [])

    assert error.value.result["code"] == release_dry_run.ALREADY_RUNNING
    assert error.value.result["value"] == [taken]
    # Its cleanup removed neither the registry nor the builder.
    assert all(argv[:2] != ["docker", "rm"] for argv in commands)
    assert all(argv[:3] != ["docker", "buildx", "rm"] for argv in commands)


@pytest.mark.parametrize("failing", ["registry", "builder"])
def test_a_refused_create_leaves_that_name_to_its_owner(
    tmp_path: Path, release_dry_run, monkeypatch: pytest.MonkeyPatch, failing: str
) -> None:
    def refused(argv: list[str], **_: object) -> str:
        if argv[:2] == ["docker", "run"] and failing == "registry":
            raise release_dry_run.DryRunError("x", "command", argv, "", "")
        if argv[:3] == ["docker", "buildx", "create"] and failing == "builder":
            raise release_dry_run.DryRunError("x", "command", argv, "", "")
        if argv[:2] == ["docker", "info"]:
            return '[["driver-type", "io.containerd.snapshotter.v1"]]'
        return "abc123\n"

    cleaned: list[tuple[bool, bool]] = []
    monkeypatch.setattr(release_dry_run, "STATE", tmp_path / "state")
    monkeypatch.setattr(release_dry_run, "run", refused)
    monkeypatch.setattr(release_dry_run, "refuse_if_running", lambda: None)
    monkeypatch.setattr(
        release_dry_run.urllib.request, "urlopen", lambda *a, **k: _Open()
    )
    monkeypatch.setattr(
        release_dry_run,
        "cleanup",
        lambda registry, builder, paths: cleaned.append((registry, builder)) or [],
    )

    with pytest.raises(release_dry_run.DryRunError):
        release_dry_run.dry_run("1.2.3", True, False, [])

    assert cleaned == [(failing == "builder", False)]


class _Open:
    def close(self) -> None:
        pass


def test_a_stopped_dry_run_cleans_up_and_reports(
    tmp_path: Path, release_dry_run, monkeypatch: pytest.MonkeyPatch, capsys
) -> None:
    monkeypatch.setattr(release_dry_run, "STATE", tmp_path / "state")
    monkeypatch.setattr(release_dry_run, "REPORT", tmp_path / "state/report.json")
    monkeypatch.setattr(release_dry_run, "run", lambda argv, **_: "abc123\n")
    monkeypatch.setattr(release_dry_run, "refuse_if_running", lambda: None)
    monkeypatch.setattr(
        release_dry_run, "start_registry", lambda owned: owned.update(registry=True)
    )
    monkeypatch.setattr(
        release_dry_run, "start_builder", lambda work, owned: owned.update(builder=True)
    )

    def stopped(*_: object) -> dict[str, object]:
        os.kill(os.getpid(), signal.SIGTERM)
        raise AssertionError("SIGTERM did not stop the dry run")

    monkeypatch.setattr(release_dry_run, "build_image", stopped)
    cleaned: list[tuple[bool, bool]] = []

    def cleanup(registry: bool, builder: bool, paths: list[Path]) -> list[object]:
        cleaned.append((registry, builder))
        return []

    monkeypatch.setattr(release_dry_run, "cleanup", cleanup)
    before = signal.getsignal(signal.SIGTERM)

    assert release_dry_run.main(["--version", "1.2.3", "--json"]) == 1

    assert cleaned == [(True, True)]
    report = json.loads((tmp_path / "state/report.json").read_text())
    assert report["code"] == release_dry_run.STOPPED
    assert report["value"] == "SIGTERM"
    assert json.loads(capsys.readouterr().out)["code"] == release_dry_run.STOPPED
    assert signal.getsignal(signal.SIGTERM) == before


def test_npm_packages_pack_both_tarballs_at_the_release_version(
    tmp_path: Path, release_dry_run
) -> None:
    manifest = release_dry_run.ROOT / "packages/client/package.json"
    version = json.loads(manifest.read_text())["version"]
    packed = release_dry_run.npm_packages(version, tmp_path)
    assert {each["name"]: each["version"] for each in packed} == {
        "@metrics-book/client": version,
        "@enum-studio/tokens": version,
    }
    client = next(each for each in packed if each["name"] == "@metrics-book/client")
    assert client["files"] == [
        "LICENSE",
        "README.md",
        "dist/index.d.ts",
        "dist/index.js",
        "dist/openapi.json",
        "dist/refusal-codes.d.ts",
        "dist/refusal-codes.js",
        "dist/schema.d.ts",
        "package.json",
    ]


GOOD_MANIFEST = {
    "name": "@enum-studio/tokens",
    "version": "1.2.3",
    "publishConfig": {"access": "public", "provenance": True},
    "repository": {"directory": "packages/tokens"},
}


def tarball(folder: Path, manifest: dict, extra: str | None = None) -> Path:
    package = folder / "package"
    package.mkdir(parents=True)
    for name in ("LICENSE", "README.md", "a.css", *([extra] if extra else [])):
        (package / name).write_text("x")
    (package / "package.json").write_text(json.dumps(manifest))
    packed = folder / "out.tgz"
    with tarfile.open(packed, "w:gz") as archive:
        archive.add(package, arcname="package")
    return packed


def test_npm_tarball_lists_its_files(tmp_path: Path, release_dry_run) -> None:
    checked = release_dry_run.check_npm_tarball(
        tarball(tmp_path, GOOD_MANIFEST), "packages/tokens", "1.2.3", ("a.css",)
    )
    assert checked["files"] == ["LICENSE", "README.md", "a.css", "package.json"]


@pytest.mark.parametrize(
    "manifest,extra,version,field",
    [
        (GOOD_MANIFEST, "secret.env", "1.2.3", "files"),
        (GOOD_MANIFEST, None, "1.2.4", "version"),
        ({**GOOD_MANIFEST, "private": True}, None, "1.2.3", "manifest"),
        ({**GOOD_MANIFEST, "publishConfig": {}}, None, "1.2.3", "manifest"),
        (
            {**GOOD_MANIFEST, "dependencies": {"x": "workspace:*"}},
            None,
            "1.2.3",
            "manifest",
        ),
        *(
            (
                {**GOOD_MANIFEST, "scripts": {script: "node x.js"}},
                None,
                "1.2.3",
                "install_scripts",
            )
            for script in ("preinstall", "install", "postinstall", "prepare")
        ),
        ({**GOOD_MANIFEST, "engines": {"node": ">=24 <25"}}, None, "1.2.3", "engines"),
    ],
)
def test_npm_tarball_refuses_what_must_not_be_published(
    tmp_path: Path, release_dry_run, manifest, extra, version, field
) -> None:
    with pytest.raises(release_dry_run.DryRunError) as error:
        release_dry_run.check_npm_tarball(
            tarball(tmp_path, manifest, extra), "packages/tokens", version, ("a.css",)
        )
    assert error.value.result["field"] == f"@enum-studio/tokens_{field}"
