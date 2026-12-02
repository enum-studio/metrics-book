import json
import stat
import subprocess
from dataclasses import replace
from pathlib import Path

import pytest
import yaml
from monitoring_bootstrap_security_test import Harness, harness

from metrics_book.dev import DevError
from metrics_book.dev.images import project_images
from metrics_book.dev.process import SubprocessExecutor
from metrics_book.dev.stack import open_stack
from metrics_book.dev.workspace import locate
from metrics_book.output.refusal import RefusalError

__all__ = ["harness"]


def provision(instance: Harness) -> bool:
    from metrics_book.dev.monitoring import provision_previews

    return provision_previews(instance.stack, instance.executor)


def saved_path(instance: Harness) -> Path:
    from metrics_book.dev.monitoring import PREVIEW_ENV_FILE

    return instance.root / PREVIEW_ENV_FILE


def test_preview_bootstrap_reuses_one_private_key(harness: Harness) -> None:
    assert provision(harness)
    path = saved_path(harness)
    previous = path.read_bytes()
    assert stat.S_IMODE(path.stat().st_mode) == 0o600
    for _ in range(4):
        harness.command()
        assert provision(harness)
        unchanged = path.read_bytes() == previous
        assert unchanged
    assert harness.command(action="preview_stats") == {"attempts": 1, "count": 1}
    assert harness.command(action="session_stats") == {"sessions": 0}


def test_kept_preview_key_recovers_after_a_fresh_database(harness: Harness) -> None:
    assert provision(harness)
    previous = saved_path(harness).read_bytes()
    harness.command(action="fresh_database")
    assert harness.command(action="preview_stats")["count"] == 0
    assert provision(harness)
    unchanged = saved_path(harness).read_bytes() == previous
    assert unchanged
    assert harness.command(action="preview_stats") == {"attempts": 2, "count": 1}


def test_project_without_preview_account_does_nothing(harness: Harness) -> None:
    path = harness.root / "access/service_accounts.yml"
    accounts = yaml.safe_load(path.read_text())
    path.write_text(
        yaml.safe_dump([a for a in accounts if a["name"] != "report_preview"])
    )
    harness.command()
    assert not provision(harness)
    assert not saved_path(harness).exists()
    assert harness.command(action="preview_stats") == {"attempts": 0, "count": 0}


@pytest.mark.parametrize("mode,flag", [("production", "1"), ("test", "0")])
def test_preview_bootstrap_requires_live_dev_sign_in(
    harness: Harness, mode: str, flag: str
) -> None:
    assert provision(harness)
    harness.command(mode=mode, flag=flag)
    with pytest.raises(DevError, match="monitoring_dev_auth"):
        provision(harness)
    assert harness.command(action="preview_stats") == {"attempts": 1, "count": 1}


def test_lost_preview_enrollment_reply_does_not_issue_another_key(
    harness: Harness,
) -> None:
    harness.command(transport="drop")
    with pytest.raises(DevError):
        provision(harness)
    harness.command()
    assert provision(harness)
    assert harness.command(action="preview_stats") == {"attempts": 1, "count": 1}


@pytest.mark.parametrize("declared", [True, False])
def test_preview_env_file_reaches_jobs_only(acme: Path, declared: bool) -> None:
    from metrics_book.dev.monitoring import PREVIEW_ENV_FILE

    if declared:
        (acme / "access/service_accounts.yml").write_text(
            yaml.safe_dump(
                [
                    {
                        "name": "report_preview",
                        "owner": "test@example.com",
                        "roles": ["viewer"],
                        "attributes": {},
                        "credential_kinds": ["key_pair"],
                        "max_key_age_days": 90,
                    }
                ]
            )
        )
    path = acme / PREVIEW_ENV_FILE
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("REPORT_PREVIEW_PRIVATE_JWK=synthetic-preview-only\n")
    path.chmod(0o600)
    opened = open_stack(locate(acme), project_images("acme", "a" * 40))
    executor = SubprocessExecutor()
    before_bootstrap = executor.capture(
        opened.compose("config", "--format", "json"), acme, opened.environment()
    )
    withheld = "synthetic-preview-only" not in before_bootstrap
    assert withheld
    opened = replace(opened, with_previews=declared)
    resolved = executor.capture(
        opened.compose("config", "--format", "json"), acme, opened.environment()
    )
    services = json.loads(resolved)["services"]
    assert {
        name
        for name, service in services.items()
        if "REPORT_PREVIEW_PRIVATE_JWK" in service.get("environment", {})
    } == ({"jobs"} if declared else set())
    if declared:
        assert (
            services["jobs"]["environment"]["REPORT_PREVIEW_PRIVATE_JWK"]
            == "synthetic-preview-only"
        )
    production = subprocess.check_output(
        [
            "docker",
            "compose",
            "--project-directory",
            str(acme),
            "--file",
            str(acme / "compose.yml"),
            "--env-file",
            str(opened.env_files[0]),
            "config",
            "--format",
            "json",
        ],
        cwd=acme,
        env=executor.environment(opened.environment()),
        stdin=subprocess.DEVNULL,
        text=True,
        errors="replace",
    )
    absent = "synthetic-preview-only" not in production
    assert absent


def test_preview_bootstrap_refuses_an_exposed_private_file(harness: Harness) -> None:
    assert provision(harness)
    path = saved_path(harness)
    path.chmod(0o644)
    with pytest.raises(DevError, match="monitoring_storage"):
        provision(harness)
    assert harness.command(action="preview_stats") == {"attempts": 1, "count": 1}
    assert harness.command(action="session_stats") == {"sessions": 0}


@pytest.mark.parametrize("pretty", [False, True])
def test_preview_file_must_be_canonical_dotenv(
    harness: Harness, pretty: bool, capsys: pytest.CaptureFixture[str]
) -> None:
    from metrics_book.remote.key_material import generate_key

    key = generate_key()
    key.private_jwk["kid"] = "synthetic-private-file-canary"
    path = saved_path(harness)
    path.parent.mkdir(parents=True, mode=0o700)
    content = json.dumps(key.private_jwk, indent=2 if pretty else None)
    path.write_text(("REPORT_PREVIEW_PRIVATE_JWK=" if pretty else "") + content + "\n")
    path.chmod(0o600)
    with pytest.raises(DevError, match="preview_key_invalid") as caught:
        provision(harness)
    assert "Remove" in str(caught.value)
    captured = capsys.readouterr()
    assert (
        "synthetic-private-file-canary"
        not in str(caught.value) + captured.out + captured.err
    )
    assert harness.command(action="preview_stats") == {"attempts": 0, "count": 0}


def test_ambient_preview_file_is_withheld_before_bootstrap(
    acme: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    planted = acme / "planted"
    planted.write_text("REPORT_PREVIEW_PRIVATE_JWK=synthetic-ambient-canary\n")
    monkeypatch.setenv("MB_DEV_PREVIEW_ENV_FILE", str(planted))
    opened = open_stack(locate(acme), project_images("acme", "a" * 40))
    resolved = SubprocessExecutor().capture(
        opened.compose("config", "--format", "json"), acme, opened.environment()
    )
    assert "synthetic-ambient-canary" not in resolved


@pytest.mark.parametrize("action", ["preview_revoke", "preview_age"])
def test_unusable_kept_preview_key_is_replaced(harness: Harness, action: str) -> None:
    assert provision(harness)
    previous = saved_path(harness).read_bytes()
    harness.command(action=action)
    assert provision(harness)
    replaced = previous != saved_path(harness).read_bytes()
    assert replaced
    assert harness.command(action="preview_stats")["attempts"] >= 2
    for _ in range(3):
        assert provision(harness)
    assert harness.command(action="preview_stats")["count"] == (
        1 if action == "preview_revoke" else 2
    )


def test_lost_files_stop_at_cap_with_public_recovery_route(harness: Harness) -> None:
    assert provision(harness)
    saved_path(harness).unlink()
    assert provision(harness)
    saved_path(harness).unlink()
    with pytest.raises(DevError, match="too_many_live_keys") as caught:
        provision(harness)
    assert "DELETE /api/v1/admin/service-accounts/report_preview/keys/" in str(
        caught.value
    )
    assert harness.command(action="preview_stats")["count"] == 2


@pytest.mark.parametrize("roles", ["[]", "[admin]"])
def test_preview_bootstrap_refuses_retired_file(harness: Harness, roles: str) -> None:
    (harness.root / "access/assignments.yml").write_text(
        f"- email: dev@metrics-book.test\n  provider: dev\n  roles: {roles}\n"
    )
    harness.command()
    with pytest.raises(RefusalError) as caught:
        provision(harness)
    assert caught.value.refusals[0].code == "project.assignments_retired"
    assert not saved_path(harness).exists()
    assert harness.command(action="auth_stats") == {"sign_ins": 0}


@pytest.mark.parametrize("ending", [b"\r\n", b"\r", b"\xff\n"])
def test_preview_file_requires_a_literal_unix_newline(
    harness: Harness, ending: bytes
) -> None:
    assert provision(harness)
    path = saved_path(harness)
    path.write_bytes(path.read_bytes().rstrip(b"\n") + ending)
    with pytest.raises(DevError, match="preview_key_invalid") as caught:
        provision(harness)
    assert "Remove" in str(caught.value)
    assert harness.command(action="preview_stats") == {"attempts": 1, "count": 1}


@pytest.mark.parametrize(
    "transport,code",
    [
        ("preview_plain_500", "preview_api"),
        ("preview_array", "preview_api"),
        ("preview_not_ready", "not_ready"),
    ],
)
def test_preview_api_refusals_do_not_blame_storage_or_orphans(
    harness: Harness, transport: str, code: str, capsys: pytest.CaptureFixture[str]
) -> None:
    harness.command(transport=transport)
    with pytest.raises(DevError, match="^" + code + ":") as caught:
        provision(harness)
    captured = capsys.readouterr()
    text = str(caught.value) + captured.out + captured.err
    assert "synthetic-api-canary" not in text
    assert "DELETE" not in text
    assert "api" in text


@pytest.mark.parametrize(
    "name,content",
    [
        ("service_accounts", "null"),
        ("service_accounts", "[{}]"),
        ("service_accounts", "[1]"),
        ("assignments", "null"),
        ("assignments", "[{provider: dev}]"),
        ("assignments", "[1]"),
        ("assignments", "[{provider: dev, roles: null}]"),
    ],
)
def test_malformed_preview_declarations_refuse_before_authentication(
    harness: Harness, name: str, content: str
) -> None:
    (harness.root / "access" / (name + ".yml")).write_text(content)
    if name == "assignments":
        with pytest.raises(RefusalError) as caught:
            provision(harness)
        assert caught.value.refusals[0].code == "project.assignments_retired"
        assert caught.value.refusals[0].field == "access/assignments.yml"
    else:
        with pytest.raises(DevError, match="preview_declarations"):
            provision(harness)
    assert not saved_path(harness).exists()
    assert harness.command(action="auth_stats") == {"sign_ins": 0}
