import json
import os
import sys
from pathlib import Path

import pytest
import testkit
import yaml

from metrics_book.checks.image_scan import image_report, main, trivy_cache
from metrics_book.checks.registry import checks_for
from metrics_book.checks.tools import CONFIG, TOOLS, resolve

ROOT = Path(__file__).resolve().parents[4]


def test_image_scan_is_required_only_with_all() -> None:
    paths = [Path("README.md")]
    assert "trivy_image" not in {c.name for c in checks_for(paths, all=False)}
    check = next(c for c in checks_for(paths, all=True) if c.name == "trivy_image")
    assert check.required and check.needs_all


def test_image_tags_belong_to_this_checkout() -> None:
    from metrics_book.checks.image_scan import image_tags
    from metrics_book.dev.identity import derive_dev_identity

    tags = image_tags(ROOT)
    identity = derive_dev_identity(ROOT, namespace="").project_name
    assert f"metrics-book-api:{identity}" in tags
    assert f"metrics-book-jobs:{identity}" in tags
    assert len(tags) == 6
    assert all("ghcr.io" not in tag for tag in tags)


@pytest.mark.parametrize("fetch", [False, True])
def test_image_scanner_uses_archives_and_only_a_writable_database_cache(
    tmp_path: Path, fetch: bool
) -> None:
    archive = tmp_path / ".metrics_book/state/archive/image.tar"
    archive.parent.mkdir(parents=True)
    archive.touch()
    arguments = ["--download-db-only"] if fetch else ["--input", str(archive)]
    command = resolve(["trivy", "image", *arguments], tmp_path)
    mounts = [
        command[index + 1] for index, part in enumerate(command) if part == "--volume"
    ]
    assert TOOLS["trivy"].image in command
    assert "--init" in command
    assert command[command.index("--user") + 1] == f"{os.getuid()}:{os.getgid()}"
    assert "docker.sock" not in " ".join(command)
    assert f"{ROOT}:/src:ro" not in mounts and not any(
        "/.git" in value for value in mounts
    )
    mode = "rw" if fetch else "ro"
    cache = next(value for value in mounts if value.endswith(f":/trivy-cache:{mode}"))
    assert not Path(cache.split(":")[0]).is_relative_to(tmp_path)
    assert not Path(cache.split(":")[0]).is_relative_to(ROOT)
    if fetch:
        assert mounts == [cache] and "--network" not in command
        assert (
            "--download-db-only" in command[-1]
            and "--download-java-db-only" in command[-1]
        )
        assert (
            "mirror.gcr.io/aquasec/trivy-db:2,ghcr.io/aquasecurity/trivy-db:2"
            in command[-1]
        )
        assert "ghcr.io/aquasecurity/trivy-java-db:1" in command[-1]
        return
    assert command[command.index("--network") + 1] == "none"
    assert set(mounts) == {
        cache,
        f"{archive.parent}:/image:ro",
        f"{CONFIG}/trivyignore.yaml:/mb/config/trivyignore.yaml:ro",
    }
    assert command[command.index("--config") + 1] == "/dev/null"
    assert command[command.index("--ignorefile") + 1] == "/mb/config/trivyignore.yaml"
    assert command[command.index("--severity") + 1] == "HIGH,CRITICAL"
    assert "--skip-db-update" in command and "--skip-java-db-update" in command
    assert "--disable-telemetry" in command
    assert command[command.index("--cache-backend") + 1] == "memory"
    assert CONFIG.as_posix() not in command


@pytest.mark.parametrize("arguments", [[], ["example:tag"], ["--input"]])
def test_image_scan_without_an_archive_cannot_pull(arguments: list[str]) -> None:
    from metrics_book.checks.tools import ToolUnavailableError

    with pytest.raises(ToolUnavailableError, match="trivy_image_input_required"):
        resolve(["trivy", "image", *arguments], ROOT)


@pytest.mark.parametrize(
    "severity,fixed,ignored,failed,source",
    [
        ("LOW", True, False, False, "/mb/config/trivyignore.yaml"),
        ("HIGH", True, False, True, "/mb/config/trivyignore.yaml"),
        ("CRITICAL", True, False, True, "/mb/config/trivyignore.yaml"),
        ("HIGH", False, False, False, "/mb/config/trivyignore.yaml"),
        ("CRITICAL", False, False, True, "/mb/config/trivyignore.yaml"),
        ("CRITICAL", False, True, False, "/mb/config/trivyignore.yaml"),
        ("CRITICAL", False, True, True, "/src/.trivyignore.yaml"),
        ("CRITICAL", True, True, True, "/mb/config/trivyignore.yaml"),
    ],
)
def test_image_report_fails_at_high_even_if_scanner_exits_zero(
    severity: str, fixed: bool, ignored: bool, failed: bool, source: str
) -> None:
    hit = dict(
        VulnerabilityID="CVE-example",
        PkgName="example",
        Severity=severity,
        InstalledVersion="1",
        FixedVersion="2" if fixed else "",
    )
    report = dict(
        SchemaVersion=2,
        ArtifactType="container_image",
        Metadata={"ImageID": "sha256:example"},
        Results=[dict(Target="image", Vulnerabilities=[hit])],
    )
    if ignored:
        report["Results"] = [
            dict(
                Target="image",
                ExperimentalModifiedFindings=[
                    dict(
                        Type="vulnerability",
                        Status="ignored",
                        Source=source,
                        Finding=hit,
                    )
                ],
            )
        ]
    result = image_report(json.dumps(report), "", 0)
    assert bool(result.exit_code) is failed
    if severity in {"HIGH", "CRITICAL"}:
        assert "CVE-example" in result.output and "suggestion" in result.output
        finding = json.loads(result.output)
        assert finding["package"] == "example" and finding["installed_version"] == "1"
        assert finding["fixed_version"] == ("2" if fixed else "no fix")
        assert finding["image"] == "sha256:example"
        assert finding["level"] == ("error" if failed else "warning")


@pytest.mark.parametrize(
    "changes",
    [
        {"statement": None},
        {"expired_at": None},
        {"expired_at": "2027-03-01"},
        {"expired_at": "2026-11-19"},
        {"purls": []},
        {"paths": ["**"]},
        {"paths": ["file?"]},
        {"paths": ["[abc]"]},
        {"id": "example"},
        {"created_at": "2026-11-21"},
    ],
)
def test_image_exceptions_require_scopes_and_bounded_unexpired_review(
    tmp_path: Path, changes: dict[str, object]
) -> None:
    from datetime import date

    from metrics_book.checks.image_scan import validate_image_ignores
    from metrics_book.checks.tools import ToolUnavailableError

    entry: dict[str, object] = dict(
        id="CVE-2026-12345",
        purls=["pkg:pypi/example@1"],
        statement="Reviewed",
        created_at="2026-11-01",
        expired_at="2026-12-01",
    )
    path = tmp_path / "ignore.yaml"
    path.write_text(yaml.safe_dump(dict(vulnerabilities=[entry])))
    validate_image_ignores(path, today=date(2026, 11, 20))
    entry.update(changes)
    path.write_text(yaml.safe_dump(dict(vulnerabilities=[entry])))
    with pytest.raises(ToolUnavailableError, match="trivy_ignore_invalid") as refused:
        validate_image_ignores(path, today=date(2026, 11, 20))
    finding = json.loads(str(refused.value))
    result = image_report(str(refused.value), "", 1, started=False)
    assert json.loads(result.output) == finding and not result.started
    assert finding["code"] == "trivy_ignore_invalid" and finding["field"] == str(path)
    assert finding["value"]["id"] == entry["id"] and finding["rule"]
    assert finding["value"]["expired_at"] == str(entry["expired_at"])
    assert finding["value"]["today"] == "2026-11-20"
    assert (
        "Renew or remove" in finding["suggestion"]
        and "90 days" in finding["suggestion"]
    )
    assert (
        "Restore" not in result.output and "trivy_report_invalid" not in result.output
    )


@pytest.mark.parametrize(
    "output", ["", "{}", '{"SchemaVersion":2,"ArtifactType":"container_image"}']
)
def test_empty_or_incomplete_image_reports_refuse(output: str) -> None:
    result = image_report(output, "scanner failed", 0)
    assert result.exit_code == 1 and "trivy_report_invalid" in result.output
    assert "other checkouts" in json.loads(result.output)["suggestion"]


def test_unreadable_image_reports_name_the_required_permissions() -> None:
    result = image_report("", "open /image/image.tar: permission denied", 1)
    finding = json.loads(result.output)
    assert result.exit_code == 1 and finding["code"] == "trivy_image_permission"
    assert "read" in finding["suggestion"] and "archive" in finding["suggestion"]
    assert "cache" in finding["suggestion"] and "Restore" not in finding["suggestion"]


@pytest.mark.parametrize("required", [False, True])
def test_missing_local_image_refuses_with_a_build_suggestion(required: bool) -> None:
    from uuid import uuid4

    from metrics_book.checks.image_scan import scan_images

    tag = f"mb_image_scan_missing:{uuid4().hex}"
    result = scan_images(ROOT, [tag], require_images=required)
    finding = json.loads(result.output)
    assert result.exit_code == int(required)
    assert finding["code"] == "trivy_image_unavailable"
    assert finding["value"] == tag and "mb build" in finding["suggestion"]


@pytest.mark.parametrize(
    "directory", [".", "..", "src", ".git", ".metrics_book", ".metrics_book/state"]
)
def test_image_archive_cannot_mount_checkout_directories(
    tmp_path: Path, directory: str
) -> None:
    from metrics_book.checks.tools import ToolUnavailableError

    with pytest.raises(ToolUnavailableError, match="trivy_image_input_required"):
        resolve(
            ["trivy", "image", "--input", str(tmp_path / directory / "image.tar")],
            tmp_path,
        )


def test_resolver_validates_the_real_ignore_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book.checks import tools

    (tmp_path / "trivyignore.yaml").write_text("vulnerabilities: [{id: invalid}]\n")
    monkeypatch.setattr(tools, "CONFIG", tmp_path)
    with pytest.raises(tools.ToolUnavailableError, match="trivy_ignore_invalid"):
        resolve(["trivy", "image", "--download-db-only"], ROOT)


@pytest.mark.parametrize("required", [False, True])
@pytest.mark.parametrize("project", [False, True])
def test_project_without_commit_reports_a_structured_warning(
    tmp_path: Path, required: bool, project: bool
) -> None:
    import subprocess
    import sys

    if project:
        testkit.project(tmp_path, "scan_test")
    subprocess.run(["git", "init", str(tmp_path)], check=True, capture_output=True)
    subprocess.run(
        ["git", "-C", str(tmp_path), "symbolic-ref", "HEAD", "refs/heads/unborn"],
        check=True,
        capture_output=True,
    )
    assert (
        subprocess.run(
            ["git", "-C", str(tmp_path), "rev-parse", "--verify", "HEAD"],
            capture_output=True,
            check=False,
        ).returncode
        != 0
    )
    result = subprocess.run(
        [
            sys.executable,
            "-m",
            "metrics_book.checks.image_scan",
            *(["--require-images"] if required else []),
        ],
        cwd=tmp_path,
        capture_output=True,
        text=True,
        check=False,
    )
    finding = json.loads(result.stdout)
    assert result.returncode == int(required)
    assert finding["code"] == "trivy_image_unavailable" and finding["suggestion"]
    assert finding["severity"] == ("error" if required else "warning")


@pytest.mark.parametrize("required", [False, True])
def test_image_discovery_names_the_real_cause(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str], required: bool
) -> None:
    monkeypatch.chdir(ROOT)
    monkeypatch.setenv("MB_DEV_PORT", "invalid")
    monkeypatch.setattr(
        sys, "argv", ["image_scan", *(["--require-images"] if required else [])]
    )
    assert main() == int(required)
    finding = json.loads(capsys.readouterr().out)
    assert finding["field"] == "stack" and finding["value"] is None
    assert "MB_DEV_PORT" in finding["rule"] and "1024" in finding["rule"]
    assert finding["code"] == "trivy_image_unavailable" and finding["suggestion"]
    assert finding["severity"] == ("error" if required else "warning")


def test_failed_image_save_names_the_image_and_stage(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book.checks import runner
    from metrics_book.checks.image_scan import scan_images
    from metrics_book.checks.registry import Outcome

    outcomes = iter(
        [Outcome(0, "sha256:sample"), Outcome(0, ""), Outcome(1, "", "daemon error")]
    )
    monkeypatch.setattr(runner, "subprocess_runner", lambda argv, cwd: next(outcomes))
    result = scan_images(tmp_path, ["example:local"], require_images=True)

    assert result.exit_code == 1
    finding = json.loads(result.output)
    assert finding["code"] == "trivy_image_archive_failed"
    assert finding["value"] == {"image": "example:local", "exit_code": 1}
    assert finding["field"] == "image" and finding["suggestion"]


def test_image_cache_resolves_symlinked_home_ancestors(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (tmp_path / "alias").symlink_to(tmp_path, target_is_directory=True)
    monkeypatch.setenv("HOME", str(tmp_path / "alias/home"))
    monkeypatch.delenv("RUNNER_TEMP", raising=False)
    assert trivy_cache() == tmp_path / "home/.cache/mb/trivy"


@pytest.mark.parametrize("location", ["checkout", "git_home"])
def test_unsafe_image_cache_has_a_structured_refusal(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, location: str
) -> None:
    from metrics_book.checks.tools import ToolUnavailableError

    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv(
        "RUNNER_TEMP", str(tmp_path / "checkout") if location == "checkout" else ""
    )
    if location == "git_home":
        (home / ".git").mkdir()
    with pytest.raises(ToolUnavailableError, match="trivy_cache_invalid") as refused:
        resolve(["trivy", "image", "--download-db-only"], tmp_path / "checkout")
    finding = json.loads(str(refused.value))
    assert finding["field"] == "cache"
    assert (
        finding["value"] == str(trivy_cache())
        if location == "checkout"
        else ("outside git and project trees" in finding["value"])
    )
    assert finding["rule"] and "RUNNER_TEMP" in finding["suggestion"]
    assert finding["rule"] == (
        "Require a writable resolved cache outside git and project trees"
    )
    assert finding["suggestion"] == (
        "If home is a git repository, "
        "set RUNNER_TEMP to a caller-owned directory outside "
        "git/project trees"
    )


def test_unquoted_expired_ignore_dates_report_a_refusal(tmp_path: Path) -> None:
    from datetime import date

    from metrics_book.checks.image_scan import validate_image_ignores
    from metrics_book.checks.tools import ToolUnavailableError

    path = tmp_path / "ignore.yaml"
    path.write_text(
        "vulnerabilities:\n  - id: CVE-2026-12345\n"
        "    purls: [pkg:pypi/example@1]\n    statement: Reviewed\n"
        "    created_at: 2026-11-01\n    expired_at: 2026-11-19\n"
    )
    with pytest.raises(ToolUnavailableError, match="trivy_ignore_invalid") as refused:
        validate_image_ignores(path, today=date(2026, 11, 20))
    finding = json.loads(str(refused.value))
    assert finding["value"]["expired_at"] == "2026-11-19"
    assert finding["value"]["today"] == "2026-11-20"
