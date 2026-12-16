"""Prove the anonymous sample deployment using only the installed wheel's mb."""

import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import time
from collections.abc import Iterator
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import httpx
import pytest
import yaml
from e2e_support import CORE_ROOT, docker_builds, docker_endpoint, run

from metrics_book.checks.changes import all_files
from metrics_book.dev.brand_image import stage_brand
from metrics_book.dev.identity import derive_dev_identity
from metrics_book.remote.key_material import generate_key

STATE = CORE_ROOT / ".metrics_book/state/demo-project"
PAGE = "management/overview"


@dataclass(frozen=True)
class Demo:
    root: Path
    mb: Path
    environment: dict[str, str]
    compose: list[str]
    origin: str
    images: dict[str, str]
    sample_look: Path

    def cli(self, *arguments: str, expected: int = 0) -> dict[str, Any]:
        document: dict[str, Any] = json.loads(
            command(
                [str(self.mb), *arguments, "--json"],
                self.root,
                self.environment,
                expected=expected,
            )
        )
        return document


def command(
    arguments: list[str],
    cwd: Path,
    environment: dict[str, str],
    *,
    expected: int = 0,
    stdin: str | None = None,
) -> str:
    started = time.monotonic()
    completed = subprocess.run(
        arguments,
        cwd=cwd,
        env=environment,
        input=stdin,
        capture_output=True,
        text=True,
        check=False,
        timeout=3600,
    )
    # Retain command metadata, never arbitrary child output or generated secrets.
    with (STATE / "commands.jsonl").open("a") as record:
        record.write(
            json.dumps(
                dict(
                    argv=arguments,
                    exit_code=completed.returncode,
                    seconds=round(time.monotonic() - started, 2),
                )
            )
            + "\n"
        )
    if completed.returncode != expected:
        status = safe_compose_status(arguments, cwd, environment)
        if "all predefined address pools" in completed.stderr:
            status = "Docker address pools exhausted by other stacks on the machine"
        if "Bind for" in completed.stderr and "already allocated" in completed.stderr:
            status = "Docker host port already allocated"
        details = (
            f"; {failed_json_details(completed.stdout)}"
            if arguments and Path(arguments[0]).name == "mb" and "--json" in arguments
            else ""
        )
        pytest.fail(
            f"{arguments[:4]} exited {completed.returncode}, expected {expected}; "
            f"{status}{details}; child output withheld to protect credentials"
        )
    return completed.stdout


def failed_json_details(output: str) -> str:
    try:
        document = json.loads(output)
    except json.JSONDecodeError:
        return "mb JSON diagnostics unavailable"
    if not isinstance(document, dict):
        return "mb JSON diagnostics unavailable"

    failed_checks = [
        f"{entry['code']}:{entry['field']}"
        for entry in document.get("checks", [])
        if isinstance(entry, dict)
        and entry.get("passed") is False
        and isinstance(entry.get("code"), str)
        and isinstance(entry.get("field"), str)
    ]
    refusals = [
        f"{entry['code']}:{entry['field']}"
        for entry in document.get("refusals", [])
        if isinstance(entry, dict)
        and isinstance(entry.get("code"), str)
        and isinstance(entry.get("field"), str)
    ]
    findings = [
        f"{finding['code']}:{finding['file']}"
        for entry in document.get("checks", [])
        if isinstance(entry, dict) and entry.get("passed") is False
        for finding in entry.get("findings", [])
        if isinstance(finding, dict)
        and isinstance(finding.get("code"), str)
        and isinstance(finding.get("file"), str)
    ]
    findings += [
        f"{code}:{file}"
        for entry in document.get("checks", [])
        if isinstance(entry, dict)
        and entry.get("passed") is False
        and entry.get("field") == "sql/sqlfluff_lint"
        for file, code in re.findall(
            r"(?m)^([\w./-]+\.sql):\d+: ([A-Z]+[0-9]*):", entry.get("output_tail", "")
        )
    ]
    reasons = [
        reason
        for entry in document.get("checks", [])
        if isinstance(entry, dict)
        and entry.get("passed") is False
        and entry.get("field") in {"sql/sqlfluff_lint", "sql/dbt_rules"}
        for reason in re.findall(
            r"(?m)^(?:[\w./-]+: [^:\n]+: )?((?:SQLFLUFF|DBT_TOOL)_FAILED "
            r"exit_code=(?:-?\d+|unavailable)(?: exception=[A-Za-z]+)?)(?=\s|$)",
            entry.get("output_tail", ""),
        )
    ]
    return (
        f"checks={','.join(failed_checks) or 'none'}; "
        f"findings={','.join(findings) or 'none'}; "
        f"refusals={','.join(refusals) or 'none'}; "
        f"reasons={','.join(reasons) or 'none'}"
    )


def safe_compose_status(
    arguments: list[str], cwd: Path, environment: dict[str, str]
) -> str:
    """Report container state only when Compose fails, never its log output."""
    try:
        command_index = arguments.index("up")
    except ValueError:
        return "child output withheld to protect credentials"
    status = subprocess.run(
        [*arguments[:command_index], "ps", "--all", "--format", "json"],
        cwd=cwd,
        env=environment,
        capture_output=True,
        text=True,
        check=False,
    )
    if status.returncode:
        return "Compose status unavailable"
    containers: list[str] = []
    for line in status.stdout.splitlines():
        try:
            item = json.loads(line)
        except json.JSONDecodeError:
            continue
        name = item.get("Name")
        state = item.get("State")
        health = item.get("Health")
        if isinstance(name, str) and isinstance(state, str):
            containers.append(f"{name}={state}/{health or 'no healthcheck'}")
    return "container states: " + (", ".join(containers) or "none")


def stage_docker_plugins(home: Path) -> None:
    """Expose Docker Desktop's two CLI plugins without its credential config."""
    caller_config = Path(os.environ.get("DOCKER_CONFIG", Path.home() / ".docker"))
    caller_plugins = caller_config / "cli-plugins"
    clean_plugins = home / ".docker/cli-plugins"
    for name in ("docker-buildx", "docker-compose"):
        source = caller_plugins / name
        if source.is_file():
            clean_plugins.mkdir(parents=True, exist_ok=True)
            (clean_plugins / name).symlink_to(source.resolve())


def demo_core() -> Path:
    """The copy of this checkout the demo builds its core images from.

    Its path gives the core tags an identity no group's mb dev up builds, so
    the demo can require them absent and remove them, as in a clean install.
    """
    name = f"{derive_dev_identity(CORE_ROOT).project_name}-demo-core"
    return Path(tempfile.gettempdir()).resolve() / name


def copy_core(destination: Path) -> None:
    """Copy current files with the source SHA so core runtime layers stay warm."""
    if destination.exists():
        shutil.rmtree(destination)
    run(
        [
            "git",
            "clone",
            "--quiet",
            "--shared",
            "--no-checkout",
            str(CORE_ROOT),
            str(destination),
        ]
    )
    for source in all_files(CORE_ROOT):
        target = destination / source
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(CORE_ROOT / source, target, follow_symlinks=False)


def fast_healthchecks(compose: Path) -> dict[str, Any]:
    services = yaml.safe_load(compose.read_text())["services"]

    # Keep each readiness command and its grace and failure tolerance. Only
    # polling cadence at start changes; this group makes no claim about
    # production timing. A service with a start period polls every second during
    # it and at its own interval after, so postgres does not rerun its grant
    # probe each second through publish. Compose refuses start_interval without
    # start_period, so restore, which has none, polls every second throughout.
    def faster(health: dict[str, Any]) -> dict[str, Any]:
        if "start_period" in health:
            return {**health, "start_interval": "1s"}
        seconds = int(health["interval"].removesuffix("s"))
        return {**health, "interval": "1s", "retries": health["retries"] * seconds}

    return {
        name: {"healthcheck": faster(services[name]["healthcheck"])}
        for name in ("api", "postgres", "anfra", "cerbos", "restore", "restore_sandbox")
    }


def test_core_copy_keeps_the_build_commit_and_current_files(tmp_path: Path) -> None:
    destination = tmp_path / "core"
    copy_core(destination)
    assert run(["git", "rev-parse", "HEAD"], cwd=destination) == run(
        ["git", "rev-parse", "HEAD"], cwd=CORE_ROOT
    )
    for name in (
        "apps/api/Dockerfile",
        "stack/runner/Dockerfile",
        "stack/e2e/test_demo_project.py",
    ):
        copied = destination / name
        original = CORE_ROOT / name
        assert copied.read_bytes() == original.read_bytes()
        copied.write_bytes(b"changed in the disposable copy")
        assert copied.read_bytes() != original.read_bytes()


def test_demo_health_polling_keeps_readiness_and_failure_tolerance() -> None:
    compose = CORE_ROOT / "stack/compose.yml"
    services = yaml.safe_load(compose.read_text())["services"]
    overrides = fast_healthchecks(compose)
    assert set(overrides) == {
        "api",
        "postgres",
        "anfra",
        "cerbos",
        "restore",
        "restore_sandbox",
    }
    for name, override in overrides.items():
        original = services[name]["healthcheck"]
        health = override["healthcheck"]
        assert health["test"] == original["test"]
        assert health["timeout"] == original["timeout"]
        assert health.get("start_period") == original.get("start_period")
        if "start_period" in original:
            assert health["start_interval"] == "1s"
            assert health["interval"] == original["interval"]
            assert health["retries"] == original["retries"]
        else:
            assert "start_interval" not in health
            assert health["interval"] == "1s"
            assert health["retries"] == original["retries"] * int(
                original["interval"].removesuffix("s")
            )
    assert "start_period" not in services["restore"]["healthcheck"]


@pytest.fixture(scope="module")
def demo(installed_wheel: Path, docker_engine: None) -> Iterator[Demo]:
    STATE.mkdir(parents=True, exist_ok=True)
    (STATE / "commands.jsonl").write_text("")
    environment = {
        name: os.environ[name] for name in ("PATH", "LANG", "TZ") if name in os.environ
    }
    assert shutil.which("node", path=environment.get("PATH"))
    environment["SOURCES__SAMPLE_ECOMMERCE__SCALE"] = "0.01"
    environment["DOCKER_HOST"] = docker_endpoint()
    prefix = f"{derive_dev_identity(CORE_ROOT).project_name}-demo-"
    with tempfile.TemporaryDirectory(prefix=prefix) as temporary:
        scratch = Path(temporary)
        assert not scratch.is_relative_to(CORE_ROOT)
        project_name = scratch.name
        clean_home = scratch / "home"
        clean_home.mkdir(mode=0o700)
        stage_docker_plugins(clean_home)
        environment["HOME"] = str(clean_home)
        environment["XDG_CONFIG_HOME"] = str(clean_home / ".config")
        mb = installed_wheel
        copy_core(demo_core())
        core_tag = derive_dev_identity(demo_core(), namespace="").project_name
        core_images = [
            f"metrics-book-{service}:{core_tag}" for service in ("api", "jobs")
        ]
        # These exact tags belong to this checkout's disposable core copy.
        for image in core_images:
            if command(
                ["docker", "image", "ls", "--quiet", image], scratch, environment
            ).strip():
                command(["docker", "image", "rm", image], scratch, environment)
        assert not command(
            [
                "docker",
                "volume",
                "ls",
                "--quiet",
                "--filter",
                f"label=com.docker.compose.project={project_name}",
            ],
            scratch,
            environment,
        ).strip(), "the demo requires fresh volumes"
        images: dict[str, str] = {}
        compose: list[str] = []
        try:
            root = scratch / "metrics-book-demo"
            sample_look_root = scratch / "sample-look"
            command(
                [
                    str(mb),
                    "init",
                    str(sample_look_root),
                    "--name",
                    "demo_sample_look",
                    # mb check refuses the placeholder review owner.
                    "--code-owner",
                    "@demo-owner",
                    "--json",
                ],
                scratch,
                environment,
            )
            command(
                [str(mb), "templates", "look", "ecommerce", "--json"],
                sample_look_root,
                environment,
            )
            sample_look = stage_brand(sample_look_root)
            command(
                [
                    *(str(mb), "init", str(root), "--name", "metrics_book_demo"),
                    *("--code-owner", "@demo-owner", "--json"),
                ],
                scratch,
                environment,
            )
            command(
                [str(mb), "templates", "install", "ecommerce", "--json"],
                root,
                environment,
            )
            command(
                [str(mb), "templates", "look", "ecommerce", "--json"],
                root,
                environment,
            )
            settings = root / "stack.yml"
            # Text edits preserve checks.off rather than YAML 1.1's boolean key.
            settings.write_text(
                re.sub(
                    r"^search:\n(?:[ \t].*(?:\n|$))*",
                    "",
                    settings.read_text().replace("provider: sops", "provider: env"),
                    flags=re.MULTILINE,
                )
            )
            (root / "access/anonymous.yml").write_text("version: 1\nroles: [viewer]\n")
            command(["git", "add", "."], root, environment)
            command(
                [
                    "git",
                    "-c",
                    "user.name=demo-test",
                    "-c",
                    "user.email=demo@localhost",
                    "commit",
                    "-m",
                    "Open the sample demo",
                ],
                root,
                environment,
            )
            installed = Demo(root, mb, environment, [], "", {}, sample_look)
            assert installed.cli(
                "check", "--only", "project_files", "--only", "anonymous_access"
            )["ok"]
            with docker_builds():
                core_build = installed.cli("build", "--core", str(demo_core()))
            assert len(core_build["images"]) == 4
            images.update(core_build["images"])
            host_env = scratch / "demo.env"
            override = scratch / "demo.override.yml"
            installed.cli(
                "secrets",
                "provision",
                "--host-env",
                str(host_env),
                "--compose-override",
                str(override),
            )
            overlay = yaml.safe_load(override.read_text())
            for name, health in fast_healthchecks(root / "compose.yml").items():
                overlay["services"].setdefault(name, {}).update(health)
            overlay["services"]["jobs"]["environment"][
                "SOURCES__SAMPLE_ECOMMERCE__SCALE"
            ] = environment["SOURCES__SAMPLE_ECOMMERCE__SCALE"]
            api = overlay["services"]["api"]
            api["environment"]["NODE_ENV"] = "development"
            api["environment"]["ANONYMOUS_DISK_PATH"] = "/anonymous-disk"
            api["tmpfs"] = ["/anonymous-disk:size=64k,uid=10001,gid=10001,mode=0700"]
            override.write_text(yaml.safe_dump(overlay))
            with socket.socket() as listener:
                listener.bind(("127.0.0.1", 0))
                port = listener.getsockname()[1]
            origin = f"http://127.0.0.1:{port}"
            # Reuse dev's narrow subnets without its authentication overlay.
            networks = yaml.safe_load(
                (CORE_ROOT / "stack/dev/compose.dev.yml").read_text()
            )["networks"]
            network_override = scratch / "networks.yml"
            network_override.write_text(yaml.safe_dump({"networks": networks}))
            subnet = (
                int(derive_dev_identity(root).project_name.removeprefix("mb_"), 16)
                % 65536
            )
            environment["MB_DEV_SUBNET_PREFIX"] = f"10.{subnet // 256}.{subnet % 256}"
            backups = scratch / "backups"
            backups.mkdir(mode=0o700)
            if os.getuid() == 0:
                os.chown(backups, 1001, -1)
            with host_env.open("a") as destination:
                destination.write(
                    "\n"
                    + "\n".join(
                        [
                            "ALLOW_ANONYMOUS_ACCESS=1",
                            f"PUBLIC_BASE_URL={origin}",
                            f"MB_API_PORT={port}",
                            "TRUSTED_PROXIES=127.0.0.1/32",
                            f"BACKUP_PATH={backups}",
                            *(f"{name}={image}" for name, image in images.items()),
                        ]
                    )
                    + "\n"
                )
            compose = [
                "docker",
                "compose",
                "-p",
                project_name,
                "--env-file",
                str(host_env),
                "-f",
                "compose.yml",
                "-f",
                str(override),
                "-f",
                str(network_override),
            ]
            # No test labels: docs/operations/public-demo.md keeps a proof's
            # volumes and never removes one by script, and a label would let
            # the session's cleanup and mb dev clean remove them.
            command([*compose, "up", "-d", "--wait"], root, environment)
            status = command(
                [*compose, "ps", "--format", "json", "restore"], root, environment
            )
            assert json.loads(status)["Health"] == "healthy"
            # Only the public half enters the disposable database. No login or
            # credential from the operator's machine reaches this fixture.
            key = generate_key()
            command(
                [
                    *compose,
                    "exec",
                    "-T",
                    "api",
                    "node",
                    "--input-type=module",
                    "-e",
                    """import pg from 'pg';
const input = [];
for await (const chunk of process.stdin) input.push(chunk);
const key = JSON.parse(Buffer.concat(input).toString());
const client = new pg.Client({connectionString: process.env.MIGRATOR_DATABASE_URL});
await client.connect();
try {
  await client.query(
    `insert into service_account_key (client_id,kid,slot,public_jwk,created_by)
     values ($1,$2,1,$3,$4)`,
    ['sa:report_preview',key.kid,key,'demo-test']);
} finally { await client.end(); }
""",
                ],
                root,
                environment,
                stdin=json.dumps(key.public_jwk),
            )
            # This insert is the headless stand-in for a bootstrap admin's
            # access:write grant and `mb sa keygen report_preview`.
            with host_env.open("a") as destination:
                destination.write(
                    "REPORT_PREVIEW_PRIVATE_JWK='" + json.dumps(key.private_jwk) + "'\n"
                )
            mapping = yaml.safe_load(override.read_text())
            mapping["services"]["jobs"]["environment"]["REPORT_PREVIEW_PRIVATE_JWK"] = (
                "${REPORT_PREVIEW_PRIVATE_JWK}"
            )
            override.write_text(yaml.safe_dump(mapping))
            command([*compose, "up", "-d", "--wait", "jobs"], root, environment)
            command(
                [
                    *compose,
                    "exec",
                    "-T",
                    "jobs",
                    "with_secrets.sh",
                    "jobs",
                    "--",
                    "mbr",
                    "run",
                    "chain",
                    "--trigger",
                    "deploy",
                ],
                root,
                environment,
            )
            yield Demo(root, mb, environment, compose, origin, images, sample_look)
        finally:
            if compose:
                command([*compose, "down"], root, environment)
            for image in [*images.values(), *core_images]:
                if command(
                    ["docker", "image", "ls", "--quiet", image], scratch, environment
                ).strip():
                    command(["docker", "image", "rm", image], scratch, environment)
            volumes = command(
                [
                    "docker",
                    "volume",
                    "ls",
                    "--quiet",
                    "--filter",
                    f"label=com.docker.compose.project={project_name}",
                ],
                scratch,
                environment,
            ).splitlines()
            (STATE / "leftovers.json").write_text(json.dumps(volumes) + "\n")
            print("LEFTOVERS: " + ", ".join(volumes))
            shutil.rmtree(demo_core())


def test_sample_look(demo: Demo) -> None:
    response = httpx.get(demo.origin + "/", trust_env=False, timeout=None)
    assert response.status_code == 200
    served = httpx.get(
        demo.origin + "/brand/palette.css", trust_env=False, timeout=None
    )
    assert served.status_code == 200
    assert served.content == (demo.sample_look / "palette.css").read_bytes()
    metadata = httpx.get(
        demo.origin + "/brand/brand.json", trust_env=False, timeout=None
    )
    assert metadata.status_code == 200
    assert metadata.content == (demo.sample_look / "brand.json").read_bytes()


def test_anonymous_identity(demo: Demo) -> None:
    response = httpx.get(demo.origin + "/api/v1/me", trust_env=False, timeout=None)
    assert response.status_code == 200
    assert response.json()["kind"] == "anonymous"


def test_wheel_cli_lists_metrics_without_a_credential(demo: Demo) -> None:
    listed = demo.cli("metric", "list", "--url", demo.origin)
    assert listed["ok"]
    assert "total_net_sales_excl_vat" in {
        metric["name"] for metric in listed["data"]["metrics"]
    }


def test_connector_lists_tools(demo: Demo) -> None:
    response = httpx.post(
        demo.origin + "/api/mcp",
        trust_env=False,
        timeout=None,
        headers={"Accept": "application/json, text/event-stream"},
        json={"jsonrpc": "2.0", "id": 1, "method": "tools/list"},
    )
    assert response.status_code == 200
    messages = [
        json.loads(line[6:])
        for line in response.text.splitlines()
        if line.startswith("data: ")
    ]
    answer = messages[0] if messages else response.json()
    assert "query" in {tool["name"] for tool in answer["result"]["tools"]}


def test_rest_answers_a_closed_month(demo: Demo) -> None:
    response = httpx.post(
        demo.origin + "/api/v1/query",
        trust_env=False,
        timeout=None,
        json={
            "dataset": "ecommerce_sales",
            "aql": (
                "explore { measures { total_net_sales_excl_vat } dimensions { month: "
                "dim_ecommerce_high_level__dates.calendar_date | month() } "
                "filters { dim_ecommerce_high_level__dates.calendar_date "
                "| month() == @2026-09-01 } }"
            ),
        },
    )
    assert response.status_code == 200
    records = response.json()["result"]["records"]
    assert len(records) == 1
    assert records[0][0].startswith("2026-09-01")
    assert float(records[0][1]) > 0


def test_anonymous_visitor_sees_the_customer_email_masked(demo: Demo) -> None:
    customers = "dim_customers_base__customers"
    response = httpx.post(
        demo.origin + "/api/v1/query",
        trust_env=False,
        timeout=None,
        json={
            "dataset": "ecommerce_customers",
            "aql": (
                "explore { dimensions { "
                f"customer_email: {customers}.customer_email }} }}"
            ),
            "limit": 20,
        },
    )
    assert response.status_code == 200, response.text
    records = response.json()["result"]["records"]
    assert records
    for (email,) in records:
        assert re.fullmatch(r"h_[0-9a-f]{16}", email), email
    refused = httpx.post(
        demo.origin + "/api/v1/query",
        trust_env=False,
        timeout=None,
        json={
            "dataset": "ecommerce_customers",
            "aql": (
                f"explore {{ dimensions {{ customer_id: {customers}.customer_id }} "
                f"filters {{ {customers}.customer_email == 'a@example.com' }} }}"
            ),
        },
    )
    assert refused.status_code == 403
    assert refused.json()["error"] == "masked_field_filter"


def test_anonymous_preview_is_a_png(demo: Demo) -> None:
    response = httpx.get(
        f"{demo.origin}/api/v1/pages/{PAGE}/preview?theme=dark",
        trust_env=False,
        timeout=None,
    )
    assert response.status_code == 200
    assert response.headers["content-type"] == "image/png"
    assert response.content.startswith(b"\x89PNG\r\n\x1a\n")


def test_admin_is_closed(demo: Demo) -> None:
    assert (
        httpx.get(
            demo.origin + "/api/v1/admin/people", trust_env=False, timeout=None
        ).status_code
        == 401
    )


def test_anonymous_cannot_write_or_read_ops(demo: Demo) -> None:
    write = httpx.post(
        demo.origin + "/api/v1/admin/access/changes",
        trust_env=False,
        timeout=None,
        json={},
    )
    ops = httpx.get(demo.origin + "/api/v1/ops/metrics", trust_env=False, timeout=None)
    assert write.status_code == 401
    assert ops.status_code == 401


def test_mcp_client_registration_is_disabled(demo: Demo) -> None:
    response = httpx.post(
        demo.origin + "/api/auth/oauth2/register",
        trust_env=False,
        timeout=None,
        json={
            "client_name": "anonymous-demo-probe",
            "redirect_uris": ["https://example.invalid/callback"],
            "token_endpoint_auth_method": "none",
        },
    )
    assert response.status_code == 404


def test_bad_bearer_is_not_rescued(demo: Demo) -> None:
    assert (
        httpx.get(
            demo.origin + "/api/v1/me",
            trust_env=False,
            timeout=None,
            headers={"Authorization": "Bearer bad-token"},
        ).status_code
        == 401
    )


def test_no_paid_key_applies(demo: Demo) -> None:
    listed = demo.cli("secrets", "list")
    api_names = {entry["name"] for entry in listed["containers"]["api"]}
    assert "DATABASE_URL" in api_names
    names = {
        entry["name"] for entries in listed["containers"].values() for entry in entries
    }
    assert names.isdisjoint({"OPENAI_API_KEY", "GEMINI_API_KEY"})


def test_preview_private_key_is_jobs_only(demo: Demo) -> None:
    containers = command(
        [*demo.compose, "ps", "-q", "--all"], demo.root, demo.environment
    ).splitlines()
    assert containers
    found: set[str] = set()
    for container in containers:
        service, status = (
            command(
                [
                    "docker",
                    "inspect",
                    "--format",
                    '{{index .Config.Labels "com.docker.compose.service"}}|'
                    '{{range .Config.Env}}{{if eq (index (split . "=") 0) '
                    '"REPORT_PREVIEW_PRIVATE_JWK"}}present{{end}}{{end}}',
                    container,
                ],
                demo.root,
                demo.environment,
            )
            .strip()
            .split("|", 1)
        )
        found.add(service)
        present = status == "present"
        assert present == (service == "jobs")
    assert "jobs" in found


def test_wheel_refuses_a_one_byte_semantic_change(demo: Demo) -> None:
    path = next((demo.root / "semantic").rglob("*.aml"))
    original = path.read_bytes()
    try:
        path.write_bytes(original + b" ")
        refused = demo.cli("build", "--core", str(demo_core()), expected=1)
        assert any(
            item["code"] == "anonymous_not_sample_project"
            and item["field"] == path.relative_to(demo.root).as_posix()
            for item in refused["refusals"]
        )
    finally:
        path.write_bytes(original)
    # The fixture built these bytes; the check mb build runs first passes again.
    restored = demo.cli("check", "--only", "anonymous_access")
    assert restored["ok"]
    assert {check["name"]: check["passed"] for check in restored["checks"]} == {
        "anonymous_access": True
    }


def test_environment_lock_closes_anonymous_access(demo: Demo) -> None:
    environment = {**demo.environment, "ALLOW_ANONYMOUS_ACCESS": "0"}
    command(
        [*demo.compose, "up", "-d", "--wait", "--force-recreate", "api"],
        demo.root,
        environment,
    )
    assert (
        httpx.get(demo.origin + "/api/v1/me", trust_env=False, timeout=None).status_code
        == 401
    )
    registration = httpx.post(
        demo.origin + "/api/auth/oauth2/register",
        trust_env=False,
        timeout=None,
        json={
            "client_name": "anonymous-demo-probe",
            "redirect_uris": ["https://example.invalid/callback"],
            "token_endpoint_auth_method": "none",
        },
    )
    assert registration.status_code != 404


def test_production_boot_requires_the_root_disk(demo: Demo) -> None:
    api_before = command(
        [*demo.compose, "ps", "-q", "api"], demo.root, demo.environment
    )
    assert api_before.strip()
    probe = [
        *demo.compose,
        "run",
        "--rm",
        "--no-deps",
        "-e",
        "NODE_ENV=production",
        "api",
        "node",
        "--input-type=module",
        "-e",
    ]
    refused = subprocess.run(
        [
            *probe,
            "await import('./dist/main.js'); process.kill(process.pid, 'SIGTERM');",
        ],
        cwd=demo.root,
        env=demo.environment,
        capture_output=True,
        text=True,
        check=False,
    )
    assert refused.returncode == 1
    assert "ANONYMOUS_DISK_PATH must be /" in refused.stderr
    # A one-shot boot probes health, which does not depend on disk admission.
    output = command(
        [
            *probe,
            """
delete process.env.ANONYMOUS_DISK_PATH;
const {loadConfig} = await import('./dist/config.js');
const {loadDatabaseProjectAccess} = await import('./dist/access/project-access.js');
const {strict: assert} = await import('node:assert');
const config = loadConfig(process.env, loadDatabaseProjectAccess);
assert.equal(config.anonymousDiskPath, '/');
assert.notEqual(config.anonymous, null);
await import('./dist/main.js');
const response = await fetch('http://127.0.0.1:3000/health');
assert.equal(response.status, 200);
console.log('production root boot passed');
process.kill(process.pid, 'SIGTERM');
""",
        ],
        demo.root,
        demo.environment,
    )
    assert "production root boot passed" in output
    assert (
        command([*demo.compose, "ps", "-q", "api"], demo.root, demo.environment)
        == api_before
    )


@pytest.mark.parametrize(
    "field,reason,prefix",
    [
        ("sql/sqlfluff_lint", "SQLFLUFF_FAILED exit_code=2", ""),
        (
            "sql/sqlfluff_lint",
            "DBT_TOOL_FAILED exit_code=unavailable exception=PermissionError",
            "",
        ),
        (
            "sql/dbt_rules",
            "DBT_TOOL_FAILED exit_code=unavailable exception=PermissionError",
            "models/a.sql: a: ",
        ),
    ],
)
def test_failed_json_diagnostics_keep_only_codes_and_fields(
    field: str, reason: str, prefix: str
) -> None:
    details = failed_json_details(
        json.dumps(
            {
                "checks": [
                    {
                        "code": "check.failed",
                        "field": field,
                        "passed": False,
                        "value": "never expose this",
                        "output_tail": (
                            "transform/other.sql:7: RF02: private detail\n"
                            "connect postgresql://warehouse:hunter2@db:5432/w "
                            "failed running seed.sql:3: ERROR: denied\n"
                            f"{prefix}{reason} private trailing detail"
                        ),
                        "findings": [
                            {
                                "code": "sql.rule",
                                "file": "transform/model.sql",
                                "what": "private finding text",
                            }
                        ],
                    },
                    {
                        "code": "check.ok",
                        "field": "access",
                        "passed": True,
                        "output_tail": "other.sql:1: RF02: private",
                        "value": "safe",
                    },
                    {
                        "code": "check.failed",
                        "field": "other",
                        "passed": False,
                        "output_tail": "DBT_TOOL_FAILED exit_code=99 exception=Private",
                    },
                ],
                "refusals": [
                    {
                        "code": "anonymous.denied",
                        "field": "semantic/x.aml",
                        "value": "private",
                    }
                ],
            }
        )
    )
    assert (
        details == f"checks=check.failed:{field},check.failed:other; "
        "findings=sql.rule:transform/model.sql"
        + (",RF02:transform/other.sql; " if field.endswith("sqlfluff_lint") else "; ")
        + "refusals=anonymous.denied:semantic/x.aml; "
        f"reasons={reason}"
    )
    assert "never expose this" not in details
    assert "private" not in details


def test_failed_sql_child_withholds_output(tmp_path: Path) -> None:
    STATE.mkdir(parents=True, exist_ok=True)
    child = tmp_path / "mb"
    child.write_text(
        f"#!{sys.executable}\n"
        "import json; print(json.dumps({'checks': [{'code': 'check.failed', "
        "'field': 'sql/sqlfluff_lint', 'passed': False, 'output_tail': "
        "'SQLFLUFF_FAILED exit_code=2 exception=CalledProcessError "
        "private output'}]})); "
        "raise SystemExit(1)\n"
    )
    child.chmod(0o700)
    with pytest.raises(pytest.fail.Exception) as failure:
        command([str(child), "check", "--json"], tmp_path, {})
    assert "SQLFLUFF_FAILED exit_code=2 exception=CalledProcessError" in str(
        failure.value
    )
    assert "private output" not in str(failure.value)
    assert "child output withheld" in str(failure.value)
