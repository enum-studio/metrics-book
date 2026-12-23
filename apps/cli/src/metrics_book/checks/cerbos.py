"""The Cerbos check: a project's access policies compile, and their tests pass.

    python -m metrics_book.checks.cerbos PATH...

Each PATH is a changed file; the check runs once for each project it is a
Cerbos input of: a file in the project's `access/`, its Cerbos config, its
compose.yml or a file beside it that compose reads, or its .env. It refuses
anything that is not what the core ships: a Cerbos config or compose.yml that
differs from what mb writes, a compose override or shadow, a committed .env, a
file under access/policies that Cerbos would not compile but the image ships, a
symlinked input, a file among the tests that is not a
suite, a suite option the server lacks. It uses the pinned version locally, or Docker
with no network and access/policies and access/tests mounted read-only, strict
whatever a suite says. It prints Cerbos's own lines for a policy that does not
compile (exit 3) or a test that fails or errors (exit 4), and fails when a test
is skipped or none ran. Without either tool it fails with both reasons.
"""

import argparse
import json
import os
import shlex
import shutil
import subprocess
import sys
import tempfile
from collections.abc import Iterator, Sequence
from dataclasses import asdict
from pathlib import Path
from typing import Any

import yaml

from metrics_book.anfra_check.container import installed_binary
from metrics_book.assets import ASSETS
from metrics_book.checks.files import project_root
from metrics_book.checks.registry import Check, register
from metrics_book.checks.tools import words
from metrics_book.dataset_catalog import dataset_catalog
from metrics_book.dev import DevError
from metrics_book.dev.images import COMPOSE_FILE, base_images
from metrics_book.init.compose import STACK, project_compose
from metrics_book.monitoring_assets import HOST_FILES
from metrics_book.monitoring_paths import (
    MONITORING,
    check_bind_directories,
    mode_differs,
    validate_path,
)
from metrics_book.output.codes import ALERTS_CHANNEL_CLOSED, WAREHOUSE_TYPE_INVALID
from metrics_book.output.refusal import Refusal
from metrics_book.project import STACK_FILE, ProjectError, parse_yaml
from metrics_book.project.connection_operations import has_connection_actions
from metrics_book.project.notification_operations import has_notifications
from metrics_book.project.policy_reads import SUITE_SUFFIXES
from metrics_book.project.slack_channels import (
    PREFIX,
    an_alert_names_a_channel,
    channel_targets,
)
from metrics_book.project.warehouse_traits import warehouse_gateway
from metrics_book.project.writes import load_writes, read_writes
from metrics_book.semantic_roots import SEMANTIC_FOLDER
from metrics_book.semantic_rules.aml import AmlReadError, read_repo
from metrics_book.semantic_rules.writes import nearest

ACCESS_FOLDER = "access"
# Mounted under /access, the one folder Cerbos compiles: its policies and the
# suites beside them (`--tests` is deprecated in 0.57.0).
MOUNTED = ("policies", "tests")
# Cerbos compiles any file there that is not a suite or in testdata/ as a
# policy, a subfolder such as policies/actions/ included (SUITE_SUFFIXES).
SUITE_OPTIONS = frozenset({"now"})
# The core's own suite for alerts that name a Slack channel, beside the project's.
CHANNEL_SUITE = "core_alert_channels_test.yaml"
CERBOS_CONFIG = Path(STACK) / "cerbos/config.yaml"
# Files beside compose.yml that compose reads: it prefers compose.yaml to
# compose.yml, and merges an override file over the base.
SHADOWS = ("compose.yaml", "docker-compose.yaml", "docker-compose.yml")
OVERRIDES = (
    "compose.override.yml",
    "compose.override.yaml",
    "docker-compose.override.yml",
    "docker-compose.override.yaml",
)
GATEWAY_OVERLAY = Path("compose.warehouse_gateway.yml")
GATEWAY_SCRIPT = Path(STACK) / "runner/src/metrics_book_runner/warehouse_gateway.py"
DOTENV = ".env"
POLICY_SUFFIXES = (".yaml", ".yml", ".json")
CERBOS_INPUTS = (
    CERBOS_CONFIG,
    Path(STACK_FILE),
    Path(COMPOSE_FILE),
    GATEWAY_OVERLAY,
    GATEWAY_SCRIPT,
    *(Path(name) for name in (*SHADOWS, *OVERRIDES, DOTENV)),
)
# The deployed Cerbos must serve the policies mb check tests, so what decides
# how it starts is mb's to write.
NO_DOTENV = (
    "a project never commits a .env, which can add files to compose and so "
    "change the Cerbos that is deployed; remove it, and ignore .env and .env.* "
    "except .env.example"
)
ELSEWHERE = (
    "mb writes compose.yml whole, and a project changes it only through stack.yml "
    "so remove this extra file"
)
DIGEST = "@sha256:"
DOCKER_FAILED = 125
COMPILE_FAILED = 3
TESTS_FAILED = 4
PASSED = "RESULT_PASSED"
SKIPPED = "RESULT_SKIPPED"


def project_of(path: Path) -> Path | None:
    """The project path is a Cerbos input of, or None for any other path."""
    if (home := project_root(path)) is not None and path != home:
        inside = path.relative_to(home)
        dotenv = len(inside.parts) == 1 and inside.name.lower().startswith(DOTENV)
        if (
            inside.parts[0] in {ACCESS_FOLDER, "alerts", "records", "actions"}
            or inside in CERBOS_INPUTS
            or dotenv
            or inside.is_relative_to(MONITORING)
            # A dataset's domain decides whether a channel reads it.
            or (
                inside.parts[0] == SEMANTIC_FOLDER
                and path.suffix == ".aml"
                and an_alert_names_a_channel(home)
            )
        ):
            return home
        return None
    return None


def compile_access(project: Path) -> str | None:
    """What is wrong with project's access/, said as Cerbos says it, or None."""
    access = project / ACCESS_FOLDER
    folders = [access / name for name in MOUNTED]
    try:
        refused = policy_layout_refusal(access, folders)
        refused = refused or _server_refusal(project)
        refused = refused or _suite_refusal(access / "tests")
        if refused:
            return refused
        image = cerbos_image(project)
    except UnreadableError as error:
        return str(error)
    # Core-required cases run through Cerbos itself, so mb check never implements CEL.
    with tempfile.TemporaryDirectory(prefix="mb-cerbos-") as work:
        for folder in folders:
            shutil.copytree(folder, Path(work) / folder.name)
        try:
            suite, follow_ups = follow_up_policy_suite(project)
        except (ProjectError, OSError) as error:
            return f"{project}: {error}"
        if follow_ups:
            (Path(work) / "tests/core_alert_follow_ups_test.yaml").write_text(
                yaml.safe_dump(suite)
            )
        channels, channel_alerts = channel_policy_suite(project)
        if channel_alerts:
            (Path(work) / "tests" / CHANNEL_SUITE).write_text(yaml.safe_dump(channels))
        completed = compile_folder(image, Path(work))
    code = completed.returncode
    said = (completed.stdout + completed.stderr).strip()
    if code == DOCKER_FAILED:
        return docker_refusal(image, said)
    if code == COMPILE_FAILED:
        return f"{access}: the policies do not compile (cerbos exit {code})\n{said}"
    if code not in (0, TESTS_FAILED):
        return f"{access}: cerbos failed (cerbos exit {code})\n{said}"
    report = json.loads(completed.stdout)
    # A folder with no suite answers with a summary alone.
    report.setdefault("suites", [])
    if code == TESTS_FAILED:
        failed = "a policy test failed or errored"
        failures = "\n".join(
            [
                *_failures(report),
                *follow_up_policy_refusals(report, follow_ups),
                *channel_policy_refusals(report, channel_alerts),
            ]
        )
        return f"{access}: {failed} (cerbos exit {code})\n{failures}"
    if skipped := _skipped(report):
        said = "Cerbos skipped policy tests, and a skipped test proves nothing"
        return f"{access}: {said}; remove the skip\n" + "\n".join(skipped)
    project_suites = [
        suite
        for suite in report["suites"]
        if not str(suite.get("file", "")).endswith(
            ("core_alert_follow_ups_test.yaml", CHANNEL_SUITE)
        )
    ]
    if not any(suite.get("testCases") for suite in project_suites):
        return (
            f"{access / 'tests'}: Cerbos ran no policy test, so the suite is missing; "
            "mb init writes the default one, default_roles_test.yaml"
        )
    return None


def cerbos_image(project: Path) -> str:
    """The Cerbos the project pins, where this machine can run it. Raises
    UnreadableError with the reason where it cannot."""
    compose = project / COMPOSE_FILE
    try:
        image = base_images(compose)["cerbos"]
    except DevError as error:
        raise UnreadableError(str(error)) from error
    if DIGEST not in image:
        raise UnreadableError(
            f"{compose}: x-base-images.cerbos is {image}, which names "
            f"no digest; pin it as <image>:<tag>{DIGEST}<digest>"
        )
    if installed_binary("cerbos") is None and shutil.which("docker") is None:
        raise UnreadableError(
            f"docker is not installed; no installed cerbos matches {image}; "
            "install Docker"
        )
    return image


def shipped_image_refusal(project: Path) -> str | None:
    """Why the Cerbos of compose.yml is not the one mb writes there, or None. mb check
    holds the whole file to that; this is for a command that only runs the image."""
    compose = project / COMPOSE_FILE
    if compose.is_symlink():
        return f"{compose} is a symlink; mb reads only what the project holds"
    try:
        pinned = base_images(compose)["cerbos"]
        written = yaml.safe_load(project_compose("project"))["x-base-images"]["cerbos"]
    except DevError as error:
        return str(error)
    if pinned == written:
        return None
    return (
        f"{compose}: x-base-images.cerbos is {pinned}, and mb writes {written}; "
        "mb check prints the command that writes the file again"
    )


def compile_folder(image: str, work: Path) -> subprocess.CompletedProcess[str]:
    """Compile work's policies/ and run the suites in its tests/, strictly, in the
    pinned Cerbos: the installed one, or Docker without a network."""
    if binary := installed_binary("cerbos"):
        command = [
            binary,
            "compile",
            "--no-color",
            "--strict-evaluation",
            "--test-output=json",
            str(work),
        ]
    else:
        command = [
            *("docker", "run", "--rm", "--pull", "never", "--network", "none"),
            *("--pids-limit", "512", "--init"),
            *("--user", f"{os.getuid()}:{os.getgid()}"),
            *("--read-only", "--cap-drop", "ALL"),
            *("--security-opt", "no-new-privileges:true"),
            *(_mount(work / name) for name in MOUNTED),
            *(image, "compile", "--no-color", "--strict-evaluation"),
            *("--test-output=json", "/access"),
        ]
    return subprocess.run(
        command,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        check=False,
    )


def docker_refusal(image: str, said: str) -> str:
    """Why docker did not start the pinned Cerbos."""
    if "No such image" in said:
        return (
            "the cerbos image is not pulled, and mb check runs without a "
            f"network; run: docker pull {image}"
        )
    return f"no installed cerbos matches {image}; docker could not run it ({said})"


def follow_up_policy_suite(
    project: Path,
) -> tuple[dict[str, Any], dict[str, dict[str, Any]]]:
    """Ask the deployed policy about the same resource attributes as record-store."""
    definitions = load_writes(project)
    records = {
        item.name: item.document for item in definitions if item.folder == "records"
    }
    actions = [item for item in definitions if item.folder == "actions"]
    suite: dict[str, Any] = {
        "name": "CoreAlertFollowUps",
        "principals": {
            "core_alerts": {
                "id": "alerts",
                "roles": ["alerts"],
                "attr": {"principal_kind": "service_account"},
            }
        },
        "resources": {},
        "tests": [],
    }
    findings = {}
    for item in (item for item in definitions if item.folder == "alerts"):
        type_name = item.document.get("follow_up", {}).get("records")
        if type_name not in records:
            continue
        record = records[type_name]
        resource = "type_" + type_name
        writers = sorted(
            {
                role
                for action in actions
                if action.document.get("target", {}).get("records") == type_name
                for role in action.document.get("roles", [])
            }
        )
        suite["resources"][resource] = {
            "kind": "record_type",
            "id": type_name,
            "attr": {
                "entity": record.get("entity"),
                "edit": record.get("edit"),
                "writers": writers,
            },
        }
        suite["tests"].append(
            {
                "name": item.name,
                "input": {
                    "principals": ["core_alerts"],
                    "resources": [resource],
                    "actions": ["write"],
                },
                "expected": [
                    {
                        "principals": ["core_alerts"],
                        "resource": resource,
                        "actions": {"write": "EFFECT_ALLOW"},
                    }
                ],
            }
        )
        findings[item.name] = {
            "file": str(item.path),
            "line": 0,
            "what": "The record type policy refuses the core alerts writer",
            "code": "alerts.follow_up_policy",
            "field": "follow_up.records",
            "value": type_name,
            "rule": (
                "The record type policy allows the core alerts "
                "service principal to write this type"
            ),
        }
    return suite, findings


def follow_up_policy_refusals(
    report: dict[str, Any], findings: dict[str, dict[str, Any]]
) -> list[str]:
    results = [
        (case["name"], action["details"]["result"])
        for suite, case, _, _, action in report_actions(report)
        if str(suite.get("file", "")).endswith("core_alert_follow_ups_test.yaml")
    ]
    allowed = [
        str(findings[name]["value"])
        for name, result in results
        if name in findings and result == PASSED
    ]
    return [
        json.dumps(
            {
                **findings[name],
                "suggestion": nearest(
                    str(findings[name]["value"]),
                    allowed,
                    (
                        "Allow service_account alerts with role alerts to write "
                        "this type in access/policies/record_type.yaml."
                    ),
                ),
            }
        )
        for name, result in results
        if name in findings and result != PASSED
    ]


def channel_policy_suite(
    project: Path,
) -> tuple[dict[str, Any], dict[str, dict[str, Any]]]:
    """Ask the deployed policy whether a channel's reader may read the dataset of
    each alert that names a channel, with the attributes the api sends. A metric
    reads its own dataset's metrics and models alone, so the catalog the api asks
    about names no second dataset for one (stack/runner, test_metric_datasets.py).
    """
    suite: dict[str, Any] = {
        "name": "CoreAlertChannels",
        "principals": {},
        "resources": {},
        "tests": [],
    }
    findings: dict[str, dict[str, Any]] = {}
    try:
        alerts = [
            (item, channels)
            for item in read_writes(project, "alerts")
            if isinstance(item.document, dict)
            and (channels := channel_targets(item.document))
        ]
        if not alerts:
            return suite, findings
        blocks = read_repo(project / SEMANTIC_FOLDER)
        datasets = {str(each["name"]): each for each in dataset_catalog(project)}
    except (AmlReadError, ProjectError, OSError, TypeError):
        # The semantic and project checks refuse what cannot be read here.
        return suite, findings
    for item, channels in alerts:
        metric = str(item.document.get("metric"))
        wanted, _, name = metric.rpartition(".")
        dataset = next(
            (
                block.name
                for block in blocks
                if block.kind == "dataset"
                and wanted in ("", block.name)
                and any(f.kind == "metric" and f.name == name for f in block.fields)
            ),
            None,
        )
        if dataset is None or dataset not in datasets:
            continue  # The write declarations check refuses an unknown metric.
        found = datasets[dataset]
        suite["resources"][dataset] = {
            "kind": "dataset",
            "id": dataset,
            # As the api sends it (apps/api/src/access/catalog.ts).
            "attr": {
                "tags": found["tags"],
                "template": found["template"],
                "domain": found["domain"] or "",
                "restricted": found["domain"] is None or found["restricted"],
                "declared": found["domain"] is not None,
            },
        }
        for channel in channels:
            suite["principals"][channel] = {
                "id": f"{PREFIX}{channel}",
                "roles": ["viewer"],
                "attr": {"principal_kind": "channel"},
            }
        suite["tests"].append(
            {
                "name": item.name,
                "input": {
                    "principals": list(channels),
                    "resources": [dataset],
                    "actions": ["describe", "query"],
                },
                "expected": [
                    {
                        "principals": list(channels),
                        "resource": dataset,
                        "actions": {
                            "describe": "EFFECT_ALLOW",
                            "query": "EFFECT_ALLOW",
                        },
                    }
                ],
            }
        )
        findings[item.name] = {
            "file": str(item.path),
            "line": 0,
            "what": f"{dataset} is not open to every viewer, so a Slack channel gets "
            "nothing of this alert",
            "code": ALERTS_CHANNEL_CLOSED,
            "field": "notify",
            "rule": "A channel gets only what every viewer may see: the dataset's "
            "domain is declared and not restricted, and the policies let viewer "
            "describe and query it",
            "suggestion": "Notify people or roles instead of the channel, or use a "
            "metric of a dataset every viewer may read.",
        }
    return suite, findings


def channel_policy_refusals(
    report: dict[str, Any], findings: dict[str, dict[str, Any]]
) -> list[str]:
    """One refusal for each alert and channel the policy kept from it."""
    refused = dict.fromkeys(
        (case["name"], principal["name"])
        for suite, case, principal, _, action in report_actions(report)
        if str(suite.get("file", "")).endswith(CHANNEL_SUITE)
        and action["details"]["result"] != PASSED
    )
    return [
        json.dumps({**findings[alert], "value": f"{PREFIX}{channel}"})
        for alert, channel in refused
        if alert in findings
    ]


class UnreadableError(Exception):
    """A file the check must read and cannot, said as a refusal."""


class _NoRepeats(yaml.SafeLoader):
    """YAML that refuses a mapping with a key twice: tools differ on which wins."""

    def construct_mapping(self, node: Any, deep: bool = False) -> dict[Any, Any]:
        keys = [
            self.construct_object(key, deep=True)
            for key, _ in node.value
            if key.tag != "tag:yaml.org,2002:merge"
        ]
        if repeated := next((k for k in keys if keys.count(k) > 1), None):
            raise ValueError(f"repeats the key {repeated}")
        return super().construct_mapping(node, deep)


def _read(path: Path) -> Any:
    try:
        return yaml.load(path.read_text(), Loader=_NoRepeats)
    except OSError as error:
        raise UnreadableError(f"{path} cannot be read ({error.strerror})") from error
    except (yaml.YAMLError, ValueError) as error:
        said = error if isinstance(error, ValueError) else "is not valid YAML"
        raise UnreadableError(f"{path}: {said}") from error


def _read_stack(project: Path) -> Any:
    path = project / STACK_FILE
    try:
        return parse_yaml(STACK_FILE, path.read_text(newline=""))
    except OSError as error:
        raise UnreadableError(f"{path} cannot be read ({error.strerror})") from error
    except ProjectError as error:
        raise UnreadableError(str(error)) from None


def _mount(folder: Path) -> str:
    """The --mount argument for folder: docker reads it as CSV, so quote the path."""
    source = '"source=' + str(folder.resolve()).replace('"', '""') + '"'
    return f"--mount=type=bind,{source},target=/access/{folder.name},readonly"


def policy_layout_refusal(access: Path, folders: list[Path]) -> str | None:
    """Why access/ is not laid out as the image ships it, or None."""
    for folder in (access, *folders):
        if folder.is_symlink():
            return f"{folder} is a symlink; mb check reads only what the project holds"
        if not folder.is_dir():
            return f"{folder} is missing; mb init writes it"
    policies = access / "policies"
    for path in sorted(policies.rglob("*")):
        inside = path.relative_to(policies).parts
        if path.is_symlink():
            return f"{path} is a symlink; mb check reads only what the project holds"
        hidden = any(part.startswith(".") for part in inside)
        if path.is_dir():
            continue
        if hidden or "testdata" in inside or not path.name.endswith(POLICY_SUFFIXES):
            return (
                f"{path} is not a policy file: the image ships all of "
                "access/policies, but Cerbos compiles only a visible .yaml, .yml "
                "or .json file outside hidden folders and testdata/. Move it "
                "out of access/policies"
            )
    tests = access / "tests"
    for path in sorted(tests.rglob("*")):
        inside = path.relative_to(tests).parts
        if "testdata" in inside[:-1] or (path.is_dir() and not path.is_symlink()):
            continue
        if path.is_symlink():
            return f"{path} is a symlink; mb check reads only what the project holds"
        if "testdata" not in inside and not path.name.endswith(SUITE_SUFFIXES):
            return (
                f"{path} is not a suite: a file in access/tests ends in "
                f"{', '.join(SUITE_SUFFIXES[:-1])} or {SUITE_SUFFIXES[-1]}, in lower "
                "case, or sits in testdata/. The image ships access/policies alone, "
                "so Cerbos compiles any other file there as a policy the image lacks; "
                "move it to access/policies"
            )
    return None


def _differing(ours: Any, core: dict[str, Any]) -> str:
    """Where a parsed compose.yml differs from the one mb writes."""
    if not isinstance(ours, dict):
        return "it is no mapping"
    places: list[str] = []
    for key in sorted(ours.keys() | core.keys()):
        if ours.get(key) == core.get(key):
            continue
        if key == "services" and isinstance(ours.get(key), dict):
            theirs = ours[key]
            names = sorted(theirs.keys() | core[key].keys())
            places += [
                f"services.{n}" for n in names if theirs.get(n) != core[key].get(n)
            ]
        else:
            places.append(key)
    return f"it differs in {', '.join(places)}"


def _copy_command(source: Path, destination: Path) -> str:
    # The installed copy's own mode follows the installer's umask, so set the
    # mode the check compares rather than copying it.
    mode = 0o755 if source.stat().st_mode & 0o111 else 0o644
    return shlex.join(
        [
            sys.executable,
            "-I",
            "-c",
            "import os,shutil,sys; shutil.copyfile(sys.argv[1], sys.argv[2]); "
            "os.chmod(sys.argv[2], int(sys.argv[3], 8))",
            str(source),
            str(destination),
            f"{mode:o}",
        ]
    )


def _compose_command(project: Path, source: str = COMPOSE_FILE) -> str:
    return shlex.join(
        [
            sys.executable,
            "-I",
            "-c",
            "import sys; from pathlib import Path; "
            "from metrics_book.project import parse_stack; "
            "from metrics_book.init.compose import project_compose; "
            "from metrics_book.project.connection_operations "
            "import has_connection_actions; "
            "from metrics_book.project.notification_operations "
            "import has_notifications; "
            "root=Path(sys.argv[1]); "
            f"(root/{source!r}).write_text("
            "project_compose(parse_stack((root/'stack.yml').read_text()).name"
            + (
                ", syncs_enabled=(root/'syncs.yml').is_file()"
                ", connection_actions_enabled=has_connection_actions(root)"
                ", notifications_enabled=has_notifications(root)"
                if source == COMPOSE_FILE
                else f", {source!r}"
            )
            + "))",
            str(project),
        ]
    )


def _server_refusal(project: Path) -> str | None:
    """Why the project's Cerbos may not be the one mb writes, or None.

    mb writes compose.yml and the Cerbos config from the core's. Cerbos
    evaluates strictly, and serves the policies tested here, only if nothing
    changes how compose resolves them.
    """
    for name in (COMPOSE_FILE, DOTENV, CERBOS_CONFIG):
        if (project / name).is_symlink():
            said = "is a symlink; mb check reads only what the project holds"
            return f"{project / name} {said}"
    try:
        # Git ignores the live collector directory, so a clean clone lacks it.
        check_bind_directories(project, require_textfiles=False)
        for name in HOST_FILES:
            path = project / MONITORING / name
            validate_path(project, path, directory=False)
            source = ASSETS / "stack/monitoring" / name
            if (
                not path.is_file()
                or mode_differs(
                    path.stat().st_mode, bool(source.stat().st_mode & 0o111)
                )
                or path.read_bytes()
                != (ASSETS / "stack/monitoring" / name).read_bytes()
            ):
                return (
                    f"{path} differs from the core; run {_copy_command(source, path)}"
                )
    except ProjectError as error:
        return str(error)
    stack = _read_stack(project)
    if not isinstance(stack, dict) or not isinstance(stack.get("name"), str):
        raise UnreadableError(f"{project / STACK_FILE}: has no name")
    config = project / CERBOS_CONFIG
    shipped = ASSETS / "stack/cerbos/config.yaml"
    if not config.is_file() or config.read_bytes() != shipped.read_bytes():
        return (
            f"{config} differs from what mb generates; "
            f"run {_copy_command(shipped, config)}"
        )
    compose = project / COMPOSE_FILE
    ours = _read(compose)
    warehouse = stack.get("warehouse", {})
    kind = warehouse.get("type") if isinstance(warehouse, dict) else None
    if not isinstance(kind, str):
        return json.dumps(
            asdict(
                Refusal(
                    WAREHOUSE_TYPE_INVALID,
                    "warehouse.type",
                    type(kind).__name__,
                    "warehouse.type must be a string before selecting "
                    "managed compose files.",
                    "Set warehouse.type to a type listed by mb init.",
                )
            )
        )
    try:
        core = yaml.safe_load(
            project_compose(
                stack["name"],
                syncs_enabled=(project / "syncs.yml").is_file(),
                connection_actions_enabled=has_connection_actions(project),
                notifications_enabled=has_notifications(project),
            )
        )
    except (ProjectError, OSError) as error:
        return str(error)
    if ours != core:
        said = _differing(ours, core)
        return (
            f"{compose} differs from what mb generates ({said}); "
            f"run {_compose_command(project)}"
        )
    needed = warehouse_gateway(kind)
    for name in (GATEWAY_OVERLAY, GATEWAY_SCRIPT):
        path = project / name
        if not needed and not path.exists() and not path.is_symlink():
            continue
        try:
            validate_path(project, path, directory=False)
        except ProjectError as error:
            return str(error)
        source = ASSETS / (
            name if name == GATEWAY_OVERLAY else Path("stack") / name.relative_to(STACK)
        )
        command = (
            _compose_command(project, str(name))
            if name == GATEWAY_OVERLAY
            else _copy_command(source, path)
        )
        if not path.is_file():
            return f"{path} is missing; run {command}"
        differs = (
            _read(path) != yaml.safe_load(project_compose(stack["name"], str(name)))
            if name == GATEWAY_OVERLAY
            else path.read_bytes() != source.read_bytes()
        )
        if differs:
            return f"{path} differs from what mb generates; run {command}"
    for name in (*SHADOWS, *OVERRIDES):
        if (project / name).exists():
            said = "is a compose file beside compose.yml, which compose reads too"
            return f"{project / name} {said}; {ELSEWHERE}"
    return _runtime_refusal(project)


def _is_dotenv(name: str) -> bool:
    """A .env or .env.* but .env.example, in any case: compose may load .ENV."""
    lower = name.lower()
    return lower.startswith(DOTENV) and lower != ".env.example"


def _runtime_refusal(project: Path) -> str | None:
    """Why project tracks runtime files or holds an ambiguous dotenv, or None.

    Compose's dotenv grammar is not line-based, so its contents are not read:
    a project never commits a .env (its .gitignore ignores .env and .env.*
    except .env.example), and a .env on an operator's machine is not shipped.
    Outside a git work tree nothing tells committed from local.
    """
    try:
        listed = subprocess.run(
            ["git", "ls-files", "-z"],
            cwd=project,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            check=False,
        )
    except FileNotFoundError:  # no git: nothing tells committed from local
        listed = subprocess.CompletedProcess([], 128, b"", b"")
    if listed.returncode != 0:
        present = [d for d in project.iterdir() if _is_dotenv(d.name)]
        if present:
            said = "is in a folder that is not a git work tree, where nothing tells"
            return f"{present[0]} {said} a committed .env from a local one; {NO_DOTENV}"
        return None
    for name in listed.stdout.decode(errors="replace").split("\0"):
        if name.startswith(f"{MONITORING}/textfiles/"):
            return (
                f"{project / name} is tracked; remove it from git with "
                f"git rm --cached -- {shlex.quote(name)}; "
                "collector textfiles must stay untracked"
            )
        if "/" not in name and _is_dotenv(name):
            return f"{project / name} is committed; {NO_DOTENV}"
    return None


def _suite_refusal(tests: Path) -> str | None:
    """The first suite option that changes what the tests test but not the server."""
    for path in sorted(tests.rglob("*")):
        if "testdata" in path.relative_to(tests).parts or not path.is_file():
            continue
        suite = _read(path)
        if not isinstance(suite, dict):
            raise UnreadableError(f"{path}: is not a Cerbos test suite")
        entries = suite.get("tests") or []
        if not all(isinstance(entry, dict) for entry in entries):
            raise UnreadableError(f"{path}: a tests entry is no mapping")
        for holder in (suite, *entries):
            if extra := set(holder.get("options") or {}) - SUITE_OPTIONS:
                return (
                    f"{path}: sets the option {sorted(extra)[0]}, which changes "
                    "what the tests evaluate and which the server never sees; "
                    "remove it"
                )
    return None


def report_actions(report: dict[str, Any]) -> Iterator[tuple[dict[str, Any], ...]]:
    """(suite, case, principal, resource, action) for each action Cerbos tested."""
    for suite in report["suites"]:
        for case in suite.get("testCases", []):
            for principal in case["principals"]:
                for resource in principal["resources"]:
                    for action in resource["actions"]:
                        yield suite, case, principal, resource, action


def _failures(report: dict[str, Any]) -> list[str]:
    """A line for each suite that did not load and each case that did not pass."""
    lines = [f"{s['file']}: {s['error']}" for s in report["suites"] if "error" in s]
    return lines + [
        f"{suite['file']}: {case['name']}: {principal['name']} on "
        f"{resource['name']}, {action['name']}: {_outcome(action)}"
        for suite, case, principal, resource, action in report_actions(report)
        if action["details"]["result"] not in (PASSED, SKIPPED)
    ]


def _skipped(report: dict[str, Any]) -> list[str]:
    """A line for each skipped suite and each test with a skipped case."""
    suites = [
        f"{s['file']}: the suite is skipped"
        for s in report["suites"]
        if s["summary"].get("overallResult") == SKIPPED
    ]
    cases = dict.fromkeys(
        f"{suite['file']}: {case['name']}: skipped"
        for suite, case, _, _, action in report_actions(report)
        if action["details"]["result"] == SKIPPED
    )
    return suites + list(cases)


def _outcome(action: dict[str, Any]) -> str:
    details = action["details"]
    if failure := details.get("failure"):
        return f"expected {failure['expected']}, actual {failure['actual']}"
    return str(details.get("error", details["result"]))


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="python -m metrics_book.checks.cerbos", description=__doc__
    )
    parser.add_argument("paths", nargs="+", type=Path)
    paths: list[Path] = parser.parse_args(argv).paths

    projects = dict.fromkeys(home for path in paths if (home := project_of(path)))
    problems = [problem for home in projects if (problem := compile_access(home))]
    for problem in problems:
        print(problem)
    return 1 if problems else 0


register(
    Check(
        "cerbos_compile",
        "access",
        words("{python} -m metrics_book.checks.cerbos {files}"),
        lambda path: project_of(path) is not None,
        required=True,
        needs_docker=True,
    )
)


if __name__ == "__main__":
    sys.exit(main())
