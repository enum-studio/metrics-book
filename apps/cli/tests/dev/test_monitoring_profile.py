import io
import json
import shutil
import subprocess
import sys
from collections.abc import Mapping, Sequence
from contextlib import redirect_stdout
from pathlib import Path
from types import ModuleType
from uuid import uuid4

import pytest
import testkit
import yaml
from monitoring_bootstrap_security_test import Harness, start_harness
from testkit.mounts import reclaim
from typer.main import get_command
from typer.testing import CliRunner

from metrics_book.assets import ASSETS
from metrics_book.cli import app
from metrics_book.commands import dev
from metrics_book.dev import DevError, stack
from metrics_book.dev.identity import derive_dev_identity
from metrics_book.dev.monitoring import MONITORING_ENV_FILE
from metrics_book.dev.process import SubprocessExecutor
from metrics_book.dev.workspace import Workspace
from metrics_book.output.refusal import RefusalError
from metrics_book.project import load_project

ROOT = Path(__file__).resolve().parents[4]


class RecordingExecutor(SubprocessExecutor):
    def __init__(self, harness: Harness, workspace: Workspace) -> None:
        self.harness = harness
        # up sizes the stack first; size it now so this stack names the same file.
        stack.write_sizing(SubprocessExecutor(), workspace.project.root)
        self.bootstrap_stack = stack.existing_stack(workspace, SubprocessExecutor())
        self.calls: list[tuple[tuple[str, ...], dict[str, str], int]] = []
        self.images: set[str] = set()

    def run(self, argv: Sequence[str], cwd: Path, env: Mapping[str, str]) -> None:
        self.calls.append(
            (tuple(argv), dict(env), self.harness.command(action="stats")["scrapes"])
        )
        if "bootstrap" in argv:
            expected = (
                "--file",
                str(self.harness.root / ".metrics_book/state/dev/bootstrap.yml"),
                "run",
                "--rm",
                "--no-deps",
                "--user",
                "1000:1000",
                "--entrypoint",
                "mb",
                "jobs",
                "access",
                "bootstrap",
                "--email",
                "dev@metrics-book.test",
                "--provider",
                "dev",
                "--if-needed",
                "--json",
            )
            assert cwd == self.harness.root
            assert tuple(argv) == tuple(self.bootstrap_stack.compose(*expected))
            # The bootstrap pins its checked Docker engine on the call;
            # monitoring_profile_security_test checks those two values.
            assert {
                name: value
                for name, value in env.items()
                if name not in {"DOCKER_HOST", "DOCKER_CONTEXT"}
            } == self.bootstrap_stack.environment()
            # The transport's sleep-only jobs image has no Python or database.
            assert self.harness.command(
                action="bootstrap_access", executable=sys.executable
            ) == {"bootstrapped": 1}
            return
        if argv[:2] == ("docker", "build"):
            self.images.update(
                argv[index + 1]
                for index, argument in enumerate(argv[:-1])
                if argument == "--tag"
            )
        super().run(argv, cwd, env)


def test_explicit_flag_selects_profile_after_bootstrap(
    subprocess: ModuleType,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    previews: bool = True,
) -> None:
    monkeypatch.setenv("MONITORING_API_KEY", "synthetic-ambient-monitoring-key")
    monkeypatch.setenv("GATUS_TOKEN", "synthetic-ambient-heartbeat-token")
    executor_environment = SubprocessExecutor().capture(
        [
            sys.executable,
            "-c",
            "import os; print(int(bool({'MONITORING_API_KEY', 'GATUS_TOKEN'} "
            "& os.environ.keys())))",
        ],
        tmp_path,
    )
    assert executor_environment.strip() == "0"
    harness = start_harness(tmp_path)
    root = harness.root
    accounts_path = root / "access/service_accounts.yml"
    accounts_path.write_text(
        yaml.safe_dump(
            [
                account
                for account in yaml.safe_load(accounts_path.read_text())
                if previews or account["name"] != "report_preview"
            ]
        )
    )
    harness.command()
    port = harness.command(action="move")["port"]
    staging = load_project(
        testkit.project(tmp_path / "staging", f"monitoring_profile_{uuid4().hex[:8]}")
    )
    shutil.copytree(
        staging.root,
        root,
        dirs_exist_ok=True,
        ignore=shutil.ignore_patterns("access", ".git"),
    )
    shutil.copytree(staging.root / "access/policies", root / "access/policies")
    subprocess.run(["git", "init", "--quiet", str(root)], check=True)
    subprocess.run(["git", "add", "."], cwd=root, check=True)
    subprocess.run(
        ["git", "commit", "--quiet", "-m", "Start transport fixture"],
        cwd=root,
        check=True,
    )
    from metrics_book.project import parse_yaml

    configuration = root / "stack.yml"
    settings = parse_yaml("stack.yml", configuration.read_text())
    settings["schedules"] = []
    configuration.write_text(yaml.safe_dump(settings))
    core_root = tmp_path / "core"
    workspace = Workspace(load_project(root), core_root)
    transport = workspace.stack_files
    (transport / "project").mkdir(parents=True)
    (transport / "dev").mkdir()
    from metrics_book.dev.monitoring import PREVIEW_ENV_FILE

    (transport / "dev/compose.dev.yml").write_text(
        yaml.safe_dump(
            {
                "services": {
                    "jobs": {
                        "env_file": [
                            {
                                "path": "${MB_DEV_PREVIEW_ENV_FILE:-/dev/null}",
                                "required": False,
                            }
                        ]
                    }
                }
            }
        )
    )
    core = yaml.safe_load((ROOT / "stack/compose.yml").read_text())
    pin = core["services"]["node_exporter"]["image"]
    api_service = {
        "image": (
            "node:24-slim@sha256:"
            "be8204d4bd327363357f532187b752ff62759c31bedf98e9e18fc08c9cbd605c"
        ),
        "user": "65534:65534",
        "read_only": True,
        "healthcheck": {
            "test": [
                "CMD",
                "node",
                "-e",
                "fetch('http://127.0.0.1:3000/health').then(()=>process.exit(0)).catch(()=>process.exit(1))",
            ],
            "interval": "1s",
            "timeout": "2s",
            "retries": 15,
        },
        "security_opt": ["no-new-privileges:true"],
        "cap_drop": ["ALL"],
        "mem_limit": "128m",
        "cpus": "0.25",
        "network_mode": "bridge",
        "extra_hosts": ["host.docker.internal:host-gateway"],
        "ports": [f"127.0.0.1:{harness.stack.identity.port}:3000"],
        "command": [
            "node",
            "-e",
            "const n=require('node:net');n.createServer(s=>{"
            f"const t=n.connect({port},'host.docker.internal');"
            "s.pipe(t);t.pipe(s);s.on('error',()=>t.destroy());"
            "t.on('error',e=>{console.error(e.code);s.destroy()})}).listen(3000)",
        ],
    }
    for service in ("api", "jobs", "anfra", "cerbos"):
        image = api_service["image"] if service == "api" else pin
        (transport / "project" / f"{service}.Dockerfile").write_text(
            f"FROM {image} AS compose\n"
        )
    for relative, image in (
        ("apps/api/Dockerfile", api_service["image"]),
        ("stack/runner/Dockerfile", pin),
    ):
        dockerfile = core_root / relative
        dockerfile.parent.mkdir(parents=True)
        dockerfile.write_text(f"FROM {image}\n")
    # core_images reads the checkout's runner manifest for warehouse extras.
    shutil.copy(
        ROOT / "stack/runner/pyproject.toml", core_root / "stack/runner/pyproject.toml"
    )
    (transport / "compose.yml").write_text(yaml.safe_dump(core))
    subprocess.run(["git", "init", "--quiet", str(core_root)], check=True)
    subprocess.run(["git", "add", "."], cwd=core_root, check=True)
    subprocess.run(
        ["git", "commit", "--quiet", "-m", "Start local core fixture"],
        cwd=core_root,
        check=True,
    )
    service_config = {
        "image": pin,
        "entrypoint": ["/bin/sh", "-c", "sleep 600"],
        "mem_limit": "16m",
        # Sleep-only services need no allocated Compose network.
        "network_mode": "bridge",
    }
    for path in ("data", "metrics"):
        (transport / path).mkdir()
    (root / "compose.yml").write_text(
        yaml.safe_dump(
            {
                "x-base-images": {"anfra": pin, "cerbos": pin},
                "services": {
                    "postgres": {
                        "image": core["services"]["postgres"]["image"],
                        # The harness runs Postgres; this only pins its image.
                        "profiles": ["unused"],
                    },
                    "api": {**api_service, "image": "${MB_API_IMAGE}"},
                    "jobs": service_config,
                    "victoriametrics": {
                        **service_config,
                        "profiles": ["restarts_only"],
                        "volumes": [f"{transport / 'metrics'}:/victoria-metrics-data"],
                    },
                    "gatus": {
                        **service_config,
                        "profiles": ["restarts_only"],
                        "volumes": [f"{transport / 'data'}:/data"],
                    },
                },
            }
        )
    )
    executor = RecordingExecutor(harness, workspace)
    try:
        baseline = stack.up(workspace, executor)
        assert not baseline.with_monitoring
        assert harness.command(action="stats")["attempts"] == 0
        assert all("--profile" not in argv for argv, _, _ in executor.calls)
        assert not (root / MONITORING_ENV_FILE).exists()
        assert baseline.with_previews == previews
        identifier = executor.capture(
            baseline.compose("ps", "--quiet", "jobs"), root, baseline.environment()
        ).strip()
        executor.calls.clear()
        textfiles = root / ".metrics_book/stack/monitoring/textfiles"
        (textfiles / ".gitkeep").unlink()
        textfiles.rmdir()
        monkeypatch.chdir(root)
        monkeypatch.setattr(dev, "executor", executor)
        output = io.StringIO()
        with redirect_stdout(output):
            get_command(app).main(
                ["dev", "up", "--core", str(core_root), "--with-monitoring", "--json"],
                standalone_mode=False,
            )
        assert json.loads(output.getvalue())["changed"] == [
            ".metrics_book/stack/monitoring/textfiles",
            ".metrics_book/stack/monitoring/textfiles/.gitkeep",
        ]
        selected = stack.existing_stack(workspace, executor)
        calls = [
            (argv, env, scrapes)
            for argv, env, scrapes in executor.calls
            if "up" in argv
        ]
        assert len(calls) == 2
        assert calls[0][0][-4:] == ("up", "--detach", "--wait", "api")
        assert (
            executor.capture(
                selected.compose("ps", "--quiet", "jobs"), root, selected.environment()
            ).strip()
            == identifier
        )
        assert json.loads(output.getvalue())["previews"]["enabled"] is previews
        assert (root / PREVIEW_ENV_FILE).exists() == previews
        if previews:
            assert harness.command(action="preview_stats") == {
                "attempts": 1,
                "count": 1,
            }
        assert "--profile" not in calls[0][0] and calls[0][2] == 0
        assert calls[1][0][calls[1][0].index("--profile") + 1] == "restarts_only"
        assert calls[1][2] >= 1
        assert calls[1][0][-3:] == ("up", "--detach", "--wait")
        prepared = [
            argv
            for argv, _, _ in executor.calls
            if "prepare_store.py" in " ".join(argv)
        ]
        assert len(prepared) == 2
        assert all(
            argv[1:3] == ("-I", str(ASSETS / "stack/monitoring/prepare_store.py"))
            for argv in prepared
        )
        assert str(root / MONITORING_ENV_FILE) in calls[1][0]
        assert selected.with_monitoring
        assert harness.command(action="stats")["count"] == 1
        assert stack.existing_stack(workspace, executor).with_monitoring
        assert "--profile" in stack.existing_stack(workspace, executor).compose(
            "logs", "gatus"
        )
        assert (
            derive_dev_identity(root).project_name
            != derive_dev_identity(staging.root).project_name
        )
        for argv, environment, _ in executor.calls:
            public = json.dumps([argv, environment])
            assert "mb_sk_" not in public and "GATUS_TOKEN" not in environment
            if argv[:2] == ("docker", "build"):
                assert "monitoring" not in " ".join(
                    argv[argv.index("--file") + 1 : argv.index("--file") + 2]
                )
        assignments = root / "access/assignments.yml"
        assignments.write_text("[]\n")
        executor.calls.clear()
        with pytest.raises(RefusalError) as caught:
            stack.up(workspace, executor, with_monitoring=True)
        assert caught.value.refusals[0].code == "project.assignments_retired"
        assert caught.value.refusals[0].field == "access/assignments.yml"
        assert assignments.read_text() == "[]\n"
        assert not any("--profile" in argv for argv, _, _ in executor.calls)
        assignments.unlink()
        accounts = root / "access/service_accounts.yml"
        accounts.write_text("[]\n")
        with pytest.raises(DevError, match="monitoring_account"):
            stack.up(workspace, executor, with_monitoring=True)
        assert accounts.read_text() == "[]\n"
    finally:
        try:
            stack.down(workspace, executor, volumes=False)
        finally:
            try:
                # Gatus and VictoriaMetrics wrote their stores as their own uid.
                reclaim(core_root)
            finally:
                try:
                    if executor.images:
                        subprocess.run(
                            ["docker", "image", "rm", *sorted(executor.images)],
                            check=True,
                            capture_output=True,
                            text=True,
                        )
                finally:
                    harness.close()


def test_dev_help_exposes_monitoring_without_dry_run() -> None:
    result = CliRunner().invoke(app, ["dev", "up", "--with-monitoring", "--help"])
    assert result.exit_code == 0
    assert "--with-monitoring" in result.stdout.partition("Options")[2]
    assert "--core" in result.stdout and "--json" in result.stdout
    assert "--dry-run" not in result.stdout
    group = CliRunner().invoke(app, ["dev", "--help"])
    assert group.exit_code == 0
    assert "MB_DEV_NAMESPACE" in group.stdout


def test_bootstrap_bundle_reuses_output_and_rebuilds_changed_import(
    tmp_path: Path,
) -> None:
    from monitoring_bundle_support import bootstrap_bundle

    dependency = tmp_path / "dependency.ts"
    data = tmp_path / "data.json"
    data.write_text('{"value": 1}\n')
    dependency.write_text(
        'import data from "./data.json"; export const value = data.value;\n'
    )
    entry = tmp_path / "entry.ts"
    entry.write_text('import {value} from "./dependency.ts"; console.log(value);\n')
    bundle = bootstrap_bundle(entry)
    original = bundle.read_bytes()
    modified = bundle.stat().st_mtime_ns
    assert bootstrap_bundle(entry).stat().st_mtime_ns == modified
    data.write_text('{"value": 2}\n')
    changed = bootstrap_bundle(entry).read_bytes()
    assert changed != original
    dependency.write_text("export const value = 3;\n")
    assert bootstrap_bundle(entry).read_bytes() != changed


def test_bootstrap_bundle_is_removed_at_session_finish() -> None:
    target = "test_bootstrap_bundle_reuses_output_and_rebuilds_changed_import"
    program = f"""
import os
from pathlib import Path
import pytest
assert pytest.main([{__file__!r} + '::{target}', '-q']) == 0
state = Path({str(ROOT)!r}) / '.metrics_book/state'
assert not (state / ('bootstrap-' + os.environ['MB_CLI_RUN_ID'])).exists()
"""
    subprocess.run([sys.executable, "-c", program], cwd=ROOT, check=True)


@pytest.mark.parametrize("previews", [False, True])
def test_preview_account_selects_profile(acme: Path, previews: bool) -> None:
    from metrics_book.dev.monitoring import preview_declared

    path = acme / "access/service_accounts.yml"
    accounts = yaml.safe_load(
        (ROOT / "examples/ecommerce/access/service_accounts.yml").read_text()
    )
    path.write_text(
        yaml.safe_dump(
            [
                account
                for account in accounts
                if previews or account["name"] != "report_preview"
            ]
        )
    )
    assert preview_declared(acme) == previews
