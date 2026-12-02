from pathlib import Path

import pytest

from metrics_book.dev.access import BOOTSTRAP


@pytest.mark.parametrize(
    "mode,flag",
    [
        ("production", "1"),
        ("development", "0"),
        ("test", ""),
        ("", "1"),
        ("development", "1"),
    ],
)
def test_local_dev_bootstrap_refuses_missing_locks_or_connection(
    monkeypatch: pytest.MonkeyPatch, mode: str, flag: str
) -> None:
    monkeypatch.setenv("NODE_ENV", mode)
    monkeypatch.setenv("ALLOW_DEV_SIGN_IN", flag)
    monkeypatch.delenv("MIGRATOR_DATABASE_URL", raising=False)
    import subprocess

    result = subprocess.run(
        [
            "node",
            "--input-type=module",
            "--eval",
            BOOTSTRAP,
            "test:local-operator:1000",
        ],
        cwd=Path(__file__).resolve().parents[4] / "apps/api",
        stdin=subprocess.DEVNULL,
        capture_output=True,
        check=False,
    )
    assert result.returncode == 1
    assert result.stdout == b""
    assert result.stderr == b""


def test_dev_bootstrap_refuses_a_remote_docker_context(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import subprocess

    from metrics_book.dev import DevError
    from metrics_book.dev.access import bootstrap_access
    from metrics_book.dev.identity import derive_dev_identity
    from metrics_book.dev.images import Images
    from metrics_book.dev.process import SubprocessExecutor
    from metrics_book.dev.stack import Stack

    monkeypatch.setenv("DOCKER_CONFIG", str(tmp_path / "docker"))
    monkeypatch.delenv("DOCKER_HOST", raising=False)
    monkeypatch.setenv("DOCKER_CONTEXT", "remote-bootstrap-refusal")
    subprocess.run(
        [
            "docker",
            "context",
            "create",
            "remote-bootstrap-refusal",
            "--docker",
            "host=tcp://127.0.0.1:1",
        ],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        check=True,
    )
    stack = Stack(
        tmp_path,
        derive_dev_identity(tmp_path),
        Images("api", "jobs", "anfra", "cerbos"),
        tmp_path / "compose.dev.yml",
        (),
    )
    with pytest.raises(DevError, match="access_bootstrap_local"):
        bootstrap_access(stack, SubprocessExecutor())
    assert not (tmp_path / "stack.yml").exists()


def test_bootstrap_overlay_drops_worker_authority_and_provider_mounts(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import json
    import subprocess

    import yaml

    from metrics_book.dev.access import BOOTSTRAP_OVERLAY

    monkeypatch.setenv("MIGRATOR_PASSWORD", "synthetic-compose-test-only")
    base = tmp_path / "compose.yml"
    base.write_text(
        yaml.safe_dump(
            {
                "services": {
                    "jobs": {
                        "image": "busybox:1.37.0",
                        "user": "0:0",
                        "read_only": True,
                        "cap_drop": ["ALL"],
                        "cap_add": ["CHOWN", "SETUID", "SETGID", "KILL", "SETPCAP"],
                        "security_opt": ["no-new-privileges:true"],
                        "networks": ["data", "egress"],
                        "volumes": [f"{tmp_path}:/worker-store:ro"],
                        "environment": {"PROVIDER_PASSWORD": "synthetic-not-for-cli"},
                        "env_file": [str(tmp_path / "provider-values")],
                    }
                },
                "networks": {"data": {"internal": True}, "egress": {}},
            }
        )
    )
    (tmp_path / "provider-values").write_text("PROVIDER_TOKEN=synthetic-not-for-cli\n")
    overlay = tmp_path / "bootstrap.yml"
    overlay.write_text(BOOTSTRAP_OVERLAY)
    rendered = subprocess.run(
        [
            "docker",
            "compose",
            "--project-name",
            "mb_bootstrap_guard",
            "--file",
            str(base),
            "--file",
            str(overlay),
            "config",
            "--format",
            "json",
        ],
        capture_output=True,
        text=True,
        check=True,
    )
    service = json.loads(rendered.stdout)["services"]["jobs"]
    assert not service.get("cap_add")
    assert service["cap_drop"] == ["ALL"]
    assert service["read_only"] is True
    assert service["security_opt"] == ["no-new-privileges:true"]
    assert not service.get("volumes")
    assert not service.get("env_file")
    assert list(service["networks"]) == ["data"]
    assert set(service["environment"]) == {
        "NODE_ENV",
        "ALLOW_DEV_SIGN_IN",
        "PROJECT_ROOT",
        "MIGRATOR_DATABASE_URL",
    }
