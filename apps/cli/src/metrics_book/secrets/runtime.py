"""Keep validated public monitoring bytes outside the checkout writer's control."""

import hashlib
import json
import os
import re
import stat
import subprocess
from collections.abc import Mapping
from dataclasses import replace
from pathlib import Path

import yaml

from metrics_book.assets import ASSETS
from metrics_book.monitoring_config import monitoring_content
from metrics_book.monitoring_paths import RUNTIME, validate_path
from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError, refuse
from metrics_book.secrets.providers import launch_refusal

IMAGE = (
    "python:3.13-slim@sha256:"
    "d98cc29d3266e535dd9da1099688d9cb3ca4753813571e071763d17725460962"
)
INSTALL = """
import json, os, pathlib, stat, sys
root = pathlib.Path('/runtime')
files = json.load(sys.stdin)
if sys.argv[1] == 'new':
    assert not list(root.iterdir())
    root.chmod(0o755)
    for name, (text, mode) in files.items():
        with (root / name).open('x') as output:
            output.write(text)
        (root / name).chmod(mode)
assert (root.stat().st_uid, root.stat().st_gid) == (0, 0)
assert stat.S_IMODE(root.stat().st_mode) == 0o755
assert set(os.listdir(root)) == set(files)
for name, (text, mode) in files.items():
    path = root / name
    assert stat.S_ISREG(path.lstat().st_mode) and not path.is_symlink()
    assert path.read_bytes() == text.encode()
    assert stat.S_IMODE(path.stat().st_mode) == mode
    assert (path.stat().st_uid, path.stat().st_gid) == (0, 0)
"""


def snapshot(root: Path, project: str, service: str) -> tuple[str | None, bytes]:
    runtime = root / RUNTIME
    validate_path(root, runtime, directory=True)
    expected = monitoring_content(root)
    if not runtime.is_dir():
        raise refuse(
            codes.SECRETS_REFUSED,
            "Monitoring runtime must be rendered.",
            field="monitoring.runtime",
            value="missing",
            suggestion="Run mb fmt to render monitoring, then retry mb secrets start.",
        )
    files = {}
    descriptor = os.open(runtime, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        entries = set(os.listdir(descriptor))
        for name in entries & expected.keys():
            with os.fdopen(
                os.open(
                    name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=descriptor
                ),
                "rb",
            ) as source:
                mode = os.fstat(source.fileno()).st_mode
                if not stat.S_ISREG(mode):
                    raise launch_refusal(
                        "Runtime entries must be files.",
                        "monitoring.runtime",
                        "invalid",
                    )
                files[name] = (
                    source.read(len(expected[name].encode()) + 1),
                    stat.S_IMODE(mode),
                )
    finally:
        os.close(descriptor)
    stale = entries ^ set(expected)
    stale.update(
        name
        for name, text in expected.items()
        if files.get(name) != (text.encode(), 0o755 if name.endswith(".sh") else 0o644)
    )
    if stale:
        raise refuse(
            codes.SECRETS_REFUSED,
            "Native monitoring runtime must match the installed core.",
            field="monitoring.runtime",
            value=len(stale),
            suggestion="Run mb fmt to render monitoring, then retry mb secrets start.",
        )
    if service == "alertmanager":
        configuration = yaml.safe_load(files["alertmanager.yml"][0])
        for receiver in configuration["receivers"]:
            for email in receiver.get("email_configs", []):
                trusted = os.environ.get("MB_ALERT_SMARTHOST")
                if not trusted or trusted != email["smarthost"]:
                    raise refuse(
                        codes.SECRETS_REFUSED,
                        "Email delivery requires an independently trusted smarthost.",
                        field="MB_ALERT_SMARTHOST",
                        value="missing" if not trusted else "mismatch",
                        suggestion="Set MB_ALERT_SMARTHOST as a reviewed literal "
                        "outside the project, matching alert_email_smarthost. "
                        "Never derive it "
                        "from the checkout. Retry mb secrets start.",
                    )
    core = yaml.safe_load((ASSETS / "compose.yml").read_text())
    selected = {
        Path(v["source"]).name
        for v in core["services"][service].get("volumes", [])
        if v["type"] == "bind" and v["source"].startswith("./monitoring/runtime/")
    }
    files = {n: data for n, data in files.items() if n in selected}
    if not files:
        return None, b"{}"
    payload = json.dumps(
        {n: (b.decode(), m) for n, (b, m) in sorted(files.items())}
    ).encode()
    return (
        f"mb_{project}_{service}_monitoring_runtime_{hashlib.sha256(payload).hexdigest()}",
        payload,
    )


def docker(
    arguments: list[str],
    environment: Mapping[str, str],
    data: bytes | None = None,
    *,
    required: bool = True,
) -> subprocess.CompletedProcess[bytes]:
    try:
        result = subprocess.run(
            ["docker", *arguments],
            env=environment,
            input=data if data is not None else b"",
            capture_output=True,
            timeout=300,
            check=False,
        )
        if not required or result.returncode == 0:
            return result
    except (OSError, subprocess.TimeoutExpired):
        pass
    raise launch_refusal(
        "Monitoring volume operation must succeed.", "monitoring.volume", "unavailable"
    )


def check_volume(name: str, environment: Mapping[str, str]) -> None:
    inspected = docker(["volume", "inspect", "--format={{json .}}", name], environment)
    try:
        metadata = json.loads(inspected.stdout)
    except (ValueError, UnicodeError):
        metadata = None
    check_volume_metadata(metadata)


def check_volume_metadata(metadata: object) -> None:
    if (
        not isinstance(metadata, dict)
        or metadata.get("Driver") != "local"
        or "Options" not in metadata
        or metadata.get("Options") not in (None, {})
    ):
        raise launch_refusal(
            "Runtime volume must use local storage without options.",
            "monitoring.volume",
            "untrusted",
        )


def prepare(name: str, payload: bytes, environment: Mapping[str, str]) -> None:
    exists = (
        docker(["volume", "inspect", name], environment, required=False).returncode == 0
    )
    if not exists:
        docker(["volume", "create", name], environment)
    check_volume(name, environment)
    try:
        docker(
            [
                "run",
                "--rm",
                "-i",
                "--name",
                name[:100] + "_helper",
                "--network",
                "none",
                "--read-only",
                "--memory=64m",
                "--cpus=0.25",
                "--pids-limit=32",
                "--user=65534:65534" if exists else "--user=0:0",
                "--cap-drop=ALL",
                "--security-opt=no-new-privileges",
                "--mount",
                f"type=volume,src={name},dst=/runtime"
                + (",readonly" if exists else ""),
                IMAGE,
                "python",
                "-c",
                INSTALL,
                "existing" if exists else "new",
            ],
            environment,
            payload,
        )
    except RefusalError:
        raise refuse(
            codes.SECRETS_REFUSED,
            "Monitoring runtime volume could not be verified.",
            field="monitoring.volume",
            value="unavailable",
            suggestion=f"Inspect volume {name}. If unused, "
            f"run docker volume rm {name}, "
            "then retry mb secrets start for the selected monitor.",
        ) from None


def retire(name: str, environment: Mapping[str, str]) -> None:
    prefix = name.rsplit("_", 1)[0] + "_"
    for previous in (
        docker(["volume", "ls", "--format", "{{.Name}}"], environment)
        .stdout.decode()
        .splitlines()
    ):
        suffix = previous.removeprefix(prefix)
        if (
            previous != name
            and previous.startswith(prefix)
            and len(suffix) == 64
            and all(c in "0123456789abcdef" for c in suffix)
            and not docker(
                ["ps", "--all", "--quiet", "--filter", f"volume={previous}"],
                environment,
            ).stdout.strip()
        ):
            docker(["volume", "rm", previous], environment)


def check_mounts(project: str, environment: Mapping[str, str]) -> int:
    from metrics_book.secrets.manifest import NATIVE_MONITORS

    checked = 0
    for service in NATIVE_MONITORS:
        storage = False
        name = ""
        try:
            identifiers = docker(
                [
                    "ps",
                    "--all",
                    "--quiet",
                    "--no-trunc",
                    "--filter",
                    f"label=com.docker.compose.project={project}",
                    "--filter",
                    f"label=com.docker.compose.service={service}",
                ],
                environment,
            ).stdout.split()
            if len(identifiers) != 1:
                raise refuse(
                    codes.SECRETS_REFUSED,
                    "Each native monitor needs exactly one container.",
                    field="monitoring.runtime.missing",
                    value=len(identifiers),
                    suggestion="Use stack.yml's Compose project name and run "
                    f"mb secrets start --container {service}, "
                    "then retry mb secrets check --runtime.",
                )
            metadata = json.loads(
                docker(
                    [
                        "inspect",
                        '--format={"mounts":{{json .Mounts}},"runtime":'
                        "{{json (index .Config.Labels "
                        '"io.metricsbook.monitoring_runtime")}}}',
                        identifiers[0].decode(),
                    ],
                    environment,
                ).stdout
            )
            mounts = metadata["mounts"]
            binds = sum(mount["Type"] == "bind" for mount in mounts)
            if binds:
                raise refuse(
                    codes.SECRETS_REFUSED,
                    "Infisical native monitors must not bind checkout runtime.",
                    field="monitoring.runtime.bind",
                    value=binds,
                    suggestion="Recreate this monitor with mb secrets start "
                    f"--container {service}, then retry mb secrets check --runtime.",
                )
            if service != "postgres_exporter":
                runtime = [
                    m
                    for m in mounts
                    if m["Destination"] == "/"
                    or m["Destination"] == "/config"
                    or m["Destination"].startswith("/config/")
                ]
                mount = runtime[0] if len(runtime) == 1 else {}
                name = mount.get("Name", "")
                if (
                    mount.get("Type") != "volume"
                    or mount.get("Destination") != "/config"
                    or mount.get("RW") is not False
                    or name != metadata["runtime"]
                    or not re.fullmatch(
                        f"mb_{project}_{service}_monitoring_runtime_[a-f0-9]{{64}}",
                        name,
                    )
                ):
                    raise launch_refusal(
                        "Runtime mounts need matching digest-name labels "
                        "and a read-only volume.",
                        "monitoring.volume",
                        "untrusted",
                    )
                storage = True
                check_volume(name, environment)
            checked_names = {name}
            for mount in mounts:
                if mount["Type"] == "volume" and mount["Name"] not in checked_names:
                    name = mount["Name"]
                    storage = True
                    check_volume(name, environment)
                    checked_names.add(name)
        except RefusalError as error:
            repaired = []
            for refusal in error.refusals:
                suggestion = refusal.suggestion
                if refusal.value == "unavailable":
                    suggestion = (
                        f"Restore Docker inspection for {service}, "
                        + "then retry mb secrets check --runtime."
                    )
                elif storage and refusal.value == "untrusted":
                    suggestion = (
                        f"Inspect volume {name}. Stop and remove only this "
                        f"project's {service} container {identifiers[0].decode()}. "
                        f"If the volume is unused, run docker volume rm {name}, "
                        f"then mb secrets start --container {service}, "
                        "then retry mb secrets check --runtime."
                    )
                elif refusal.field not in {
                    "monitoring.runtime.missing",
                    "monitoring.runtime.bind",
                }:
                    suggestion = (
                        f"Repair {service}'s runtime metadata with "
                        f"mb secrets start --container {service}, "
                        "then retry mb secrets check --runtime."
                    )
                repaired.append(
                    replace(
                        refusal,
                        rule=f"{service}: {refusal.rule}",
                        suggestion=suggestion,
                    )
                )
            raise RefusalError(
                repaired,
                f"{service}: {error.message}" if error.message else None,
                exit_code=error.exit_code,
                details=error.details,
                changed=error.changed,
            ) from None
        except (ValueError, UnicodeError, TypeError, KeyError, RecursionError):
            raise refuse(
                codes.SECRETS_REFUSED,
                f"{service}: container mounts must be readable.",
                field="monitoring.runtime",
                value="unreadable",
                suggestion=f"Restore Docker mount inspection for {service}, "
                "then retry mb secrets check --runtime.",
            ) from None
        checked += 1
    return checked
