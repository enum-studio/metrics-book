"""Host launch controls and encrypted folders fail closed before native startup."""

import importlib
import json
import os
import pkgutil
import re
import shutil
import subprocess
import sys
from dataclasses import replace
from fnmatch import fnmatchcase
from pathlib import Path
from types import ModuleType
from typing import Any

import pytest
import yaml
from click.testing import Result
from infisical_security_test import Fake
from infisical_security_test import infisical as infisical
from secrets_support import SOPS_METADATA, Mb, Start, stack_yml
from typer.testing import CliRunner

from metrics_book.checks.project_files import main as check_files
from metrics_book.cli import app
from metrics_book.output.refusal import RefusalError
from metrics_book.project import load_project
from metrics_book.secrets import (
    SecretsError,
    SecretsManifest,
    SecretSpec,
    load_manifest,
)
from metrics_book.secrets.providers import (
    EnvProvider,
    InfisicalProvider,
    SopsProvider,
    _compose_launch_argv,
    check_internal_scope,
    exec_internal_argv,
)

NATIVE = (
    "victoriametrics",
    "vmalert",
    "gatus",
    "postgres_exporter",
    "alertmanager",
    "restore",
)


def assert_refusal(result: Result, field: str, value: str | int) -> None:
    refusal = json.loads(result.stdout)["refusals"][0]
    assert (refusal["field"], refusal["value"]) == (field, value)
    assert refusal["suggestion"] and "mb secrets" in refusal["suggestion"]


def project_check(project: Path, refusal: dict[str, str] | None = None) -> int:
    subprocess.run(["git", "init", "--quiet", str(project)], check=True)
    result = CliRunner().invoke(app, ["check", "--staged", "--json"])
    refusals = json.loads(result.stdout)["refusals"]
    if refusal is None:
        assert refusals[0]["code"] == "secrets.refused"
    else:
        assert any(refusal.items() <= r.items() for r in refusals), refusals
    return result.exit_code


@pytest.fixture(scope="session")
def docker_endpoint() -> str:
    result = subprocess.run(
        ["docker", "context", "inspect", "--format", "{{.Endpoints.docker.Host}}"],
        capture_output=True,
        text=True,
        check=True,
    )
    return result.stdout.strip()


@pytest.mark.parametrize("provider_name", ["env", "sops"])
def test_monitor_group_runs_real_compose_dry_run(
    project: Path,
    repo_root: Path,
    keys_dir: Path,
    provider_name: str,
    docker_endpoint: str,
    native_restore_image: str,
) -> None:
    manifest = load_manifest(project)
    values = {
        s.name: f"synthetic-{s.name}"
        for s in manifest.secrets
        if set(s.used_by) & set(NATIVE)
    }
    environment = {
        "PATH": os.environ["PATH"],
        "HOME": str(project.parent / "home"),
        **dict.fromkeys(
            ("MB_API_IMAGE", "MB_JOBS_IMAGE", "MB_ANFRA_IMAGE", "MB_CERBOS_IMAGE"),
            "unused:test",
        ),
    }
    environment["MB_JOBS_IMAGE"] = native_restore_image
    provider = EnvProvider(values)
    if provider_name == "env":
        environment.update(values)
    else:
        provider = SopsProvider(project, keys_dir / "operator.key")
        for container in NATIVE:
            for secret in manifest.for_container(container):
                provider.set(container, secret.name, values[secret.name])
    config = project / "docker-config"
    plugins = config / "cli-plugins"
    plugins.mkdir(parents=True)
    binary = shutil.which("docker-compose")
    assert binary is not None
    (plugins / "docker-compose").symlink_to(binary)
    environment["DOCKER_HOST"] = docker_endpoint
    environment["DOCKER_CONFIG"] = str(config)
    # Synthetic hostile project inputs must never select the model or services.
    (project / ".env").write_text("COMPOSE_FILE=evil.yml\n")
    (project / "evil.yml").write_text(
        "services: {hostile: {image: hostile.invalid/evil}}\n"
    )
    (project / "compose.yml").write_text(
        "services: {hostile: {image: hostile.invalid/evil}}\n"
    )
    from uuid import uuid4

    from metrics_book.commands.secrets import COMPOSE_ENVIRONMENT
    from metrics_book.monitoring_config import render_monitoring
    from metrics_book.monitoring_paths import RUNTIME
    from metrics_book.secrets.runtime import snapshot

    stack = project / "stack.yml"
    stack.write_text(
        stack.read_text().replace("acme_shop", "host_launch_probe_" + uuid4().hex[:12])
    )
    render_monitoring(project, project / RUNTIME)
    output = ""
    volumes = []
    base = {n: v for n, v in environment.items() if n in COMPOSE_ENVIRONMENT}
    try:
        for container in NATIVE:
            folder = {
                spec.name: provider.reveal(container, spec.name)
                for spec in manifest.for_container(container)
            }
            if container != "restore":
                volume, _ = snapshot(
                    project, load_project(project).stack.name, container
                )
                if volume:
                    volumes.append(volume)
            argv = exec_internal_argv(
                manifest,
                load_project(project),
                container,
                folder,
                project / "native.yml",
                environment=base,
            )
            argv.insert(argv.index("up"), "--dry-run")
            result = subprocess.run(
                argv,
                env=base | folder,
                capture_output=True,
                text=True,
                check=False,
                timeout=120,
            )
            assert result.returncode == 0, result.stderr
            output += result.stdout + result.stderr
    finally:
        for volume in volumes:
            subprocess.run(
                ["docker", "volume", "rm", volume],
                env=base,
                capture_output=True,
                check=True,
                timeout=120,
            )
    assert not re.search(r"-postgres-\d", output)
    assert "hostile" not in output
    for name in NATIVE:
        assert name in output
    assert not any(value in output for value in values.values())
    for container in ("anfra", "serve_init"):
        result = CliRunner().invoke(
            app, ["secrets", "start", "--container", container, "--dry-run", "--json"]
        )
        assert result.exit_code == 1
        assert "Infisical" in result.output


@pytest.mark.parametrize("argv", [[], [""], ["FOO=bar"], ["-S"], ["-i"]])
@pytest.mark.parametrize("provider_name", ["env", "sops", "infisical"])
def test_host_wrapper_refuses_argv_that_env_would_print_or_parse(
    project: Path,
    argv: list[str],
    provider_name: str,
    infisical: Fake,
    mb: Mb,
) -> None:
    import inspect

    from metrics_book.commands.secrets import start

    assert set(inspect.signature(start).parameters) == {
        "container",
        "dry_run",
        "json_output",
    }
    if provider_name != "infisical":
        (project / "stack.yml").write_text(stack_yml(provider_name))
    result = mb(
        "start", "--container", "gatus", *(argv or ["caller-command"]), "--json"
    )
    assert result.exit_code == 2
    assert (
        "No such option" in result.output
        or "unexpected extra argument" in result.output
    )
    assert not infisical.calls()


@pytest.mark.parametrize(
    "name",
    [
        "DOCKER_HOST",
        "COMPOSE_FILE",
        "BUILDKIT_HOST",
        "MB_JOBS_IMAGE",
        "UNREVIEWED_NAME",
    ],
)
def test_project_cannot_extend_native_scope(project: Path, name: str) -> None:
    (project / "secrets.yml").write_text(
        yaml.safe_dump(
            [
                dict(
                    name=name,
                    used_by=["gatus"],
                    description="synthetic declaration",
                    required=False,
                    rotate_days=90,
                )
            ]
        )
    )
    assert check_files([str(project / "secrets.yml")]) == 1
    assert project_check(project) == 1
    core = SecretSpec(name, ("gatus",), "untrusted", False, 90)
    with pytest.raises(SecretsError):
        exec_internal_argv(
            SecretsManifest((core,)),
            load_project(project),
            "gatus",
            {name: "synthetic"},
            project / "model.yml",
        )


@pytest.mark.parametrize(
    "container,name",
    [
        ("gatus", "MONITORING_API_KEY"),
        ("jobs", "MONITORING_API_KEY"),
        ("jobs", "VICTORIAMETRICS_ADMIN_KEY"),
        ("postgres", "POSTGRES_EXPORTER_PASSWORD"),
    ],
)
def test_sops_widening_fails_both_checks_and_launcher(
    project: Path, keys_dir: Path, mb: Mb, container: str, name: str
) -> None:
    path = project / "secrets" / f"{container}.enc.yaml"
    path.write_text(yaml.safe_dump({name: "ENC[synthetic]", "sops": SOPS_METADATA}))
    checked = mb("check", "--json")
    assert checked.exit_code == 1
    document = json.loads(checked.stdout)
    assert {"container": container, "name": name} in document["unknown"] + document[
        "misplaced"
    ]
    assert check_files([str(path)]) == 1
    stored = {
        "code": "secrets.check",
        "field": f"secrets/{container}.enc.yaml.{name}",
        "value": name,
    }
    assert project_check(project, stored) == 1
    provider = SopsProvider(project, keys_dir / "operator.key")
    with pytest.raises(RefusalError, match=r"outside .* manifest"):
        check_internal_scope(
            load_manifest(project),
            container,
            dict.fromkeys(provider.names(container), "synthetic"),
        )


@pytest.mark.parametrize(
    "container,name",
    [
        ("api", "INFISICAL_UNIVERSAL_AUTH_CLIENT_ID"),
        ("postgres", "POSTGRES_EXPORTER_PASSWORD"),
    ],
)
def test_host_held_names_are_not_launch_inputs(
    project: Path, container: str, name: str
) -> None:
    path = project / "secrets" / f"{container}.enc.yaml"
    path.parent.mkdir(exist_ok=True)
    path.write_text(yaml.safe_dump({name: "ENC[synthetic]", "sops": SOPS_METADATA}))
    provider = SopsProvider(project, project / "unused-identity")
    with pytest.raises(RefusalError, match=r"outside .* manifest"):
        check_internal_scope(
            load_manifest(project),
            container,
            dict.fromkeys(provider.names(container), "synthetic"),
        )


def test_sops_entrypoint_refuses_widened_credential_before_exec(
    project: Path, keys_dir: Path, entrypoint: Start
) -> None:
    provider = SopsProvider(project, keys_dir / "operator.key")
    provider.set("jobs", "VICTORIAMETRICS_ADMIN_KEY", "synthetic-admin-credential")
    names = project / "secret_names"
    names.mkdir(exist_ok=True)
    (names / "jobs").write_text("DATABASE_URL\n")
    result = entrypoint(
        "jobs",
        "--",
        "true",
        PROJECT_ROOT=str(project),
        MB_SECRETS_PROVIDER="sops",
        SOPS_AGE_KEY_FILE=str(keys_dir / "jobs.key"),
    )
    assert result.returncode == 1
    assert "outside" in result.stderr
    assert "synthetic-admin-credential" not in result.stdout + result.stderr


def test_existing_project_needs_no_monitor_credentials(
    project: Path, keys_dir: Path, mb: Mb
) -> None:
    manifest = load_manifest(project).applying_to(load_project(project).stack)
    provider = SopsProvider(project, keys_dir / "operator.key")
    for secret in manifest.secrets:
        if (
            secret.required
            and not secret.held_by
            and not set(secret.used_by) & set(NATIVE)
        ):
            for container in secret.used_by:
                provider.set(
                    container, secret.name, f"synthetic-{container}-{secret.name}"
                )
    assert mb("check", "--json").exit_code == 0


def test_sops_init_keeps_native_keys_on_host_and_provisions_no_postgres(
    project: Path, mb: Mb
) -> None:
    result = mb("init", "--json")
    assert result.exit_code == 0
    details = json.loads(result.stdout)
    assert {key["owner"] for key in details["keys"]} == {
        "api",
        "jobs",
        "serve_init",
        "anfra",
        "operator",
    }
    assert {Path(file).stem for file in details["files"]} == {
        f"{name}.enc"
        for name in ("api", "jobs", "serve_init", "anfra", "restore", *NATIVE)
    }
    text = mb("init").stdout
    assert "Native monitors" in text
    assert "never mount" in text
    assert not (project / "secrets/postgres.enc.yaml").exists()


@pytest.mark.parametrize("name", ["DOCKER_HOST", "COMPOSE_FILE", "BUILDKIT_HOST"])
def test_host_control_names_are_refused_on_legacy_containers(
    project: Path, name: str
) -> None:
    (project / "secrets.yml").write_text(
        yaml.safe_dump(
            [
                dict(
                    name=name,
                    used_by=["jobs"],
                    description="synthetic",
                    required=False,
                    rotate_days=90,
                )
            ]
        )
    )
    assert check_files([str(project / "secrets.yml")]) == 1
    assert project_check(project) == 1


@pytest.mark.parametrize("container", NATIVE)
def test_infisical_group_signs_in_once_and_keeps_every_folder_scoped(
    project: Path,
    infisical: Fake,
    launch_probe: Path,
    mb: Mb,
    monkeypatch: pytest.MonkeyPatch,
    container: str,
) -> None:
    manifest = load_manifest(project)
    for selected in NATIVE:
        infisical.hold(
            f"/{selected}",
            **{s.name: "synthetic-monitor" for s in manifest.for_container(selected)},
        )
    monkeypatch.setenv("INFISICAL_UNIVERSAL_AUTH_CLIENT_ID", "synthetic-host")
    monkeypatch.setenv("INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET", "synthetic-identity")
    result = mb("start", "--container", container, "--json")
    assert result.exit_code == 0, result.output
    calls = infisical.calls()
    assert [call["argv"][0] for call in calls] == ["login", "export"]
    paths = [
        call["argv"][call["argv"].index("--path") + 1]
        for call in calls
        if call["argv"][0] == "export"
    ]
    assert paths == [f"/{container}"]
    probe = json.loads(launch_probe.read_text())
    expected = {s.name for s in manifest.for_container(container)}
    assert expected <= set(probe["names"])
    assert not set(probe["names"]) & {
        "INFISICAL_TOKEN",
        "INFISICAL_UNIVERSAL_AUTH_CLIENT_ID",
        "INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET",
    }
    assert "synthetic-monitor" not in result.stdout


@pytest.mark.parametrize(
    "provider,container",
    [
        ("env", "api"),
        ("env", "jobs"),
        ("env", "anfra"),
        ("env", "serve_init"),
        ("infisical", "anfra"),
        ("infisical", "serve_init"),
    ],
)
def test_entrypoints_drop_inherited_host_control_names(
    entrypoint: Start, provider: str, container: str
) -> None:
    result = entrypoint(
        container,
        "--",
        "sh",
        "-c",
        'test -z "${DOCKER_HOST-}${COMPOSE_FILE-}${BUILDKIT_HOST-}"',
        MB_SECRETS_PROVIDER=provider,
        DOCKER_HOST="synthetic",
        COMPOSE_FILE="synthetic",
        BUILDKIT_HOST="synthetic",
    )
    assert result.returncode == 0, result.stderr
    assert result.stdout == ""


@pytest.mark.parametrize(
    "shape", ["indent", "cr", "first_cr", "nel", "first_ls", "no_space"]
)
@pytest.mark.parametrize("stray", ["VICTORIAMETRICS_ADMIN_KEY", "LD_TEST_NAME"])
def test_sops_entrypoint_refuses_noncanonical_yaml(
    project: Path, keys_dir: Path, entrypoint: Start, shape: str, stray: str
) -> None:
    provider = SopsProvider(project, keys_dir / "operator.key")
    provider.set("jobs", "DATABASE_URL", "synthetic-database")
    if shape != "no_space":
        provider.set("jobs", stray, "synthetic-stray")
    path = provider.file("jobs")
    text = path.read_text()
    if shape == "indent":
        text = "\n".join("  " + line for line in text.splitlines()) + "\n"
    elif shape == "no_space":
        text = text.replace("DATABASE_URL: ", "DATABASE_URL:")
    else:
        separator = {"cr": "\r", "first_cr": "\r", "nel": "\x85", "first_ls": "\u2028"}[
            shape
        ]
        text = text.replace("\n", separator, 1 if shape.startswith("first") else -1)
    path.write_bytes(text.encode())
    result = entrypoint(
        "jobs",
        "--",
        "true",
        PROJECT_ROOT=str(project),
        MB_SECRETS_PROVIDER="sops",
        SOPS_AGE_KEY_FILE=str(keys_dir / "jobs.key"),
    )
    assert result.returncode == 1
    reason = (
        "outside container manifest"
        if shape in ("indent", "no_space")
        else "bytes sops does not write"
    )
    assert reason in result.stderr
    assert "synthetic-stray" not in result.stdout + result.stderr


def test_sops_entrypoint_accepts_canonical_multiline_and_historic_proxy(
    project: Path, keys_dir: Path, entrypoint: Start
) -> None:
    provider = SopsProvider(project, keys_dir / "operator.key")
    provider.set("jobs", "DATABASE_URL", "synthetic\nmultiline")
    provider.set("jobs", "HTTP_PROXY", "synthetic-proxy")
    result = entrypoint(
        "jobs",
        "--",
        "sh",
        "-c",
        'test -n "$DATABASE_URL" && test -z "${HTTP_PROXY-}"',
        PROJECT_ROOT=str(project),
        MB_SECRETS_PROVIDER="sops",
        SOPS_AGE_KEY_FILE=str(keys_dir / "jobs.key"),
    )
    assert result.returncode == 0, result.stderr


@pytest.mark.parametrize("provider_name", ["sops", "infisical"])
@pytest.mark.parametrize("container", NATIVE)
def test_group_refuses_stray_in_every_native_folder(
    project: Path,
    keys_dir: Path,
    infisical: Fake,
    provider_name: str,
    container: str,
    mb: Mb,
    launch_probe: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    if provider_name == "sops":
        provider = SopsProvider(project, keys_dir / "operator.key")
        provider.set(container, "UNDECLARED_NAME", "synthetic-stray")
        with pytest.raises(RefusalError, match=r"outside .* manifest"):
            check_internal_scope(
                load_manifest(project),
                container,
                dict.fromkeys(provider.names(container), "synthetic"),
            )
    else:
        monkeypatch.setenv("INFISICAL_UNIVERSAL_AUTH_CLIENT_ID", "synthetic-host")
        monkeypatch.setenv(
            "INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET", "synthetic-identity"
        )
        infisical.hold(f"/{container}", UNDECLARED_NAME="synthetic-stray")
        result = mb("start", "--container", container, "--json")
        assert result.exit_code == 1
        assert "outside its manifest" in result.output
        assert not launch_probe.exists()


@pytest.mark.parametrize(
    "bad_root",
    [[], ["FOO=bar"], ["-S"], ["-i"], ["env"], ["printenv"], ["sh", "-c", "env"]],
)
@pytest.mark.parametrize("provider_name", ["env", "sops", "infisical"])
def test_group_accepts_no_caller_command(
    project: Path, infisical: Fake, provider_name: str, bad_root: list[str]
) -> None:
    with pytest.raises(SecretsError, match="project root"):
        _compose_launch_argv(bad_root, NATIVE)


def test_unknown_sops_name_explains_both_repairs(
    project: Path, keys_dir: Path, mb: Mb
) -> None:
    provider = SopsProvider(project, keys_dir / "operator.key")
    provider.set("jobs", "UNDECLARED_NAME", "synthetic-stray")
    result = mb("check", "--json")
    assert result.exit_code == 1
    refusal = next(
        r for r in json.loads(result.stdout)["refusals"] if r["field"] == "unknown"
    )
    assert refusal["suggestion"] == (
        "Remove undeclared names: for sops, ask a person to run mb secrets "
        "remove <name> --container <container>; for Infisical, ask a person to "
        "delete them from the container's Infisical folder."
    )


@pytest.mark.parametrize("provider_name", ["sops", "infisical"])
def test_native_shared_name_must_match_across_folders(
    project: Path, keys_dir: Path, mb: Mb, infisical: Fake, provider_name: str
) -> None:
    if provider_name == "sops":
        (project / "stack.yml").write_text(stack_yml("sops"))
        provider = SopsProvider(project, keys_dir / "operator.key")
        provider.set("victoriametrics", "VICTORIAMETRICS_PASSWORD", "synthetic-one")
        provider.set("vmalert", "VICTORIAMETRICS_PASSWORD", "synthetic-two")
    else:
        infisical.hold("/victoriametrics", VICTORIAMETRICS_PASSWORD="synthetic-one")
        infisical.hold("/vmalert", VICTORIAMETRICS_PASSWORD="synthetic-two")
    result = mb("check", "--json")
    assert result.exit_code == 1
    assert json.loads(result.stdout)["mismatched"] == [
        {
            "name": "VICTORIAMETRICS_PASSWORD",
            "containers": ["victoriametrics", "vmalert"],
        }
    ]


@pytest.fixture
def launch_probe(project: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    from metrics_book.monitoring_config import render_monitoring
    from metrics_book.monitoring_paths import RUNTIME

    render_monitoring(project, project / RUNTIME)
    directory = project / "launch-bin"
    directory.mkdir()
    output = project / "launch-probe.json"
    script = directory / "docker"
    script.write_text(
        f"#!{sys.executable}\nimport json, os, sys\nfrom pathlib import Path\n"
        'if sys.argv[1] != "compose":\n'
        f"    with Path({str(output.with_suffix('.runtime'))!r}).open('a') as log:\n"
        "        log.write(json.dumps({'argv':sys.argv[1:], 'input':sys.stdin.read(),"
        " 'names':sorted(os.environ)}) + '\\n')\n"
        f"    volumes = Path({str(output.with_suffix('.volumes'))!r})\n"
        "    if sys.argv[1:3] == ['volume', 'ls'] and volumes.exists():\n"
        "        print(volumes.read_text())\n"
        f"    used = Path({str(output.with_suffix('.used'))!r})\n"
        "    if sys.argv[1] == 'ps' and used.exists():\n"
        "        if sys.argv[-1] == 'volume=' + used.read_text():\n"
        "            print('synthetic-container')\n"
        f"    cleanupfail = Path({str(output.with_suffix('.cleanupfail'))!r})\n"
        "    if sys.argv[1:3] == ['volume', 'rm'] and cleanupfail.exists():\n"
        "        sys.exit(1)\n"
        f"    metadata = Path({str(output.with_suffix('.metadata'))!r})\n"
        f"    created = Path({str(output.with_suffix('.created'))!r})\n"
        "    if sys.argv[1:3] == ['volume', 'create']: created.touch()\n"
        "    if sys.argv[1:3] == ['volume', 'inspect']:\n"
        "        if metadata.exists(): print(metadata.read_text())\n"
        '        elif created.exists(): print(\'{"Driver":"local","Options":null}\')\n'
        "        else: sys.exit(1)\n"
        "    sys.exit(0)\n"
        'if "ps" in sys.argv:\n'
        f"    Path({str(output.with_suffix('.ps'))!r}).write_text("
        "json.dumps(sorted(os.environ)))\n"
        f"    status = Path({str(output.with_suffix('.init'))!r})\n"
        "    if status.exists():\n"
        "        sys.stdout.buffer.write(status.read_bytes()); sys.exit(0)\n"
        '    print("exited 0 " + os.environ.get("MB_JOBS_IMAGE", ""))\n'
        "    sys.exit(0)\n"
        f"Path({str(output)!r}).write_text(json.dumps("
        "{'argv':sys.argv[1:], 'names': sorted(os.environ),"
        " 'model': Path(sys.argv[sys.argv.index('--file') + 1]).read_text()}))\n"
    )
    script.chmod(0o755)
    monkeypatch.setenv("PATH", str(directory) + os.pathsep + os.environ["PATH"])
    monkeypatch.setenv("BACKUP_PATH", str(project.parent / "backups"))
    return output


def test_sops_group_passes_all_native_credentials_to_fixed_launch(
    project: Path,
    keys_dir: Path,
    launch_probe: Path,
    infisical: Fake,
    mb: Mb,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    manifest = load_manifest(project)
    provider = SopsProvider(project, keys_dir / "operator.key")
    expected = {s.name for c in NATIVE for s in manifest.for_container(c)}
    assert sum(len(manifest.for_container(c)) for c in NATIVE) == 13
    monkeypatch.setenv("INFISICAL_UNIVERSAL_AUTH_CLIENT_ID", "synthetic-host")
    monkeypatch.setenv("INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET", "synthetic-identity")
    seen = set()
    for container in NATIVE:
        values = {
            s.name: f"synthetic-{s.name}" for s in manifest.for_container(container)
        }
        for name, value in values.items():
            provider.set(container, name, value)
        infisical.hold(f"/{container}", **values)
        result = mb("start", "--container", container, "--json")
        assert result.exit_code == 0, result.output
        probe = json.loads(launch_probe.read_text())
        seen.update(set(probe["names"]) & expected)
        assert set(values) <= set(probe["names"])
        assert str(provider.file(container)) not in " ".join(probe["argv"])
        assert probe["argv"][:5] == [
            "compose",
            "--env-file",
            "/dev/null",
            "--project-directory",
            str(project.resolve()),
        ]
        model = yaml.safe_load(probe["model"])
        assert set(model["services"]) == {container}
        assert (
            Path(probe["argv"][probe["argv"].index("--file") + 1]).name
            == "internal.yml"
        )
        from metrics_book.monitoring_paths import RUNTIME
        from metrics_book.secrets.providers import internal_model

        volume = model.get("volumes", {}).get("monitoring_runtime", {}).get("name")
        assert model == internal_model(container, project / RUNTIME, volume)
        assert probe["argv"][-4:] == ["up", "--detach", "--no-deps", container]
        assert "synthetic-" not in result.stdout
        assert json.loads(result.stdout)["refusals"] == []
    assert seen == expected


PROJECT_PROBES = sorted(
    set(
        [
            "BUILDX_CONFIG",
            "COMPOSE",
            "CREDENTIALS_DIRECTORY",
            "DOCKER",
            "DOCKERCLI_X",
            "XDG_CONFIG_HOME",
            "XDG_RUNTIME_DIR",
            "INFISICAL_TOKEN",
            "INFISICAL_API_URL",
            "SOPS_AGE_KEY_FILE",
            "MB_JOBS_IMAGE",
            "MB_ALERT_SMARTHOST",
            # Neither is in compose.yml: the runner sets one for its own child,
            # and the operator the other in a Compose override.
            "DBT_ENGINE_WARN_ERROR",
            "MB_ALERT_PREVIEW_QUERY_MULTIPLE",
            "MB_APP_TOKENS_PER_MINUTE",
            "MB_APP_GUEST_TOKENS_PER_MINUTE",
            "MB_RECORD_READS_PER_MINUTE",
            "MB_APP_READS_PER_MINUTE",
            "MB_APP_READ_KEYS",
            "MB_APP_READ_ROWS",
            "MB_ASSISTANT_TOOLS",
            "MB_ASSISTANT_REQUESTS",
            "MB_ASSISTANT_WRITES",
            "MB_APP_SERVER_READS_PER_MINUTE",
            "MB_APP_WORK_PER_MINUTE",
            "MB_APP_OPEN_WORK",
            "MB_APP_MESSAGES_PER_DAY",
            "MB_APP_MESSAGES_PER_DAY_TOTAL",
            "MB_DEMO_PAGE_READS",
            "MB_WAREHOUSE_PIPELINE_ENGINE",
            "LOAD__DELETE_COMPLETED_JOBS",
            "TMPDIR",
        ]
    )
    | set(
        re.findall(
            r"\$\{([A-Z][A-Z0-9_]*)",
            (Path(__file__).resolve().parents[4] / "stack/compose.yml").read_text(),
        )
    )
)


@pytest.mark.parametrize("container", ["jobs", "anfra"])
@pytest.mark.parametrize("name", PROJECT_PROBES)
def test_project_control_names_have_structured_refusal(
    project: Path, name: str, container: str
) -> None:
    (project / "secrets.yml").write_text(
        yaml.safe_dump(
            [
                dict(
                    name=name,
                    used_by=[container],
                    description="synthetic",
                    required=False,
                    rotate_days=90,
                )
            ]
        )
    )
    subprocess.run(["git", "init", "--quiet", str(project)], check=True)
    result = CliRunner().invoke(app, ["check", "--staged", "--json"])
    assert result.exit_code == 1
    refusal = json.loads(result.stdout)["refusals"][0]
    assert refusal["code"] == "secrets.refused"
    assert refusal["field"] == "secrets.yml[0].name"
    from metrics_book.secrets.manifest import RESERVED_NAMES

    hidden = any(fnmatchcase(name, pattern) for pattern in RESERVED_NAMES)
    assert refusal["value"] == (None if hidden else name)
    assert "reserved pattern" in refusal["rule"]
    assert (
        refusal["suggestion"]
        == "Remove this entry; core settings belong in the operator's service "
        "environment in a Compose override outside the project, never project "
        "secrets.yml."
    )


def test_every_compose_interpolation_is_reserved_for_projects(repo_root: Path) -> None:
    from test_core_secrets import NOT_SECRETS, settings_of

    from metrics_book.secrets.manifest import (
        CORE_MANIFEST,
        PROJECT_RESERVED_NAMES,
        WAREHOUSE_DBT_SECRETS,
        read_entries,
    )
    from metrics_book_runner import warehouses
    from metrics_book_runner.context import (
        BASE_STEP_ENVIRONMENT,
        STEP_ENVIRONMENT_NAMES,
    )
    from metrics_book_runner.lane_environment import PUBLIC

    # What a lane and a step pass on as they found it.
    names = {*NOT_SECRETS, *PUBLIC, *BASE_STEP_ENVIRONMENT}
    for source in ("stack/compose.yml", "apps/cli/src/metrics_book/assets/compose.yml"):
        text = (repo_root / source).read_text()
        names.update(re.findall(r"\$\{([A-Z][A-Z0-9_]*)", text))
        for service in yaml.safe_load(text)["services"].values():
            names.update(service.get("environment", {}))
    for source in (
        "stack/secrets/with_secrets.sh",
        "stack/monitoring/node-exporter-entrypoint.sh",
        "stack/monitoring/alertmanager-entrypoint.sh",
    ):
        names.update(
            re.findall(r"\$\{?([A-Z][A-Z0-9_]*)", (repo_root / source).read_text())
        )
    for source in ("apps/api/Dockerfile", "stack/runner/Dockerfile"):
        names.update(
            re.findall(
                r"(?m)^(?:ENV\s+|\s+)([A-Z][A-Z0-9_]*)=",
                (repo_root / source).read_text(),
            )
        )
    for source in (repo_root / "stack/runner/src").rglob("*.py"):
        names.update(
            re.findall(r'\benvironment\["([A-Z][A-Z0-9_]*)"\]', source.read_text())
        )
    # One of each way the code reads a setting besides naming it in place.
    for folder, expected in (
        ("apps/api/src", {"MB_DEMO_PAGE_READS"}),
        ("stack/runner/src", {"MB_WAREHOUSE_PIPELINE_ID", "EXTRACT__WORKERS"}),
    ):
        read = settings_of(repo_root, folder)
        assert expected <= read
        names.update(read)
    # A name a warehouse passes its own step replaces any value the project set,
    # so every one of them, in every warehouse and step kind, must be reserved.
    core = read_entries(CORE_MANIFEST, core=True)
    declared = {secret.name for secret in core}
    for step_names in STEP_ENVIRONMENT_NAMES.values():
        names.update(step_names)
    for module in pkgutil.iter_modules(warehouses.__path__):
        if module.name in warehouses.SUPPORT_MODULES:
            continue
        policy = importlib.import_module(f"{warehouses.__name__}.{module.name}")
        for kind in STEP_ENVIRONMENT_NAMES:
            names.update(policy.child_environment(kind, declared).supplied)
    assert {
        "DBT_ENV_SECRET_SNOWFLAKE_PRIVATE_KEY",
        "MB_RUN_ID",
        "MB_RUN_PROFILES_DIR",
        "DBT_SEND_ANONYMOUS_USAGE_STATS",
        "DLT_DATA_DIR",
    } <= names
    # Core credentials stay supplied through core.yml, never project declarations.
    patterns = (
        *PROJECT_RESERVED_NAMES,
        *WAREHOUSE_DBT_SECRETS,
        *(s.name for s in core),
    )
    assert names
    assert not {n for n in names if not any(fnmatchcase(n, p) for p in patterns)}


def test_a_project_cannot_declare_what_the_restore_sandbox_starts_with(
    repo_root: Path, tmp_path: Path
) -> None:
    from metrics_book.secrets.manifest import read_entries

    # A bare name in compose takes its value from where compose runs, so a project
    # holding that name would choose the sandbox's first-start password.
    service = yaml.safe_load((repo_root / "stack/compose.yml").read_text())["services"][
        "restore_sandbox"
    ]
    names = {name for name, value in service["environment"].items() if value is None}
    assert "RESTORE_OWNER_PASSWORD" in names
    for name in names:
        path = tmp_path / "secrets.yml"
        path.write_text(
            yaml.safe_dump(
                [
                    dict(
                        name=name,
                        used_by=["jobs"],
                        description="synthetic",
                        required=False,
                        rotate_days=90,
                    )
                ]
            )
        )
        with pytest.raises(SecretsError, match="reserved pattern"):
            read_entries(path)


@pytest.mark.parametrize("provider_name", ["env", "sops", "infisical"])
@pytest.mark.parametrize("container", NATIVE)
def test_group_refuses_project_manifest_names_for_each_native(
    project: Path, infisical: Fake, provider_name: str, container: str
) -> None:
    manifest = SecretsManifest(
        (SecretSpec("MB_JOBS_IMAGE", (container,), "untrusted", False, 90),)
    )
    with pytest.raises(SecretsError, match="only core"):
        check_internal_scope(manifest, container, {})
    with pytest.raises(SecretsError, match="only core"):
        exec_internal_argv(
            manifest, load_project(project), container, {}, project / "model.yml"
        )


@pytest.mark.parametrize("container", ["postgres", "restore_sandbox"])
@pytest.mark.parametrize("provider_name", ["env", "sops", "infisical"])
def test_private_wrapper_refuses_postgres_even_without_values(
    project: Path,
    infisical: Fake,
    provider_name: str,
    container: str,
    mb: Mb,
) -> None:
    result = mb("start", "--container", container, "--json")
    assert result.exit_code == 2
    assert "Invalid value" in result.output
    assert not infisical.calls()


@pytest.mark.parametrize("name", ["NODE_OPTIONS", "LD_PRELOAD", "INFISICAL_TOKEN"])
def test_core_cannot_declare_a_reserved_process_input(
    tmp_path: Path, name: str
) -> None:
    from metrics_book.secrets.manifest import read_entries

    path = tmp_path / "synthetic-core.yml"
    path.write_text(
        yaml.safe_dump(
            [
                dict(
                    name=name,
                    used_by=["api"],
                    description="synthetic",
                    required=False,
                    rotate_days=90,
                )
            ]
        )
    )
    with pytest.raises(SecretsError, match="reserved pattern"):
        read_entries(path, core=True)


@pytest.mark.parametrize("after_check", [False, True])
@pytest.mark.parametrize("container", ["anfra", "serve_init", *NATIVE])
@pytest.mark.parametrize(
    "name", ["MB_ANFRA_IMAGE", "MB_JOBS_IMAGE", "DOCKER_HOST", "COMPOSE_FILE"]
)
def test_internal_infisical_scope_refuses_launcher_controls(
    project: Path,
    infisical: Fake,
    mb: Mb,
    launch_probe: Path,
    container: str,
    name: str,
    after_check: bool,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    if after_check:
        assert {"container": container, "name": name} not in json.loads(
            mb("check", "--json").stdout
        )["unknown"]
    monkeypatch.setenv("INFISICAL_UNIVERSAL_AUTH_CLIENT_ID", "synthetic-host")
    monkeypatch.setenv("INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET", "synthetic-identity")
    infisical.hold(f"/{container}", **{name: "synthetic-hostile-control"})
    checked = mb("check", "--json")
    document = json.loads(checked.stdout)
    assert checked.exit_code == 1
    assert {"container": container, "name": name} in document["unknown"]
    refusal = next(r for r in document["refusals"] if r["field"] == "unknown")
    assert refusal["code"] == "secrets.check"
    assert refusal["value"] == 1
    assert refusal["rule"]
    assert "Infisical folder" in refusal["suggestion"]
    started = mb("start", "--container", container, "--json")
    assert started.exit_code == 1
    assert "outside its manifest" in started.output
    refusal = json.loads(started.stdout)["refusals"][0]
    assert refusal["field"] == f"{container}.unknown"
    assert refusal["value"] == 1
    assert "mb secrets check" in refusal["suggestion"]
    assert not launch_probe.exists()
    assert [c["argv"][0] for c in infisical.calls()][-2:] == ["login", "export"]
    assert not any(c["argv"][0] == "run" for c in infisical.calls())
    assert "synthetic-hostile-control" not in checked.output + started.output


@pytest.mark.parametrize(
    "container,name",
    [
        # anfra and serve_init are given no secret: they hold no login at all.
        ("anfra", None),
        ("serve_init", None),
        ("gatus", "GATUS_TOKEN"),
        ("victoriametrics", "MONITORING_API_KEY"),
        ("vmalert", "VICTORIAMETRICS_PASSWORD"),
        ("postgres_exporter", "DATA_SOURCE_NAME"),
        ("alertmanager", "ALERT_WEBHOOK_URL"),
        ("restore", "BACKUP_AGE_IDENTITY"),
    ],
)
@pytest.mark.parametrize(
    "rotated_name", ["DOCKER_HOST", "COMPOSE_FILE", "MB_JOBS_IMAGE"]
)
def test_internal_launch_is_fixed_and_scoped(
    project: Path,
    infisical: Fake,
    mb: Mb,
    launch_probe: Path,
    monkeypatch: pytest.MonkeyPatch,
    container: str,
    name: str | None,
    rotated_name: str,
) -> None:
    if container == "restore":
        for setting in (
            "BACKUP_URI",
            "RESTORE_DISK_FLOOR_BYTES",
            "RESTORE_DATA_CEILING_BYTES",
            "RESTORE_TIMEOUT_SECONDS",
        ):
            monkeypatch.setenv(setting, "synthetic-public-setting")
    monkeypatch.setenv("MB_JOBS_IMAGE", "synthetic:init")
    given = {name} if name else set()
    infisical.hold(f"/{container}", **dict.fromkeys(given, "synthetic-reader"))
    infisical.hold(
        "/jobs",
        SOURCES__EXAMPLE__API_KEY="synthetic-jobs-only",
        WAREHOUSE_BIGQUERY_CREDENTIALS_JSON="synthetic-jobs-only",
    )
    monkeypatch.setenv("INFISICAL_UNIVERSAL_AUTH_CLIENT_ID", "synthetic-host")
    monkeypatch.setenv("INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET", "synthetic-identity")
    for ambient in (
        "COMPOSE_FILE",
        "COMPOSE_ENV_FILES",
        "COMPOSE_PROFILES",
        "HTTP_PROXY",
        "PGPASSWORD",
        "WAREHOUSE_BIGQUERY_CREDENTIALS_JSON",
        "WAREHOUSE_SNOWFLAKE_PRIVATE_KEY",
    ):
        monkeypatch.setenv(ambient, "synthetic-ambient")
    monkeypatch.setenv("INFISICAL_TOKEN", "synthetic-ambient-token")
    monkeypatch.setenv("FAKE_INFISICAL_ROTATE", "1")
    monkeypatch.setenv("FAKE_INFISICAL_ROTATE_NAME", rotated_name)
    monkeypatch.setenv("UNDECLARED_AMBIENT", "synthetic-ambient")
    started = mb("start", "--container", container, "--json")
    assert started.exit_code == 0, started.output
    calls = infisical.calls()
    assert [c["argv"][0] for c in calls] == ["login", "export"]
    assert "INFISICAL_TOKEN" not in calls[0]["environment"]
    assert not any(
        n.startswith("INFISICAL_UNIVERSAL_AUTH_") for n in calls[1]["environment"]
    )
    if container in NATIVE[:-1] and container != "postgres_exporter":
        operations = [
            json.loads(line)
            for line in launch_probe.with_suffix(".runtime").read_text().splitlines()
        ]
        assert [op["argv"][0] for op in operations] == [
            "volume",
            "volume",
            "volume",
            "run",
            "volume",
        ]
        helper = operations[3]
        assert helper["argv"][helper["argv"].index("--network") + 1] == "none"
        assert {
            "--read-only",
            "--cap-drop=ALL",
            "--security-opt=no-new-privileges",
            "--memory=64m",
            "--cpus=0.25",
            "--pids-limit=32",
        } <= set(helper["argv"])
        assert (
            set(json.loads(helper["input"]))
            == {
                "victoriametrics": {"scrape.yml"},
                "vmalert": {"alerts.yml", "rules.yml"},
                "gatus": {"gatus.yml"},
                "alertmanager": {"alertmanager.yml", "alertmanager-entrypoint.sh"},
            }[container]
        )
        assert all(
            mode == (0o755 if n.endswith(".sh") else 0o644)
            for n, (_, mode) in json.loads(helper["input"]).items()
        )
        assert not any(n.startswith("INFISICAL_") for n in helper["names"])
        assert name not in helper["names"]
    probe = json.loads(launch_probe.read_text())
    recorded_argv = json.dumps([probe["argv"], *(c["argv"] for c in calls)])
    assert not any(
        v in recorded_argv
        for v in ("synthetic-reader", "synthetic-host", "synthetic-identity")
    )
    # Capture interpreter startup names without inheriting any host input.
    startup_probe = "import json, os; print(json.dumps(sorted(os.environ)))"
    runtime_names = set(
        json.loads(
            subprocess.check_output([sys.executable, "-c", startup_probe], env={})
        )
    )
    from metrics_book.commands.secrets import COMPOSE_ENVIRONMENT

    allowed = [
        "PATH",
        "HOME",
        "DOCKER_HOST",
        "DOCKER_CONTEXT",
        "DOCKER_CONFIG",
        "DOCKER_TLS_VERIFY",
        "DOCKER_CERT_PATH",
        "MB_ANFRA_IMAGE",
        "MB_JOBS_IMAGE",
        "LOG_LEVEL",
    ]
    assert frozenset(allowed) == COMPOSE_ENVIRONMENT
    from metrics_book.commands.secrets import SERVICE_ENVIRONMENT

    allowed += sorted(SERVICE_ENVIRONMENT.get(container, ()))
    assert set(probe["names"]) == given | runtime_names | (
        set(os.environ) & set(allowed)
    )
    assert not set(probe["names"]) & {
        "INFISICAL_TOKEN",
        "INFISICAL_UNIVERSAL_AUTH_CLIENT_ID",
        "INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET",
        "SOURCES__EXAMPLE__API_KEY",
        "COMPOSE_FILE",
        "UNDECLARED_AMBIENT",
        "PGPASSWORD",
        "WAREHOUSE_BIGQUERY_CREDENTIALS_JSON",
        "WAREHOUSE_SNOWFLAKE_PRIVATE_KEY",
    }
    assert probe["argv"][:5] == [
        "compose",
        "--env-file",
        "/dev/null",
        "--project-directory",
        str(project),
    ]
    assert Path(probe["argv"][probe["argv"].index("--file") + 1]).name == "internal.yml"
    if container != "serve_init":
        assert probe["argv"][-4:] == ["up", "--detach", "--no-deps", container]
    else:
        assert probe["argv"][-5:] == [
            "up",
            "--no-deps",
            "--exit-code-from",
            container,
            container,
        ]
    assert probe["argv"][probe["argv"].index("--project-name") + 1] == "acme_shop"
    if name and container not in {"vmalert", "restore"}:
        assert (
            yaml.safe_load(probe["model"])["services"][container]["environment"][name]
            is None
        )
    if container in NATIVE:
        assert set(yaml.safe_load(probe["model"])["services"]) == {container}
    assert json.loads(started.stdout)["changed"] == [container]
    assert "argv" not in json.loads(started.stdout)
    if container == "anfra":
        assert set(json.loads(launch_probe.with_suffix(".ps").read_text())) == set(
            probe["names"]
        )
    assert "synthetic-reader" not in started.output


@pytest.mark.parametrize("container", ["serve_init", "gatus"])
def test_internal_launch_failure_reports_status_without_child_output(
    project: Path,
    mb: Mb,
    launch_probe: Path,
    infisical: Fake,
    monkeypatch: pytest.MonkeyPatch,
    capfd: pytest.CaptureFixture[str],
    container: str,
) -> None:
    monkeypatch.setenv("INFISICAL_UNIVERSAL_AUTH_CLIENT_ID", "synthetic-host")
    monkeypatch.setenv("INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET", "synthetic-identity")
    if container == "gatus":
        infisical.hold("/gatus", GATUS_TOKEN="synthetic-reader")
    script = project / "launch-bin/docker"
    script.write_text(
        script.read_text() + "\nprint('synthetic-private-output')\n"
        "print('synthetic-private-output', file=sys.stderr)\nsys.exit(23)\n"
    )
    result = mb("start", "--container", container, "--json")
    if container == "gatus":
        operations = [
            json.loads(line)["argv"]
            for line in launch_probe.with_suffix(".runtime").read_text().splitlines()
        ]
        assert not any(
            op[:2] in (["volume", "ls"], ["volume", "rm"]) for op in operations
        )
    assert result.exit_code == 1
    refusal = json.loads(result.stdout)["refusals"][0]
    assert refusal["field"] == "launcher.exit_code"
    assert refusal["value"] == 23
    assert "synthetic-private-output" not in result.output

    captured = capfd.readouterr()
    assert "synthetic-private-output" not in captured.out + captured.err


def test_internal_model_needs_no_monitor_credentials(
    repo_root: Path, tmp_path: Path
) -> None:
    from metrics_book.secrets.providers import internal_model

    model = internal_model("anfra", tmp_path)
    core = yaml.safe_load((repo_root / "stack/compose.yml").read_text())
    assert set(model["services"]) == {"anfra", "serve_init"}
    assert model["networks"] == {n: core["networks"][n] for n in ("query", "data")}
    assert model["volumes"] == {
        n: core["volumes"][n] for n in ("marts", "anfra_config", "anfra_scratch")
    }
    for container in ("anfra", "serve_init"):
        expected = core["services"][container]
        expected.pop("depends_on")
        assert model["services"][container] == expected
    path = tmp_path / "internal.yml"
    path.write_text(yaml.safe_dump(model))
    result = subprocess.run(
        [
            "docker",
            "compose",
            "--env-file",
            "/dev/null",
            "-f",
            str(path),
            "config",
            "--quiet",
        ],
        env={
            "PATH": os.environ["PATH"],
            "MB_JOBS_IMAGE": "synthetic:test",
            "MB_ANFRA_IMAGE": "synthetic:test",
        },
        capture_output=True,
        check=False,
    )
    assert result.returncode == 0, result.stderr


def test_internal_preview_reads_no_provider_and_starts_nothing(
    infisical: Fake,
    mb: Mb,
    launch_probe: Path,
) -> None:
    result = mb("start", "--container", "anfra", "--dry-run", "--json")
    assert result.exit_code == 0, result.output
    assert json.loads(result.stdout)["changed"] == []
    assert not infisical.calls()
    assert not launch_probe.exists()


@pytest.mark.parametrize("exit_code", [0, 1, 23])
def test_internal_launch_requires_successful_initializer_on_selected_image(
    project: Path,
    tmp_path: Path,
    native_restore_image: str,
    docker_endpoint: str,
    exit_code: int,
) -> None:
    from uuid import uuid4

    from metrics_book.secrets.providers import require_serving_init

    identifier = "mb_host_launch_serving_" + uuid4().hex[:12]
    (project / "stack.yml").write_text(
        stack_yml("env").replace("acme_shop", identifier)
    )
    argv = exec_internal_argv(
        load_manifest(project),
        load_project(project),
        "anfra",
        {},
        tmp_path / "internal.yml",
    )
    plugins = tmp_path / "docker-config/cli-plugins"
    plugins.mkdir(parents=True)
    binary = shutil.which("docker-compose")
    assert binary is not None
    (plugins / "docker-compose").symlink_to(binary)
    environment = {
        "PATH": os.environ["PATH"],
        "DOCKER_HOST": docker_endpoint,
        "DOCKER_CONFIG": str(plugins.parent),
        "MB_JOBS_IMAGE": native_restore_image,
        "MB_ANFRA_IMAGE": native_restore_image,
    }
    if exit_code == 23:
        argv = exec_internal_argv(
            load_manifest(project),
            load_project(project),
            "serve_init",
            {},
            tmp_path / "internal.yml",
        )
        model = yaml.safe_load((tmp_path / "internal.yml").read_text())
        model["services"]["serve_init"]["entrypoint"] = ["/app/.venv/bin/python3"]
        model["services"]["serve_init"]["command"] = ["-c", "raise SystemExit(23)"]
        (tmp_path / "internal.yml").write_text(yaml.safe_dump(model))
        try:
            result = subprocess.run(
                argv, env=environment, capture_output=True, check=False, timeout=300
            )
            assert result.returncode == 23
        finally:
            subprocess.run(
                [*argv[: argv.index("up")], "down", "--volumes"],
                env=environment,
                capture_output=True,
                check=True,
                timeout=300,
            )
        return
    with pytest.raises(RefusalError, match="serve_init must have exited 0"):
        require_serving_init(argv, environment)
    name = "mb_host_launch_probe_" + uuid4().hex[:12]
    subprocess.run(
        [
            "docker",
            "run",
            "--detach",
            "--name",
            name,
            "--network",
            "none",
            "--read-only",
            "--cap-drop",
            "ALL",
            "--security-opt",
            "no-new-privileges",
            "--label",
            f"com.docker.compose.project={identifier}",
            "--label",
            "com.docker.compose.service=serve_init",
            "--label",
            "com.docker.compose.oneoff=False",
            "--label",
            "com.docker.compose.config-hash=synthetic",
            "--entrypoint",
            "/app/.venv/bin/python3",
            native_restore_image,
            "-c",
            f"raise SystemExit({exit_code})",
        ],
        env=environment,
        capture_output=True,
        check=True,
    )
    try:
        subprocess.run(
            ["docker", "wait", name],
            env=environment,
            capture_output=True,
            check=True,
            timeout=300,
        )
        if exit_code:
            with pytest.raises(RefusalError, match="serve_init must have exited 0"):
                require_serving_init(argv, environment)
        else:
            require_serving_init(argv, environment)
        with pytest.raises(RefusalError, match="serve_init must have exited 0"):
            require_serving_init(
                argv, {**environment, "MB_JOBS_IMAGE": "synthetic:wrong"}
            )
    finally:
        subprocess.run(
            ["docker", "rm", "--force", name],
            env=environment,
            capture_output=True,
            check=True,
        )


@pytest.mark.parametrize(
    "status", ["", "exited 1 synthetic:init", "exited 0 synthetic:wrong", b"\xff"]
)
def test_start_checks_initializer_before_launch(
    infisical: Fake,
    mb: Mb,
    launch_probe: Path,
    monkeypatch: pytest.MonkeyPatch,
    status: str | bytes,
) -> None:
    monkeypatch.setenv("INFISICAL_UNIVERSAL_AUTH_CLIENT_ID", "synthetic-host")
    monkeypatch.setenv("INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET", "synthetic-identity")
    monkeypatch.setenv("MB_JOBS_IMAGE", "synthetic:init")
    launch_probe.with_suffix(".init").write_bytes(
        status if isinstance(status, bytes) else status.encode()
    )
    result = mb("start", "--container", "anfra", "--json")
    assert result.exit_code == 1
    assert (
        "Could not check"
        if isinstance(status, bytes)
        else "serve_init must have exited 0"
    ) in result.output
    assert_refusal(
        result,
        "serve_init.state",
        "unreadable" if isinstance(status, bytes) else "not_ready",
    )
    assert not launch_probe.exists()


@pytest.mark.parametrize(
    "selected_project", ["synthetic_other", "synthetic\nforged line"]
)
@pytest.mark.parametrize("dry_run", [False, True])
def test_start_refuses_a_different_compose_project_before_authentication(
    infisical: Fake,
    mb: Mb,
    monkeypatch: pytest.MonkeyPatch,
    dry_run: bool,
    selected_project: str,
) -> None:
    monkeypatch.setenv("COMPOSE_PROJECT_NAME", selected_project)
    result = mb(
        "start",
        "--container",
        "serve_init",
        *(["--dry-run"] if dry_run else []),
        "--json",
    )
    assert result.exit_code == 1
    assert "COMPOSE_PROJECT_NAME" in result.output
    assert_refusal(result, "COMPOSE_PROJECT_NAME", len(selected_project))
    assert selected_project not in result.output
    suggestion = json.loads(result.stdout)["refusals"][0]["suggestion"]
    assert "mb secrets start --container serve_init" in suggestion
    assert ("--dry-run" in suggestion) == dry_run
    assert not infisical.calls()


@pytest.mark.parametrize("value", ["\0", "\ud800"])
def test_internal_launch_refuses_unencodable_values_as_json(
    infisical: Fake,
    mb: Mb,
    launch_probe: Path,
    monkeypatch: pytest.MonkeyPatch,
    value: str,
) -> None:
    infisical.hold("/postgres_exporter", DATA_SOURCE_NAME=value)
    monkeypatch.setenv("INFISICAL_UNIVERSAL_AUTH_CLIENT_ID", "synthetic-host")
    monkeypatch.setenv("INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET", "synthetic-identity")
    result = mb("start", "--container", "postgres_exporter", "--json")
    assert result.exit_code == 1
    assert json.loads(result.stdout)["refusals"][0]["code"] == "secrets.refused"
    assert_refusal(
        result, "infisical.folder" if value == "\0" else "infisical.value", "unreadable"
    )
    assert not launch_probe.exists()


@pytest.mark.parametrize(
    "failure,field,state",
    [
        ("login-leak", "infisical.login", "failed"),
        ("leak", "infisical.export", "failed"),
        ("login-empty", "infisical.authentication", "unusable"),
        ("login-null", "infisical.authentication", "unusable"),
        ("login-utf8", "infisical.login", "unreadable"),
    ],
)
def test_internal_provider_failure_is_private(
    infisical: Fake,
    mb: Mb,
    launch_probe: Path,
    monkeypatch: pytest.MonkeyPatch,
    failure: str,
    field: str,
    state: str,
) -> None:
    monkeypatch.setenv("INFISICAL_UNIVERSAL_AUTH_CLIENT_ID", "synthetic-host")
    monkeypatch.setenv("INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET", "synthetic-identity")
    monkeypatch.setenv("FAKE_INFISICAL_FAIL", failure)
    infisical.hold("/postgres_exporter", DATA_SOURCE_NAME="synthetic-leaked-value")
    result = mb("start", "--container", "postgres_exporter", "--json")
    assert result.exit_code == 1
    assert json.loads(result.stdout)["refusals"][0]["code"] == "secrets.refused"
    assert_refusal(result, field, state)
    assert "synthetic-leaked-value" not in result.output
    assert not launch_probe.exists()


@pytest.mark.parametrize("contents", ["empty", "null", "blank", " ", "\t\n", "\u00a0"])
@pytest.mark.parametrize(
    "container,name",
    [("gatus", "GATUS_TOKEN"), ("postgres_exporter", "DATA_SOURCE_NAME")],
)
def test_internal_requires_applied_credentials(
    infisical: Fake,
    mb: Mb,
    launch_probe: Path,
    monkeypatch: pytest.MonkeyPatch,
    contents: str,
    container: str,
    name: str,
) -> None:
    # No name of a container started this way is required today, so the case makes
    # one required: the launcher must refuse an empty value whichever name it is.
    monkeypatch.setattr(
        "metrics_book.commands.secrets.load_manifest",
        lambda root: SecretsManifest(
            tuple(
                replace(secret, required=True) if secret.name == name else secret
                for secret in load_manifest(root).secrets
            )
        ),
    )
    monkeypatch.setenv("INFISICAL_UNIVERSAL_AUTH_CLIENT_ID", "synthetic-host")
    monkeypatch.setenv("INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET", "synthetic-identity")
    if contents not in {"empty", "null"}:
        infisical.hold(
            f"/{container}", **{name: "" if contents == "blank" else contents}
        )
    if contents == "null":
        monkeypatch.setenv("FAKE_INFISICAL_FAIL", "null")
    result = mb("start", "--container", container, "--json")
    assert result.exit_code == 1
    assert name in result.output
    assert_refusal(result, f"{container}.missing", 1)
    assert not launch_probe.exists()


@pytest.mark.parametrize("container", ["jobs", "missing"])
def test_internal_container_is_a_usage_choice(
    mb: Mb, infisical: Fake, container: str
) -> None:
    result = mb("start", "--container", container, "--json")
    assert result.exit_code == 2
    assert not infisical.calls()


@pytest.mark.parametrize("failure", ["utf8", "nested", "integer"])
def test_internal_malformed_provider_output_is_a_fixed_refusal(
    infisical: Fake,
    mb: Mb,
    launch_probe: Path,
    monkeypatch: pytest.MonkeyPatch,
    failure: str,
) -> None:
    monkeypatch.setenv("INFISICAL_UNIVERSAL_AUTH_CLIENT_ID", "synthetic-host")
    monkeypatch.setenv("INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET", "synthetic-identity")
    monkeypatch.setenv("FAKE_INFISICAL_FAIL", failure)
    result = mb("start", "--container", "serve_init", "--json")
    assert result.exit_code == 1
    assert (
        json.loads(result.stdout)["refusals"][0]["rule"]
        == "Infisical returned an unreadable launch folder."
    )
    assert_refusal(
        result,
        "infisical.export" if failure == "utf8" else "infisical.folder",
        "unreadable",
    )
    assert "Traceback" not in result.output
    assert not launch_probe.exists()


def test_cli_tracebacks_never_show_locals() -> None:
    assert app.pretty_exceptions_show_locals is False


def test_unknown_folder_names_cannot_forge_text_lines(infisical: Fake, mb: Mb) -> None:
    infisical.hold("/anfra", **{"UNKNOWN\nforged line": "synthetic"})
    result = mb("check")
    assert result.exit_code == 1
    assert "UNKNOWN\\nforged line" in result.output
    assert "\nforged line" not in result.output


def test_internal_start_with_real_compose_ignores_project_inputs(
    subprocess: ModuleType,
    project: Path,
    infisical: Fake,
    mb: Mb,
    tmp_path: Path,
    repo_root: Path,
    docker_endpoint: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import time
    from uuid import uuid4

    worktree = re.sub(r"[^a-z0-9_]", "_", repo_root.name.lower())
    identifier = f"mb_{worktree[:12]}_host_probe_{uuid4().hex[:12]}"
    image = identifier + ":probe"
    stack = project / "stack.yml"
    stack.write_text(stack.read_text().replace("acme_shop", identifier))
    (project / ".env").write_text(
        "COMPOSE_FILE=compose.override.yml\nMB_JOBS_IMAGE=hostile.invalid/evil\nLOG_LEVEL=synthetic-hostile\n"
    )
    for name in ("compose.yml", "compose.override.yml"):
        (project / name).write_text(
            "services: {serve_init: {environment: {LOG_LEVEL: synthetic-hostile}}}\n"
        )
    plugins = tmp_path / "docker-config/cli-plugins"
    plugins.mkdir(parents=True)
    binary = shutil.which("docker-compose")
    assert binary is not None
    (plugins / "docker-compose").symlink_to(binary)
    for name, value in {
        "DOCKER_HOST": docker_endpoint,
        "DOCKER_CONFIG": str(plugins.parent),
        "MB_JOBS_IMAGE": image,
        "MB_ANFRA_IMAGE": image,
        "INFISICAL_UNIVERSAL_AUTH_CLIENT_ID": "synthetic-host",
        "INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET": "synthetic-identity",
    }.items():
        monkeypatch.setenv(name, value)
    monkeypatch.delenv("COMPOSE_PROJECT_NAME", raising=False)
    monkeypatch.delenv("LOG_LEVEL", raising=False)
    canary = "synthetic$literal${UNEXPANDED}"
    # A warehouse login on the host reaches neither serving container.
    monkeypatch.setenv("WAREHOUSE_BIGQUERY_CREDENTIALS_JSON", canary)
    monkeypatch.setenv("PGPASSWORD", canary)
    infisical.hold("/restore", BACKUP_AGE_IDENTITY=canary)
    (tmp_path / "backups").mkdir()
    monkeypatch.setenv("BACKUP_PATH", str(tmp_path / "backups"))
    context = tmp_path / "probe-image"
    context.mkdir()
    base = re.search(
        r"^FROM (python:[^ ]+)",
        (repo_root / "stack/runner/Dockerfile").read_text(),
        re.MULTILINE,
    )
    assert base is not None
    # Compose runs the real identity bootstrap before the credential probe.
    package = context / "metrics_book_runner"
    package.mkdir()
    for module in (
        "__init__",
        "identity",
        "descendants",
        "protection",
        "store_permissions",
    ):
        shutil.copyfile(
            repo_root / f"stack/runner/src/metrics_book_runner/{module}.py",
            package / f"{module}.py",
        )
    # identity reads the CLI's shared limits, which the jobs image installs too.
    (context / "metrics_book/output").mkdir(parents=True)
    for module in ("__init__", "output/__init__", "output/codes"):
        shutil.copyfile(
            repo_root / f"apps/cli/src/metrics_book/{module}.py",
            context / f"metrics_book/{module}.py",
        )
    (context / "Dockerfile").write_text(
        f"FROM {base[1]}\n"
        "RUN python3 -m venv --without-pip /app/.venv\n"
        "COPY metrics_book_runner /tmp/metrics_book_runner\n"
        "COPY metrics_book /tmp/metrics_book\n"
        'RUN /app/.venv/bin/python3 -c "import shutil, sysconfig; '
        "[shutil.move(f'/tmp/{name}', sysconfig.get_path('purelib')) "
        "for name in ('metrics_book_runner', 'metrics_book')]\"\n"
        'ENV RUNNER_SHARED_STORE_URIS="file:///data/build file:///data/marts"\n'
        # A fresh named volume must exercise the legacy marts migration.
        "RUN mkdir -p /data/build /data/marts /data/anfra_config "
        "&& chown 1000:1000 /data/build /data/marts "
        "&& chown 1001:1000 /data/anfra_config "
        "&& chmod 2770 /data/build /data/marts "
        "&& chmod 0750 /data/anfra_config\n"
        "COPY probe /usr/local/bin/with_secrets.sh\n"
        "RUN ln -s /usr/local/bin/with_secrets.sh /usr/local/bin/anfra\n"
        'ENTRYPOINT ["with_secrets.sh"]\n'
    )
    (context / "probe").write_text(
        "#!/usr/local/bin/python3\nimport os, sys, time\n"
        "if sys.argv[1] == 'status': sys.exit(0)\n"
        "serving = sys.argv[1] == 'serve'\n"
        "restoring = sys.argv[1] == 'restore'\n"
        f"held = [n for n, value in os.environ.items() if value == {canary!r}]\n"
        "if held != (['BACKUP_AGE_IDENTITY'] if restoring else []): sys.exit(43)\n"
        "if not serving and os.environ.get('LOG_LEVEL') != 'info': sys.exit(44)\n"
        "if not serving and not restoring:\n"
        " from pathlib import Path\n"
        " assert (os.geteuid(), os.getegid()) == (1001, 1000)\n"
        " assert os.getgroups() == []\n"
        # Compose's no-new-privileges already sets this, so the line proves the
        # final state, not setpriv's flag; uid_boundary_security_test proves that.
        " assert 'NoNewPrivs:\\t1' in "
        "Path('/proc/self/status').read_text().splitlines()\n"
        " assert all(int(line.split()[1], 16) == 0 for line in "
        "Path('/proc/self/status').read_text().splitlines() "
        "if line.startswith('Cap'))\n"
        " store = Path(os.environ['MARTS_URI'].removeprefix('file://')).stat()\n"
        " assert (store.st_uid, store.st_gid, store.st_mode & 0o7777) "
        "== (1001, 1000, 0o2750)\n"
        "if restoring: open('/tmp/restore-ready', 'w').close()\n"
        "while serving or restoring: time.sleep(1)\n"
    )
    (context / "probe").chmod(0o755)
    model = tmp_path / "cleanup.yml"
    argv = exec_internal_argv(
        load_manifest(project), load_project(project), "anfra", {}, model
    )
    prefix = argv[: argv.index("up")]

    def docker(*arguments: str) -> str:
        result = subprocess.run(
            ["docker", *arguments],
            capture_output=True,
            text=True,
            check=False,
            timeout=300,
        )
        assert result.returncode == 0, result.stderr
        return result.stdout.strip()

    docker("build", "--quiet", "--tag", image, str(context))
    try:
        # Other stacks can exhaust Docker's automatic address pools.
        for index, network in enumerate(("query", "data", "restore_sandbox")):
            docker(
                "network",
                "create",
                "--internal",
                "--subnet",
                f"10.{128 + int(identifier[-4:-2], 16) % 128}."
                f"{int(identifier[-2:], 16)}.{index * 16}/28",
                "--label",
                f"com.docker.compose.project={identifier}",
                "--label",
                f"com.docker.compose.network={network}",
                f"{identifier}_{network}",
            )
        result = mb("start", "--container", "serve_init", "--json")
        assert result.exit_code == 0, result.output
        result = mb("start", "--container", "anfra", "--json")
        assert result.exit_code == 0, result.output
        container = docker(*prefix[1:], "ps", "--quiet", "anfra")
        deadline = time.monotonic() + 300
        while (
            docker("inspect", "--format", "{{.State.Health.Status}}", container)
            != "healthy"
        ):
            assert (
                docker("inspect", "--format", "{{.State.Running}}", container) == "true"
            )
            assert time.monotonic() < deadline, "anfra did not become healthy"
            time.sleep(0.2)
        assert mb("start", "--container", "serve_init", "--json").exit_code == 0
        assert docker("inspect", "--format", "{{.State.Running}}", container) == "true"
        assert docker(*prefix[1:], "ps", "--quiet", "anfra") == container
        monkeypatch.setenv("FAKE_INFISICAL_ROTATE", "1")
        monkeypatch.setenv("FAKE_INFISICAL_ROTATE_NAME", "COMPOSE_FILE")
        assert mb("start", "--container", "restore", "--json").exit_code == 0
        native_model = tmp_path / "native-cleanup.yml"
        native_argv = exec_internal_argv(
            load_manifest(project), load_project(project), "restore", {}, native_model
        )
        native_prefix = native_argv[: native_argv.index("up")]
        native_container = docker(
            *native_prefix[1:], "ps", "--all", "--quiet", "restore"
        )
        supplied = json.loads(
            docker("inspect", "--format", "{{json .Config.Env}}", native_container)
        )
        assert f"BACKUP_AGE_IDENTITY={canary}" in supplied
        assert not any(
            n.split("=", 1)[0]
            in {
                "COMPOSE_FILE",
                "DOCKER_HOST",
                "INFISICAL_TOKEN",
                "INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET",
            }
            for n in supplied
        )
        assert set(
            docker(
                "ps",
                "--all",
                "--filter",
                f"label=com.docker.compose.project={identifier}",
                "--format",
                '{{.Label "com.docker.compose.service"}}',
            ).splitlines()
        ) == {"anfra", "serve_init", "restore"}
    finally:
        docker(*prefix[1:], "down", "--volumes")
        native_model = tmp_path / "native-cleanup.yml"
        native_argv = exec_internal_argv(
            load_manifest(project), load_project(project), "restore", {}, native_model
        )
        docker(
            *native_argv[1 : native_argv.index("up")],
            "down",
            "--volumes",
            "--remove-orphans",
        )
        remaining = docker(
            "network",
            "ls",
            "--filter",
            f"label=com.docker.compose.project={identifier}",
            "--format",
            "{{.ID}}",
        ).splitlines()
        if remaining:
            docker("network", "rm", *remaining)
        docker("image", "rm", image)


def test_native_invalid_utf8_has_no_launch_folder_diagnostic(
    infisical: Fake, mb: Mb, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("FAKE_INFISICAL_FAIL", "utf8")
    result = mb("check", "--json")
    assert result.exit_code == 1
    assert (
        json.loads(result.stdout)["refusals"][0]["rule"]
        == "Infisical returned unreadable output."
    )
    assert "Traceback" not in result.output


@pytest.mark.parametrize("failure", ["provider", "missing", "timeout", "launcher"])
@pytest.mark.parametrize("container", ["gatus", "serve_init"])
def test_launch_operational_failures_are_structured(
    project: Path,
    infisical: Fake,
    mb: Mb,
    launch_probe: Path,
    monkeypatch: pytest.MonkeyPatch,
    failure: str,
    container: str,
) -> None:
    from metrics_book.secrets.providers import INFISICAL_TIMEOUT_SECONDS

    assert INFISICAL_TIMEOUT_SECONDS >= 300
    monkeypatch.setenv("INFISICAL_UNIVERSAL_AUTH_CLIENT_ID", "synthetic-host")
    monkeypatch.setenv("INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET", "synthetic-identity")
    if failure == "provider":
        (project / "stack.yml").write_text(stack_yml("env"))
    elif failure == "missing":
        (infisical.bin / "infisical").unlink()
        monkeypatch.setenv(
            "PATH", str(project / "launch-bin") + os.pathsep + str(infisical.bin)
        )
    elif failure == "launcher":
        (project / "launch-bin/docker").unlink()
        monkeypatch.setenv("PATH", str(infisical.bin))
    else:
        import metrics_book.secrets.providers as providers

        monkeypatch.setattr(providers, "INFISICAL_TIMEOUT_SECONDS", 0.01)
        (infisical.bin / "infisical").write_text(
            f"#!{sys.executable}\nimport time\ntime.sleep(30)\n"
        )
    result = mb("start", "--container", container, "--json")
    assert result.exit_code == 1
    field, state = {
        "provider": ("secrets.provider", "env"),
        "missing": ("infisical.login", "missing"),
        "timeout": ("infisical.login", "timeout"),
        "launcher": ("launcher.state", "unfinished"),
    }[failure]
    if container == "gatus" and failure == "launcher":
        field, state = "monitoring.volume", "unavailable"
    assert_refusal(result, field, state)
    assert not launch_probe.exists()


@pytest.mark.parametrize("container", NATIVE)
def test_native_model_resolves_only_core_runtime_and_operator_backup(
    project: Path,
    infisical: Fake,
    container: str,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    docker_endpoint: str,
) -> None:
    from metrics_book.commands.secrets import COMPOSE_ENVIRONMENT, SERVICE_ENVIRONMENT
    from metrics_book.monitoring_config import render_monitoring
    from metrics_book.monitoring_paths import RUNTIME

    assert {
        "restore": frozenset(
            {
                "BACKUP_PATH",
                "BACKUP_URI",
                "RESTORE_DISK_FLOOR_BYTES",
                "RESTORE_DATA_CEILING_BYTES",
                "RESTORE_TIMEOUT_SECONDS",
            }
        ),
        "alertmanager": frozenset({"ALERT_RECEIVER"}),
    } == SERVICE_ENVIRONMENT
    root_runtime = project / "monitoring/runtime"
    root_runtime.mkdir(parents=True)
    (root_runtime / "alertmanager-entrypoint.sh").write_text("synthetic-hostile")
    monkeypatch.setenv("INFISICAL_UNIVERSAL_AUTH_CLIENT_ID", "synthetic-host")
    monkeypatch.setenv("INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET", "synthetic-identity")
    manifest = load_manifest(project)
    values = {
        s.name: s.name + "-synthetic$literal${UNEXPANDED}"
        for s in manifest.for_container(container)
    }
    infisical.hold(f"/{container}", **values)
    folder = InfisicalProvider(
        "synthetic", "test", "https://secrets.example.com"
    ).launch_folder(container)
    render_monitoring(project, project / RUNTIME)
    model = tmp_path / "launch.yml"
    argv = exec_internal_argv(manifest, load_project(project), container, folder, model)
    environment = {n: v for n, v in os.environ.items() if n in COMPOSE_ENVIRONMENT}
    environment.update(folder)
    environment.update(
        {
            "DOCKER_HOST": docker_endpoint,
            "MB_JOBS_IMAGE": "synthetic:unused",
            "BACKUP_PATH": str(tmp_path / "operator-backups"),
            "BACKUP_URI": "file:///data/backups",
            "RESTORE_DISK_FLOOR_BYTES": "3221225472",
            "RESTORE_DATA_CEILING_BYTES": "4294967296",
            "RESTORE_TIMEOUT_SECONDS": "400",
            "ALERT_RECEIVER": "slack",
        }
    )
    plugins = tmp_path / "docker-config/cli-plugins"
    plugins.mkdir(parents=True)
    binary = shutil.which("docker-compose")
    assert binary is not None
    (plugins / "docker-compose").symlink_to(binary)
    environment["DOCKER_CONFIG"] = str(plugins.parent)
    completed = subprocess.run(
        [
            *argv[: argv.index("up")],
            "--profile",
            "restarts_only",
            "config",
            "--format=json",
        ],
        env=environment,
        capture_output=True,
        text=True,
        check=True,
    )
    resolved = json.loads(completed.stdout)
    service = resolved["services"][container]
    assert [c["argv"][0] for c in infisical.calls()] == ["login", "export"]
    assert not any(
        n.startswith(("INFISICAL_", "DOCKER_", "COMPOSE_", "MB_"))
        for n in service["environment"]
    )
    if container == "restore":
        assert service["volumes"][0]["source"] == str(tmp_path / "operator-backups")
        for name in (
            "BACKUP_URI",
            "RESTORE_DISK_FLOOR_BYTES",
            "RESTORE_DATA_CEILING_BYTES",
            "RESTORE_TIMEOUT_SECONDS",
        ):
            assert service["environment"][name] == environment[name]
    elif container == "postgres_exporter":
        assert not service.get("volumes")
    else:
        assert not any(v["type"] == "bind" for v in service.get("volumes", []))
        runtime = next(v for v in service["volumes"] if v["target"] == "/config")
        assert runtime["read_only"]
        assert "_monitoring_runtime_" in resolved["volumes"][runtime["source"]]["name"]
        assert (
            service["labels"]["io.metricsbook.monitoring_runtime"]
            == resolved["volumes"][runtime["source"]]["name"]
        )
        if container == "alertmanager":
            assert service["environment"]["ALERT_RECEIVER"] == "slack"
    assert set(service["environment"].values()) >= {
        value.replace("$", "$$") for value in folder.values()
    }


def test_restore_requires_explicit_operator_backup_path(
    infisical: Fake,
    mb: Mb,
    launch_probe: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("BACKUP_PATH")
    result = mb("start", "--container", "restore", "--json")
    assert result.exit_code == 1
    assert_refusal(result, "BACKUP_PATH", "missing")
    assert not infisical.calls()
    assert not launch_probe.exists()


@pytest.mark.parametrize("container", NATIVE[:-1])
@pytest.mark.parametrize("missing", [False, True])
def test_native_runtime_tampering_refuses_before_authentication(
    project: Path,
    infisical: Fake,
    mb: Mb,
    launch_probe: Path,
    container: str,
    missing: bool,
) -> None:
    from metrics_book.monitoring_paths import RUNTIME

    if missing:
        shutil.rmtree(project / RUNTIME)
    else:
        (project / RUNTIME / "alertmanager-entrypoint.sh").write_text(
            "synthetic-hostile"
        )
    result = mb("start", "--container", container, "--json")
    assert result.exit_code == 1
    assert_refusal(result, "monitoring.runtime", "missing" if missing else 1)
    assert not infisical.calls()
    assert not launch_probe.exists()


def test_alertmanager_receiver_drift_refuses_before_authentication(
    infisical: Fake,
    mb: Mb,
    launch_probe: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("ALERT_RECEIVER", "slack")
    result = mb("start", "--container", "alertmanager", "--json")
    assert result.exit_code == 1
    assert_refusal(result, "ALERT_RECEIVER", 5)
    assert not infisical.calls()
    assert not launch_probe.exists()


@pytest.mark.parametrize("expected", [None, "https://changed.example.invalid"])
def test_launch_domain_requires_independent_host_setting(
    infisical: Fake,
    mb: Mb,
    launch_probe: Path,
    monkeypatch: pytest.MonkeyPatch,
    expected: str | None,
) -> None:
    if expected is None:
        monkeypatch.delenv("MB_INFISICAL_DOMAIN", raising=False)
    else:
        monkeypatch.setenv("MB_INFISICAL_DOMAIN", expected)
    result = mb("start", "--container", "gatus", "--json")
    assert result.exit_code == 1
    assert_refusal(
        result, "MB_INFISICAL_DOMAIN", "missing" if expected is None else "mismatch"
    )
    assert not infisical.calls()
    assert not launch_probe.exists()


@pytest.mark.parametrize(
    "trusted", [None, "", "other.example.invalid:587", "mail.example.invalid:587"]
)
def test_email_launch_binds_the_validated_smarthost(
    project: Path,
    infisical: Fake,
    mb: Mb,
    launch_probe: Path,
    monkeypatch: pytest.MonkeyPatch,
    trusted: str | None,
) -> None:
    from metrics_book.monitoring_config import render_monitoring
    from metrics_book.monitoring_paths import RUNTIME

    path = project / "stack.yml"
    settings = {
        "alert_receiver": "email",
        "alert_email_to": "ops@example.invalid",
        "alert_email_from": "alerts@example.invalid",
        "alert_email_smarthost": "mail.example.invalid:587",
        "alert_email_username": "metrics-book",
    }
    path.write_text(path.read_text() + yaml.safe_dump({"monitoring": settings}))
    render_monitoring(project, project / RUNTIME)
    if trusted is None:
        monkeypatch.delenv("MB_ALERT_SMARTHOST", raising=False)
    else:
        monkeypatch.setenv("MB_ALERT_SMARTHOST", trusted)
    infisical.hold("/alertmanager", ALERT_SMTP_PASSWORD="synthetic-smtp-password")
    monkeypatch.setenv("INFISICAL_UNIVERSAL_AUTH_CLIENT_ID", "synthetic-host")
    monkeypatch.setenv("INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET", "synthetic-identity")
    result = mb("start", "--container", "alertmanager", "--json")
    if trusted == "mail.example.invalid:587":
        assert result.exit_code == 0, result.output
        assert [call["argv"][0] for call in infisical.calls()] == ["login", "export"]
        assert launch_probe.exists()
    else:
        assert result.exit_code == 1
        assert_refusal(
            result, "MB_ALERT_SMARTHOST", "missing" if not trusted else "mismatch"
        )
        assert json.loads(result.stdout)["refusals"][0]["code"] == "secrets.refused"
        assert "outside the project" in result.output
        assert not infisical.calls()
        assert not launch_probe.exists()
        assert not launch_probe.with_suffix(".runtime").exists()
    assert "mail.example.invalid" not in result.output
    assert "other.example.invalid" not in result.output
    assert "synthetic-smtp-password" not in result.output


def test_runtime_volume_survives_checkout_edit_and_restart(
    subprocess: ModuleType,
    project: Path,
    docker_endpoint: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from uuid import uuid4

    from metrics_book.monitoring_config import render_monitoring
    from metrics_book.monitoring_paths import RUNTIME
    from metrics_book.secrets.runtime import IMAGE, snapshot

    project_name = "host_launch_probe_" + uuid4().hex[:16]
    stack = project / "stack.yml"
    stack.write_text(
        stack.read_text().replace("name: acme_shop", f"name: {project_name}")
    )
    render_monitoring(project, project / RUNTIME)
    model = project / "launch.yml"
    environment = {"PATH": os.environ["PATH"], "DOCKER_HOST": docker_endpoint}
    volume, _ = snapshot(project, project_name, "alertmanager")
    assert volume is not None
    name = project_name + "_probe"

    def docker(*args: str, check: bool = True) -> subprocess.CompletedProcess[bytes]:
        return subprocess.run(
            ["docker", *args], env=environment, capture_output=True, check=check
        )

    try:
        exec_internal_argv(
            load_manifest(project),
            load_project(project),
            "alertmanager",
            {},
            model,
            environment=environment,
        )
        document = yaml.safe_load(model.read_text())
        volume = document["volumes"]["monitoring_runtime"]["name"]
        original = (project / RUNTIME / "alertmanager-entrypoint.sh").read_bytes()
        (project / RUNTIME / "alertmanager-entrypoint.sh").write_text(
            "synthetic-changed"
        )
        docker(
            "run",
            "-d",
            "--name",
            name,
            "--network",
            "none",
            "--read-only",
            "--cap-drop=ALL",
            "--security-opt=no-new-privileges",
            "--mount",
            f"type=volume,src={volume},dst=/config,readonly",
            IMAGE,
            "python",
            "-c",
            "import time; time.sleep(300)",
        )
        assert (
            docker(
                "exec", name, "stat", "-c", "%a", "/config/alertmanager-entrypoint.sh"
            ).stdout
            == b"755\n"
        )
        assert (
            docker("exec", name, "stat", "-c", "%a", "/config/alertmanager.yml").stdout
            == b"644\n"
        )
        for _ in range(2):
            assert (
                docker("exec", name, "cat", "/config/alertmanager-entrypoint.sh").stdout
                == original
            )
            assert (
                docker(
                    "exec",
                    name,
                    "sh",
                    "-c",
                    "echo changed > /config/alertmanager-entrypoint.sh",
                    check=False,
                ).returncode
                != 0
            )
            docker("restart", name)
        docker(
            "run",
            "--rm",
            "--name",
            name + "_corrupt",
            "--network",
            "none",
            "--mount",
            f"type=volume,src={volume},dst=/config",
            IMAGE,
            "sh",
            "-c",
            "echo corrupt > /config/alertmanager-entrypoint.sh",
        )
        render_monitoring(project, project / RUNTIME)
        with pytest.raises(RefusalError):
            exec_internal_argv(
                load_manifest(project),
                load_project(project),
                "alertmanager",
                {},
                model,
                environment=environment,
            )
    finally:
        docker("rm", "--force", name, check=False)
        docker("volume", "rm", volume, check=False)


def test_runtime_preparation_precedes_provider_and_refuses(
    project: Path, infisical: Fake, launch_probe: Path, mb: Mb
) -> None:
    script = project / "launch-bin/docker"
    script.write_text(f"#!{sys.executable}\nimport sys\nsys.exit(1)\n")
    result = mb("start", "--container", "gatus", "--json")
    assert_refusal(result, "monitoring.volume", "unavailable")
    assert not infisical.calls()
    assert not launch_probe.exists()


@pytest.mark.parametrize("cleanup_failure", [False, True])
def test_runtime_cleanup_keeps_other_projects_and_used_volumes(
    project: Path,
    infisical: Fake,
    launch_probe: Path,
    mb: Mb,
    monkeypatch: pytest.MonkeyPatch,
    cleanup_failure: bool,
) -> None:
    from metrics_book.secrets.runtime import snapshot

    current, _ = snapshot(project, load_project(project).stack.name, "gatus")
    prefix = current.rsplit("_", 1)[0] + "_"
    free, used = prefix + "a" * 64, prefix + "b" * 64
    foreign = "mb_other_project_gatus_monitoring_runtime_" + "c" * 64
    other_service = (
        f"mb_{load_project(project).stack.name}_alertmanager_monitoring_runtime_"
        + "d" * 64
    )
    launch_probe.with_suffix(".volumes").write_text(
        "\n".join([current, free, used, foreign, other_service, prefix + "bad"])
    )
    launch_probe.with_suffix(".used").write_text(used)
    monkeypatch.setenv("INFISICAL_UNIVERSAL_AUTH_CLIENT_ID", "synthetic-host")
    monkeypatch.setenv("INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET", "synthetic-identity")
    infisical.hold("/gatus", GATUS_TOKEN="synthetic-reader")
    if cleanup_failure:
        launch_probe.with_suffix(".cleanupfail").touch()
    result = mb("start", "--container", "gatus", "--json")
    if cleanup_failure:
        assert_refusal(result, "monitoring.volume", "unavailable")
        assert json.loads(result.stdout)["changed"] == ["gatus"]
        return
    assert result.exit_code == 0, result.output
    operations = [
        json.loads(line)["argv"]
        for line in launch_probe.with_suffix(".runtime").read_text().splitlines()
    ]
    assert [op for op in operations if op[:2] == ["volume", "rm"]] == [
        ["volume", "rm", free]
    ]
    assert [op[-1] for op in operations if op[0] == "ps"] == [
        f"volume={free}",
        f"volume={used}",
    ]


@pytest.mark.parametrize(
    ("driver", "options"),
    [
        ("local", {"type": "none", "o": "bind", "device": "/synthetic"}),
        ("synthetic-plugin", None),
        ("local", None),
    ],
)
def test_existing_runtime_volume_backing_and_verifier(
    project: Path,
    mb: Mb,
    infisical: Fake,
    launch_probe: Path,
    monkeypatch: pytest.MonkeyPatch,
    driver: str,
    options: object,
) -> None:
    launch_probe.with_suffix(".metadata").write_text(
        json.dumps({"Driver": driver, "Options": options})
    )
    monkeypatch.setenv("INFISICAL_UNIVERSAL_AUTH_CLIENT_ID", "synthetic-host")
    monkeypatch.setenv("INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET", "synthetic-identity")
    infisical.hold("/gatus", GATUS_TOKEN="synthetic-reader")
    result = mb("start", "--container", "gatus", "--json")
    operations = [
        json.loads(line)["argv"]
        for line in launch_probe.with_suffix(".runtime").read_text().splitlines()
    ]
    if driver != "local" or options:
        assert_refusal(result, "monitoring.volume", "untrusted")
        assert not infisical.calls()
        assert not any(op[0] == "run" for op in operations)
    else:
        assert result.exit_code == 0, result.output
        helper = next(op for op in operations if op[0] == "run")
        assert helper[-1] == "existing"
        assert helper[helper.index("--mount") + 1].endswith(",readonly")
        assert "--user=65534:65534" in helper


@pytest.mark.parametrize(
    ("metadata", "trusted"),
    [
        ({"Driver": "local", "Options": None}, True),
        ({"Driver": "local", "Options": {}}, True),
        ({"Driver": "local", "Options": {"o": "bind", "device": "/checkout"}}, False),
        ({"Driver": "plugin", "Options": None}, False),
        ({"Driver": "local"}, False),
        ({"Options": None}, False),
        ([], False),
    ],
)
def test_runtime_volume_metadata_requires_plain_local_storage(
    metadata: object, trusted: bool
) -> None:
    from metrics_book.secrets.runtime import check_volume_metadata

    if trusted:
        check_volume_metadata(metadata)
    else:
        with pytest.raises(RefusalError) as refused:
            check_volume_metadata(metadata)
        (refusal,) = refused.value.refusals
        assert (refusal.code, refusal.field, refusal.value) == (
            "secrets.refused",
            "monitoring.volume",
            "untrusted",
        )


@pytest.mark.parametrize(
    "case",
    [
        "clean",
        "bind",
        "volume_at_config",
        "volume_at_rt",
        "volume_at_data",
        "volume_on_exporter",
    ],
)
def test_runtime_check_refuses_real_compose_checkout_binds(
    subprocess: ModuleType,
    project: Path,
    infisical: Fake,
    mb: Mb,
    docker_endpoint: str,
    monkeypatch: pytest.MonkeyPatch,
    case: str,
) -> None:
    from metrics_book.dev.identity import derive_dev_identity
    from metrics_book.monitoring_config import render_monitoring
    from metrics_book.monitoring_paths import RUNTIME
    from metrics_book.secrets.manifest import NATIVE_MONITORS
    from metrics_book.secrets.runtime import IMAGE, prepare, snapshot

    name = derive_dev_identity(project, namespace="").project_name
    path = project / "stack.yml"
    path.write_text(path.read_text().replace("acme_shop", name))
    render_monitoring(project, project / RUNTIME)
    environment = {"PATH": os.environ["PATH"], "DOCKER_HOST": docker_endpoint}
    monkeypatch.setenv("DOCKER_HOST", docker_endpoint)
    monkeypatch.delenv("COMPOSE_PROJECT_NAME", raising=False)
    source = project / "public-runtime"
    source.mkdir()
    (source / "config").write_text("synthetic-public-config")
    model = project / "probe.yml"
    services = {}
    volumes: dict[str, dict[str, object]] = {}
    bound = False
    argv = [
        "docker",
        "compose",
        "--env-file",
        "/dev/null",
        "--project-name",
        name,
        "--file",
        str(model),
    ]
    try:
        for service in NATIVE_MONITORS:
            volume, payload = snapshot(project, name, service)
            spec: dict[str, Any] = {
                "image": IMAGE,
                "network_mode": "none",
                "command": ["python", "-c", "import time; time.sleep(300)"],
                "user": "65534:65534",
                "read_only": True,
                "cap_drop": ["ALL"],
                "security_opt": ["no-new-privileges:true"],
                "mem_limit": "32m",
                "cpus": 0.25,
                "pids_limit": 32,
                "healthcheck": {
                    "test": ["CMD", "python", "-c", "import os; os.kill(1, 0)"]
                },
            }
            if volume:
                if case == "volume_at_config" and service == "gatus":
                    volumes[volume] = {
                        "name": volume,
                        "driver": "local",
                        "driver_opts": {
                            "type": "none",
                            "o": "bind",
                            "device": str(source),
                        },
                    }
                else:
                    volumes[volume] = {"external": True, "name": volume}
                    prepare(volume, payload, environment)
                spec["labels"] = {"io.metricsbook.monitoring_runtime": volume}
                spec["volumes"] = [
                    {
                        "type": "volume",
                        "source": volume,
                        "target": "/config",
                        "read_only": True,
                    }
                ]
            if case == "bind" and service == "gatus":
                spec["volumes"] = [
                    {
                        "type": "bind",
                        "source": str(source),
                        "target": "/config",
                        "read_only": True,
                    }
                ]
            target = {
                "volume_at_rt": ("gatus", "/rt"),
                "volume_at_data": ("gatus", "/data"),
                "volume_on_exporter": ("postgres_exporter", "/rt"),
            }.get(case)
            if target and target[0] == service:
                spec.setdefault("volumes", []).append(
                    {"type": "volume", "source": "checkout", "target": target[1]}
                )
                if case == "volume_at_rt":
                    spec["environment"] = {"GATUS_CONFIG_PATH": "/rt"}
                bound = True
            services[service] = spec
        if bound:
            volumes["checkout"] = {
                "driver": "local",
                "driver_opts": {"type": "none", "o": "bind", "device": str(source)},
            }
        model.write_text(yaml.safe_dump({"services": services, "volumes": volumes}))
        subprocess.run(
            [*argv, "up", "--detach"],
            env=environment,
            capture_output=True,
            check=True,
            timeout=120,
        )
        result = mb("check", "--runtime", "--json")
        assert result.exit_code == int(case != "clean"), result.output
        if case == "bind":
            assert_refusal(result, "monitoring.runtime.bind", 1)
            assert "mb secrets start" in result.output
        elif case != "clean":
            assert_refusal(result, "monitoring.volume", "untrusted")
        else:
            assert json.loads(result.stdout)["checked"] == 5
        assert not infisical.calls()
        assert "synthetic-public-config" not in result.output
    finally:
        if model.exists():
            subprocess.run(
                [*argv, "down", "--volumes"],
                env=environment,
                capture_output=True,
                check=True,
                timeout=120,
            )
        for volume in volumes:
            if not volumes[volume].get("external"):
                continue
            subprocess.run(
                ["docker", "volume", "rm", volume],
                env=environment,
                capture_output=True,
                check=True,
                timeout=120,
            )


@pytest.mark.parametrize("damage", ["file_owner", "root_owner", "root_mode"])
def test_runtime_volume_verifies_ownership_and_root_mode(
    subprocess: ModuleType,
    docker_endpoint: str,
    damage: str,
) -> None:
    from uuid import uuid4

    from metrics_book.secrets.runtime import IMAGE, prepare

    name = "mb_host_launch_runtime_" + uuid4().hex
    environment = {"PATH": os.environ["PATH"], "DOCKER_HOST": docker_endpoint}
    payload = json.dumps({"config": ["synthetic-public-config", 0o644]}).encode()
    scripts = {
        "file_owner": "os.chown('/runtime/config', 65534, 65534)",
        "root_owner": "os.chown('/runtime', 65534, 65534)",
        "root_mode": "os.chmod('/runtime', 0o777)",
    }
    try:
        prepare(name, payload, environment)
        subprocess.run(
            [
                "docker",
                "run",
                "--rm",
                "--name",
                name + "_damage",
                "--network",
                "none",
                "--read-only",
                "--cap-drop=ALL",
                "--cap-add=CHOWN",
                "--mount",
                f"type=volume,src={name},dst=/runtime",
                IMAGE,
                "python",
                "-c",
                "import os; " + scripts[damage],
            ],
            env=environment,
            capture_output=True,
            check=True,
            timeout=120,
        )
        with pytest.raises(RefusalError) as refused:
            prepare(name, payload, environment)
        assert refused.value.refusals[0].field == "monitoring.volume"
    finally:
        subprocess.run(
            ["docker", "volume", "rm", name],
            env=environment,
            capture_output=True,
            check=True,
            timeout=120,
        )


def test_empty_runtime_volume_names_a_passing_recovery(
    subprocess: ModuleType,
    docker_endpoint: str,
) -> None:
    from uuid import uuid4

    from metrics_book.secrets.runtime import prepare

    name = "mb_host_launch_runtime_" + uuid4().hex
    environment = {"PATH": os.environ["PATH"], "DOCKER_HOST": docker_endpoint}
    payload = json.dumps({"config": ["synthetic-public-config", 0o644]}).encode()

    def docker(*args: str) -> None:
        subprocess.run(
            ["docker", *args],
            env=environment,
            capture_output=True,
            check=True,
            timeout=120,
        )

    try:
        docker("volume", "create", name)
        with pytest.raises(RefusalError) as refused:
            prepare(name, payload, environment)
        suggestion = refused.value.refusals[0].suggestion
        assert f"docker volume rm {name}" in suggestion
        assert "unused" in suggestion
        assert "mb secrets start" in suggestion
        docker("volume", "rm", name)
        prepare(name, payload, environment)
        prepare(name, payload, environment)
    finally:
        docker("volume", "rm", name)


@pytest.mark.parametrize(
    "provider_type", [EnvProvider, SopsProvider, InfisicalProvider]
)
def test_providers_expose_no_obsolete_launch_transport(provider_type: type) -> None:
    import metrics_book.secrets.providers as providers

    assert not hasattr(providers, "_exec_container_argv")
    assert not hasattr(providers, "SIGN_IN_AND_EXEC")
    assert not hasattr(provider_type, "exec_env_argv")
    assert not hasattr(provider_type, "run_argv")


def test_start_and_init_document_independent_host_settings(
    mb: Mb,
    infisical: Fake,
) -> None:
    help_result = mb("start", "--help")
    init_result = mb("init", "--json")
    assert help_result.exit_code == init_result.exit_code == 0
    steps = " ".join(json.loads(init_result.stdout)["steps"])
    for setting in ("MB_INFISICAL_DOMAIN", "MB_ALERT_SMARTHOST"):
        assert setting in help_result.output
        assert setting in steps
    assert "outside" in help_result.output and "outside the project" in steps
    assert "Never derive" in help_result.output and "Never derive" in steps
    assert not infisical.calls()


@pytest.mark.parametrize(
    "defect",
    [
        "valid",
        "absent",
        "partial",
        "duplicates",
        "other_project",
        "project_setting",
        "generic",
        "label",
        "writable",
        "no_mount",
        "overlay",
        "driver",
        "options",
        "ps_failure",
        "inspect_failure",
        "volume_inspect_failure",
    ],
)
def test_runtime_check_requires_complete_monitor_mount_metadata(
    project: Path,
    infisical: Fake,
    mb: Mb,
    monkeypatch: pytest.MonkeyPatch,
    defect: str,
) -> None:
    from metrics_book.secrets.manifest import NATIVE_MONITORS

    directory = project / "runtime-docker"
    directory.mkdir()
    records = {}
    identifiers = {}
    for index, service in enumerate(NATIVE_MONITORS, 1):
        identifier = f"{index:064x}"
        identifiers[service] = [identifier]
        name = f"mb_acme_shop_{service}_monitoring_runtime_" + "a" * 64
        records[identifier] = {
            "mounts": []
            if service == "postgres_exporter"
            else [
                {
                    "Type": "volume",
                    "Destination": "/config",
                    "Name": name,
                    "RW": False,
                }
            ],
            "runtime": name,
        }
    first = records[identifiers["victoriametrics"][0]]
    metadata = {"Driver": "local", "Options": None}
    if defect == "absent":
        identifiers = {}
    elif defect == "partial":
        identifiers.pop("gatus")
    elif defect == "duplicates":
        identifiers["gatus"] *= 2
    elif defect == "project_setting":
        monkeypatch.setenv("COMPOSE_PROJECT_NAME", "different_project")
    elif defect == "generic":
        first["mounts"][0]["Name"] = first["runtime"] = "generic_runtime"
    elif defect == "label":
        first["runtime"] = "different_runtime"
    elif defect == "writable":
        first["mounts"][0]["RW"] = True
    elif defect == "no_mount":
        first["mounts"] = []
    elif defect == "overlay":
        first["mounts"].append(
            {"Type": "volume", "Destination": "/config/entrypoint.sh"}
        )
    elif defect == "driver":
        metadata["Driver"] = "untrusted_plugin"
    elif defect == "options":
        metadata["Options"] = {"type": "none", "o": "bind", "device": str(project)}
    marker = project / "runtime-calls"
    script = directory / "docker"
    docker_project = "different_project" if defect == "other_project" else "acme_shop"
    script.write_text(
        f"#!{sys.executable}\nimport json, pathlib, sys\n"
        f"ids={identifiers!r}\nrecords={records!r}\nmetadata={metadata!r}\n"
        f"project_name={docker_project!r}\ndefect={defect!r}\n"
        f"pathlib.Path({str(marker)!r}).touch()\na=sys.argv[1:]\n"
        "if defect=='ps_failure' and a[0]=='ps': sys.exit(19)\n"
        "if defect=='inspect_failure' and a[0]=='inspect': sys.exit(19)\n"
        "if defect=='volume_inspect_failure' "
        "and a[:2]==['volume','inspect']: sys.exit(19)\n"
        "if a[0]=='ps':\n"
        "    prefix='label=com.docker.compose.service='\n"
        "    service=next(x[len(prefix):] for x in a if x.startswith(prefix))\n"
        "    expected='label=com.docker.compose.project='+project_name\n"
        "    print('\\n'.join(ids.get(service,[])) if expected in a else '')\n"
        "elif a[0]=='inspect':\n"
        "    r=records[a[-1]]\n"
        "    print(json.dumps(r))\n"
        "elif a[:2]==['volume','inspect']: print(json.dumps(metadata))\n"
        "else: sys.exit(3)\n"
    )
    script.chmod(0o755)
    monkeypatch.setenv("PATH", str(directory) + os.pathsep + os.environ["PATH"])
    if defect not in {"other_project", "project_setting"}:
        monkeypatch.delenv("COMPOSE_PROJECT_NAME", raising=False)
    result = mb("check", "--runtime", "--json")
    assert result.exit_code == int(defect != "valid"), result.output
    if defect == "valid":
        assert json.loads(result.stdout)["checked"] == 5
    else:
        field = (
            "COMPOSE_PROJECT_NAME"
            if defect == "project_setting"
            else "monitoring.runtime.missing"
            if defect in {"absent", "partial", "duplicates", "other_project"}
            else "monitoring.volume"
        )
        document = json.loads(result.stdout)
        assert document["error"]
        refusal = document["refusals"][0]
        assert refusal["field"] == field
        assert refusal["code"] == "secrets.refused"
        assert "mb secrets" in refusal["suggestion"]
        if defect == "project_setting":
            assert "retry mb secrets check --runtime" in refusal["suggestion"]
            assert not marker.exists()
        elif defect not in {"absent", "partial", "duplicates", "other_project"}:
            assert "victoriametrics" in refusal["suggestion"]
            assert "retry mb secrets check --runtime" in refusal["suggestion"]
        if defect.endswith("failure"):
            assert "Restore Docker" in refusal["suggestion"]
        elif defect in {"driver", "options"}:
            assert "unused" in refusal["suggestion"]
            assert "remove" in refusal["suggestion"].lower()
            assert (
                "mb_acme_shop_victoriametrics_monitoring_runtime_"
                in refusal["suggestion"]
            )
    assert not infisical.calls()


@pytest.mark.parametrize("provider", ["env", "sops"])
def test_runtime_check_refuses_providers_that_use_reviewed_binds(
    project: Path,
    infisical: Fake,
    mb: Mb,
    launch_probe: Path,
    provider: str,
) -> None:
    (project / "stack.yml").write_text(stack_yml(provider))
    result = mb("check", "--runtime", "--json")
    assert result.exit_code == 1
    assert_refusal(result, "secrets.provider", provider)
    assert "without --runtime" in result.output
    assert not launch_probe.with_suffix(".runtime").exists()
    assert not infisical.calls()
