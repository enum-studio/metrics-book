import importlib.util
import json
import os
import signal
import subprocess
import sys
import tarfile
import tomllib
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
MIGRATE_REFUSED = "Error: MIGRATOR_DATABASE_URL is not set\n"
BUILT = {"repository": "127.0.0.1:5000/metrics-book-api", "digest": "sha256:ab"}
REFERENCE = f"{BUILT['repository']}@sha256:ab"


def start_with(
    monkeypatch: pytest.MonkeyPatch,
    module,
    outputs: dict[str, tuple[int, str]],
    *,
    pull: int = 0,
    timeout: bool = False,
) -> list[list[str]]:
    calls: list[list[str]] = []

    def docker(argv: list[str], **_: object) -> subprocess.CompletedProcess[str]:
        calls.append(argv)
        if argv[:2] == ["docker", "pull"]:
            return subprocess.CompletedProcess(argv, pull, "", "pull denied")
        if argv[:2] == ["docker", "run"]:
            if timeout:
                raise subprocess.TimeoutExpired(argv, 300, output=b"waiting")
            exit_code, output = outputs[argv[-1]]
            return subprocess.CompletedProcess(argv, exit_code, "", output)
        return subprocess.CompletedProcess(argv, 0, "", "")

    monkeypatch.setattr(module.subprocess, "run", docker)
    return calls


@pytest.mark.parametrize(
    "exit_code,output,failure",
    [
        (1, REFUSED, None),
        (
            1,
            "Error [ERR_PACKAGE_PATH_NOT_EXPORTED]: subpath './waterfall'",
            "load_error",
        ),
        (1, "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'pg'", "load_error"),
        (1, "SyntaxError: Unexpected token 'export'", "load_error"),
        (1, REFUSED + "Error [ERR_MODULE_NOT_FOUND]: Cannot find module", "load_error"),
        # Matched on the error, never the exit code: neither silence nor 0 passes.
        (0, "", "not_refused"),
        (1, "Error: something else\n", "not_refused"),
        # Docker could not start it: not the image's code.
        (125, "Conflict. The container name is already in use", "container"),
    ],
)
def test_the_api_image_must_load_its_code_before_it_refuses_its_settings(
    release_dry_run, monkeypatch: pytest.MonkeyPatch, exit_code, output, failure
) -> None:
    calls = start_with(
        monkeypatch,
        release_dry_run,
        {
            "dist/db/migrate.js": (1, MIGRATE_REFUSED),
            "dist/main.js": (exit_code, output),
        },
    )

    if failure is None:
        found = release_dry_run.check_api_start(BUILT, "linux/amd64")
        assert found["refused_with"] == {
            "dist/db/migrate.js": "Error: MIGRATOR_DATABASE_URL is not set",
            "dist/main.js": "Error: PUBLIC_BASE_URL is not set",
        }
    else:
        with pytest.raises(release_dry_run.DryRunError) as error:
            release_dry_run.check_api_start(BUILT, "linux/amd64")
        assert error.value.result["code"] == release_dry_run.API_START
        assert error.value.result["value"]["failure"] == failure
        assert error.value.result["value"]["entry"] == "dist/main.js"
        assert error.value.result["value"]["timed_out"] is False
    pulled, *started, removed = calls
    assert pulled == [
        "docker",
        "pull",
        "--quiet",
        "--platform",
        "linux/amd64",
        REFERENCE,
    ]
    assert [argv[-1] for argv in started] == ["dist/db/migrate.js", "dist/main.js"]
    for argv in started:
        assert "--network=none" in argv and "-e" not in argv and "--env" not in argv
        assert argv[-3:-1] == ["node", REFERENCE]
    names = [argv[argv.index("--name") + 1] for argv in started]
    assert len(set(names)) == 2 and all(
        name.startswith("mb_dry_run_") for name in names
    )
    assert removed == ["docker", "image", "rm", REFERENCE]


def test_a_migration_that_cannot_load_fails_before_the_server_starts(
    release_dry_run, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls = start_with(
        monkeypatch,
        release_dry_run,
        {"dist/db/migrate.js": (1, "Error [ERR_MODULE_NOT_FOUND]: drizzle-orm")},
    )

    with pytest.raises(release_dry_run.DryRunError) as error:
        release_dry_run.check_api_start(BUILT, "linux/amd64")

    assert error.value.result["value"]["entry"] == "dist/db/migrate.js"
    assert error.value.result["value"]["failure"] == "load_error"
    assert not any(argv[-1] == "dist/main.js" for argv in calls)
    assert calls[-1] == ["docker", "image", "rm", REFERENCE]


@pytest.mark.parametrize("trouble", ["pull", "timed_out"])
def test_a_failed_pull_or_a_hung_entry_is_not_an_import_failure(
    release_dry_run, monkeypatch: pytest.MonkeyPatch, trouble: str
) -> None:
    calls = start_with(
        monkeypatch,
        release_dry_run,
        {},
        pull=1 if trouble == "pull" else 0,
        timeout=trouble == "timed_out",
    )

    with pytest.raises(release_dry_run.DryRunError) as error:
        release_dry_run.check_api_start(BUILT, "linux/amd64")

    value = error.value.result["value"]
    assert value["failure"] == trouble
    assert value["timed_out"] is (trouble == "timed_out")
    if trouble == "timed_out":
        # The hung container is removed by its own name.
        [forced] = [argv for argv in calls if argv[:3] == ["docker", "rm", "-f"]]
        assert forced[3].startswith("mb_dry_run_api_start_")
    assert calls[-1] == ["docker", "image", "rm", REFERENCE]


def test_a_dry_run_gives_back_the_callers_signal_handlers(
    tmp_path: Path, release_dry_run, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(release_dry_run, "STATE", tmp_path / "state")
    monkeypatch.setattr(release_dry_run, "SCANS", tmp_path / "scans")
    monkeypatch.setattr(release_dry_run, "run", lambda argv, **_: "abc123\n")
    monkeypatch.setattr(release_dry_run, "refuse_if_running", lambda: None)
    monkeypatch.setattr(
        release_dry_run, "start_registry", lambda owned: owned.update(registry=True)
    )
    monkeypatch.setattr(
        release_dry_run, "start_builder", lambda work, owned: owned.update(builder=True)
    )
    monkeypatch.setattr(
        release_dry_run,
        "build_image",
        lambda name, *_: {"image": name, "repository": name, "digest": "sha256:ab"},
    )
    for name in ("check_api_start", "check_attestations"):
        monkeypatch.setattr(release_dry_run, name, lambda *_: {})
    monkeypatch.setattr(release_dry_run, "cosign", lambda *_: "")
    monkeypatch.setattr(release_dry_run, "sign_and_verify", lambda *_: {})
    monkeypatch.setattr(release_dry_run, "build_packages", lambda *_: {})
    monkeypatch.setattr(release_dry_run, "npm_packages", lambda *_: [])
    monkeypatch.setattr(release_dry_run, "docs_archive", lambda *_: {})
    monkeypatch.setattr(release_dry_run, "cleanup", lambda *_: [])
    before = {each: signal.getsignal(each) for each in (signal.SIGINT, signal.SIGTERM)}

    assert release_dry_run.dry_run("1.2.3", True, False, [])["ok"] is True

    assert {
        each: signal.getsignal(each) for each in (signal.SIGINT, signal.SIGTERM)
    } == before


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
    monkeypatch.setattr(release_dry_run, "SCANS", tmp_path / "scans")
    monkeypatch.setattr(release_dry_run, "run", lambda argv, **_: "abc123\n")
    monkeypatch.setattr(release_dry_run.subprocess, "run", docker)

    before = signal.getsignal(signal.SIGTERM)
    with pytest.raises(release_dry_run.DryRunError) as error:
        release_dry_run.dry_run("1.2.3", True, False, [])

    assert signal.getsignal(signal.SIGTERM) == before
    assert error.value.result["code"] == release_dry_run.ALREADY_RUNNING
    assert error.value.result["value"] == [taken]
    # Its cleanup removed neither the registry nor the builder.
    assert all(argv[:2] != ["docker", "rm"] for argv in commands)
    assert all(argv[:3] != ["docker", "buildx", "rm"] for argv in commands)


def test_the_builder_whose_cache_is_kept_has_a_limit(
    tmp_path: Path, release_dry_run, monkeypatch: pytest.MonkeyPatch
) -> None:
    limits: list[object] = []

    def run(argv: list[str], **_: object) -> str:
        if argv[:3] == ["docker", "buildx", "create"]:
            config = Path(argv[argv.index("--buildkitd-config") + 1])
            limits.append(tomllib.loads(config.read_text())["worker"]["oci"])
        return '[["driver-type", "io.containerd.snapshotter.v1"]]'

    monkeypatch.setattr(release_dry_run, "run", run)
    release_dry_run.start_builder(tmp_path, {"builder": False})

    assert limits == [{"gc": True, "maxUsedSpace": "20GB"}]


def test_the_image_scan_fetches_its_own_vulnerability_list(
    tmp_path: Path, release_dry_run, monkeypatch: pytest.MonkeyPatch
) -> None:
    scans = tmp_path / "scans"

    def run(argv: list[str], **_: object) -> str:
        if "--metadata-file" in argv:
            Path(argv[argv.index("--metadata-file") + 1]).write_text(
                '{"containerimage.digest": "sha256:ab"}'
            )
        return ""

    def scan(argv: list[str], *, env: dict[str, str], **_: object) -> object:
        assert "metrics_book.checks.image_scan" in argv
        listed = Path(env["RUNNER_TEMP"]) / "mb/trivy/db/metadata.json"
        assert not listed.exists()
        listed.parent.mkdir(parents=True)
        listed.write_text('{"UpdatedAt": "2026-12-23T06:00:00Z"}')
        return subprocess.CompletedProcess(argv, 0, "", "")

    monkeypatch.setattr(release_dry_run, "run", run)
    monkeypatch.setattr(release_dry_run.subprocess, "run", scan)
    monkeypatch.setattr(
        release_dry_run, "docker_json", lambda _: {"digest": "sha256:ab"}
    )
    monkeypatch.setattr(release_dry_run, "registry_bytes", lambda *_: 1)

    built = release_dry_run.build_image(
        "api", "1.2.3", ["linux/amd64"], "abc123", tmp_path, scans
    )

    assert (scans / "mb/trivy/db/metadata.json").exists()
    assert built["vulnerability_list"] == "2026-12-23T06:00:00Z"


def test_a_refused_image_scan_names_what_refuses_it(
    tmp_path: Path, release_dry_run, monkeypatch: pytest.MonkeyPatch
) -> None:
    lines = [
        "Trivy scanned an image",
        json.dumps({"level": "warning", "what": "CVE-1: dpkg -> no fix"}),
        json.dumps({"level": "error", "what": "CVE-2: a library 1.0 -> 1.1"}),
    ]
    monkeypatch.setattr(
        release_dry_run.subprocess,
        "run",
        lambda argv, **_: subprocess.CompletedProcess(argv, 1, "\n".join(lines), ""),
    )

    with pytest.raises(release_dry_run.DryRunError) as error:
        release_dry_run.scan_image("an-image", tmp_path)

    assert error.value.result["code"] == release_dry_run.CHECK_FAILED
    assert error.value.result["field"] == "image_scan"
    assert error.value.result["value"] == ["CVE-2: a library 1.0 -> 1.1"]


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
    monkeypatch.setattr(release_dry_run, "SCANS", tmp_path / "scans")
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

    before = signal.getsignal(signal.SIGINT)
    with pytest.raises(release_dry_run.DryRunError):
        release_dry_run.dry_run("1.2.3", True, False, [])

    assert signal.getsignal(signal.SIGINT) == before
    assert cleaned == [(failing == "builder", False)]


class _Open:
    def close(self) -> None:
        pass


def test_a_stopped_dry_run_cleans_up_and_reports(
    tmp_path: Path, release_dry_run, monkeypatch: pytest.MonkeyPatch, capsys
) -> None:
    monkeypatch.setattr(release_dry_run, "STATE", tmp_path / "state")
    monkeypatch.setattr(release_dry_run, "SCANS", tmp_path / "scans")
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
    removed: list[Path] = []

    def cleanup(registry: bool, builder: bool, paths: list[Path]) -> list[object]:
        cleaned.append((registry, builder))
        removed.extend(paths)
        return []

    monkeypatch.setattr(release_dry_run, "cleanup", cleanup)
    before = signal.getsignal(signal.SIGTERM)

    assert release_dry_run.main(["--version", "1.2.3", "--json"]) == 1

    assert cleaned == [(True, True)]
    [scans] = (tmp_path / "scans").iterdir()
    assert scans in removed
    report = json.loads((tmp_path / "state/report.json").read_text())
    assert report["code"] == release_dry_run.STOPPED
    assert report["value"] == "SIGTERM"
    assert json.loads(capsys.readouterr().out)["code"] == release_dry_run.STOPPED
    assert signal.getsignal(signal.SIGTERM) == before


def test_npm_packages_pack_every_tarball_at_the_release_version(
    tmp_path: Path, release_dry_run
) -> None:
    manifest = release_dry_run.ROOT / "packages/client/package.json"
    version = json.loads(manifest.read_text())["version"]
    packed = release_dry_run.npm_packages(version, tmp_path)
    assert {each["name"]: each["version"] for each in packed} == {
        "@metrics-book/app": version,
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
