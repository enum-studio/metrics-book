import io
import json
import os
import subprocess
from pathlib import Path

import pytest
from check_support import ContainerRunner
from check_support import run_container as start_container
from cli_support import Repository

from metrics_book.checks.registry import Outcome, checks_for, invocations
from metrics_book.checks.runner import CheckResult, format_result, run_checks
from metrics_book.checks.tools import TRIVY_CANARY, config_snapshot, resolve

PATHS = [Path("README.md")]
CHECK = next(c for c in checks_for(PATHS, all=True) if c.name == "trivy_config")
INVOCATION = invocations(CHECK, PATHS)[0]


@pytest.fixture
def run_container(docker_engine: None) -> ContainerRunner:
    """Run each scan the way the gate does: on a private snapshot of the checkout."""

    def run(
        repository: Repository, command: list[str]
    ) -> subprocess.CompletedProcess[str]:
        live = f"{repository.root}:/src:ro"
        assert live in command
        with config_snapshot(repository.root) as snapshot:
            shipped = [
                f"{snapshot}:/src:ro" if part == live else part for part in command
            ]
            assert not any(part.startswith(f"{repository.root}:") for part in shipped)
            return start_container(repository, shipped)

    return run


def test_other_config_types_cannot_prove_dockerfile_coverage(
    run_container: ContainerRunner,
    repository: Repository,
) -> None:
    repository.write(
        "Dockerfile.yaml",
        "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: example\n"
        "data:\n  key: value\n",
    )
    repository.commit()
    result = run_container(repository, resolve(INVOCATION.argv, repository.root))
    assert any(e["Type"] == "kubernetes" for e in json.loads(result.stdout)["Results"])
    verdict = grade(repository, result)
    assert not verdict.passed, verdict.output_tail
    assert verdict.findings[0]["code"] == "trivy_scan_incomplete"


def grade(
    repository: Repository, result: subprocess.CompletedProcess[str]
) -> CheckResult:
    (verdict,) = run_checks(
        [INVOCATION],
        lambda _a, _r: Outcome(result.returncode, result.stdout, result.stderr),
        repository.root,
    )
    return verdict


def test_remote_terraform_modules_cannot_pass_unread(
    run_container: ContainerRunner, repository: Repository
) -> None:
    repository.write(
        "main.tf",
        'module "remote" {\n source = "git::https://github.com/terraform-aws-modules/terraform-aws-vpc.git?ref=v5.0.0"\n}\n',
    )
    repository.commit()
    result = run_container(repository, resolve(INVOCATION.argv, repository.root))
    assert "[terraform evaluator] Failed to load module" in result.stderr
    verdict = grade(repository, result)
    assert not verdict.passed, verdict.output_tail
    refusal = verdict.findings[0]
    assert refusal["code"] == "trivy_module_unread"
    assert "Vendor" in refusal["suggestion"]


@pytest.mark.parametrize(
    "cause,action",
    [
        ("dev", "Move"),
        ("proc", "Move"),
        ("sys", "Move"),
        ("symlink", "regular file"),
        ("parse", "Fix the content"),
        ("parse_unicode", "Fix the content"),
    ],
)
def test_missing_dockerfile_suggestion_addresses_its_cause(
    run_container: ContainerRunner, repository: Repository, cause: str, action: str
) -> None:
    name = cause + "/Dockerfile" if cause in {"dev", "proc", "sys"} else "Dockerfile"
    if cause == "parse_unicode":
        name = "æ/Dockerfile"
    repository.write(
        name,
        "INVALID instruction\n"
        if cause.startswith("parse")
        else "FROM scratch\nUSER 65532\n",
    )
    if cause == "symlink":
        (repository.root / name).rename(repository.root / "source.txt")
        (repository.root / name).symlink_to("source.txt")
    repository.commit()
    result = grade(
        repository, run_container(repository, resolve(INVOCATION.argv, repository.root))
    )
    assert not result.passed, result.output_tail
    assert action in result.findings[0]["suggestion"]


@pytest.mark.parametrize("scanned", [0, 1, 2])
def test_trivy_proves_every_tracked_config_was_read(
    run_container: ContainerRunner, repository: Repository, scanned: int
) -> None:
    for name in ("Dockerfile", "nested/build.Dockerfile"):
        repository.write(name, "FROM scratch\nUSER 65532\n")
    repository.write(".gitignore", "nested/\n")
    repository.write("Dockerfile.dockerignore", "*\n")
    repository.git("add", "--force", "nested/build.Dockerfile")
    repository.commit()
    scan_command = resolve(INVOCATION.argv, repository.root)
    if scanned == 1:
        repository.write(".gitignore", "nested/\nnotes/\n")
        repository.write("notes/Dockerfile", "FROM scratch\nUSER 65532\n")
    if scanned < 2:
        scan_command += ["--skip-files", "nested/build.Dockerfile"]
    if scanned == 0:
        scan_command += ["--skip-files", "Dockerfile"]
    result = run_container(repository, scan_command)
    assert result.returncode == 0, result.stdout + result.stderr
    verdict = grade(repository, result)
    assert verdict.passed == (scanned == 2), verdict.output_tail
    if scanned < 2:
        (finding,) = verdict.findings
        assert finding["code"] == "trivy_scan_incomplete"
        assert finding["field"] == "scanned_files"
        assert finding["value"] == {
            "expected": 2,
            "scanned": scanned,
            "missing": (["Dockerfile"] if scanned == 0 else [])
            + ["nested/build.Dockerfile"],
        }
        assert (
            finding["rule"]
            == "Every tracked Dockerfile must have a config target of type dockerfile"
        )
        assert finding["rule"] and finding["suggestion"]
        assert "nested/build.Dockerfile" in verdict.output_tail
    else:
        assert "2/2" in verdict.output_tail
    assert scan_command[scan_command.index("--network") + 1] == "none"
    assert "--init" in scan_command
    assert f"{TRIVY_CANARY}:/mb/canary/Dockerfile:ro" in scan_command
    script = str(TRIVY_CANARY.with_name("trivy_scan.sh"))
    assert script + ":/mb/trivy_scan.sh:ro" in scan_command
    assert "Downloading" not in result.stderr
    report = json.loads(result.stdout)
    assert len(report.get("Results", [])) == scanned + (scanned == 1)


def test_trivy_reports_a_project_without_config_files(
    run_container: ContainerRunner, repository: Repository
) -> None:
    result = run_container(repository, resolve(INVOCATION.argv, repository.root))
    verdict = grade(repository, result)
    assert verdict.passed, verdict.output_tail
    assert "no tracked Dockerfiles" in verdict.output_tail
    assert not verdict.findings


def test_trivy_reports_high_findings_with_their_rule(
    run_container: ContainerRunner, repository: Repository
) -> None:
    repository.write("Dockerfile", "FROM scratch\nUSER root\n")
    result = run_container(repository, resolve(INVOCATION.argv, repository.root))
    verdict = grade(repository, result)
    assert not verdict.passed
    assert any(
        f["rule"] == "DS-0002" and f["severity"] == "HIGH" for f in verdict.findings
    )
    assert "DS-0002" in verdict.output_tail


def test_trivy_keeps_findings_from_other_types(
    run_container: ContainerRunner, repository: Repository
) -> None:
    repository.write(
        "main.tf", 'resource "aws_s3_bucket" "public" {\n acl = "public-read"\n}\n'
    )
    result = run_container(repository, resolve(INVOCATION.argv, repository.root))
    verdict = grade(repository, result)
    assert any(
        entry["Type"] == "terraform" for entry in json.loads(result.stdout)["Results"]
    )
    assert not verdict.passed
    assert any(
        f["file"] == "main.tf" and f["severity"] == "HIGH" for f in verdict.findings
    )


def test_trivy_does_not_parse_other_configs(
    run_container: ContainerRunner, repository: Repository
) -> None:
    repository.write("unrelated.json", "// comments are not JSON\n")
    repository.write("unrelated.yaml", "[" * 2000)
    repository.commit()
    from metrics_book.checks.verdict import trivy_report

    scanned = run_container(repository, resolve(INVOCATION.argv, repository.root))
    result = trivy_report(
        scanned.stdout, scanned.stderr, scanned.returncode, repository.root
    )
    assert result.exit_code == 0, result.output
    assert "no tracked Dockerfiles" in result.output


@pytest.mark.parametrize(
    "report",
    [
        "",
        "{",
        '{"SchemaVersion": 1, "ArtifactType": "filesystem"}',
        '{"SchemaVersion": 2, "ArtifactType": "container_image"}',
        '{"SchemaVersion": 2, "ArtifactType": "filesystem", "Results": [{}]}',
        '{"SchemaVersion": 2, "ArtifactType": "filesystem", "Results": 1}',
    ],
)
def test_trivy_refuses_a_report_it_cannot_read_and_shows_why(
    repository: Repository, report: str
) -> None:
    from metrics_book.checks.verdict import trivy_report

    # What a scan aborted by a file deleted mid-walk leaves: no report.
    fatal = "FATAL\tFatal error\trun error: lstat cache/x.pyc: no such file\n"
    outcome = trivy_report(
        report, fatal + 'MB_TRIVY_CANARY\n{"Results": []}', 1, repository.root
    )
    assert outcome.exit_code == 1
    refusal = json.loads(outcome.output)
    assert refusal["code"] == "trivy_report_invalid"
    assert refusal["value"] is None
    assert outcome.stderr == fatal


@pytest.mark.parametrize("fault", ["missing", "passing", "artifact", "target", "class"])
def test_trivy_refuses_a_missing_or_passing_canary(
    run_container: ContainerRunner, repository: Repository, fault: str
) -> None:
    from metrics_book.checks.verdict import trivy_report

    result = run_container(repository, resolve(INVOCATION.argv, repository.root))
    logs, marker, evidence = result.stderr.partition("MB_TRIVY_CANARY\n")
    assert marker, result.stderr
    if fault != "missing":
        report = json.loads(evidence)
        if fault == "artifact":
            report["ArtifactName"] = "wrong"
        elif fault in {"target", "class"}:
            report["Results"][0][fault.title()] = "wrong"
        for target in report["Results"]:
            for hit in target["Misconfigurations"]:
                if fault == "passing" and hit["ID"] == "DS-0002":
                    hit["Status"] = "PASS"
        logs += marker + json.dumps(report)
    outcome = trivy_report(result.stdout, logs, result.returncode, repository.root)
    assert outcome.exit_code == 1
    refusal = json.loads(outcome.output)
    assert refusal["code"] == "trivy_canary_failed"
    assert refusal["field"] and refusal["rule"] and refusal["suggestion"]
    assert refusal["value"]
    if fault == "passing":
        assert "DS-0002" not in refusal["value"]["failed_rules"]


@pytest.mark.parametrize("name", ["Dockerfile", "bad-\udcff.Dockerfile"])
def test_tracked_deleted_dockerfiles_are_reported(
    run_container: ContainerRunner, repository: Repository, name: str
) -> None:
    blob = repository.git("rev-parse", "HEAD:README.md").strip()
    repository.git("update-index", "--add", "--cacheinfo", f"100644,{blob},{name}")
    result = grade(
        repository, run_container(repository, resolve(INVOCATION.argv, repository.root))
    )
    assert not result.passed, result.output_tail
    assert result.findings[0]["value"]["missing"] == [name]
    assert "Restore" in result.findings[0]["suggestion"]
    with io.TextIOWrapper(io.BytesIO(), encoding="utf-8", errors="strict") as stream:
        stream.write(format_result(result))
        stream.flush()


@pytest.mark.parametrize(
    "name", ["dockerfile", "containerfile", "DOCKERFILE", "DockerFile"]
)
def test_unscanned_lowercase_dockerfiles_need_a_rename(
    run_container: ContainerRunner, repository: Repository, name: str
) -> None:
    repository.write(name, "FROM scratch\nUSER 65532\n")
    repository.commit()
    verdict = grade(
        repository, run_container(repository, resolve(INVOCATION.argv, repository.root))
    )
    assert not verdict.passed
    assert verdict.findings[0]["code"] == "trivy_scan_incomplete"
    assert "Rename" in str(verdict.findings[0]["suggestion"])


def test_a_symlinked_folder_pointing_outside_the_checkout_is_not_scanned(
    run_container: ContainerRunner, repository: Repository, tmp_path: Path
) -> None:
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "Dockerfile").write_text("FROM scratch\n")
    repository.write("Dockerfile", "FROM scratch\nUSER 65532\n")
    (repository.root / "linked").symlink_to(outside, target_is_directory=True)
    repository.commit()
    with config_snapshot(repository.root) as snapshot:
        assert not (snapshot / "linked").exists()
    result = run_container(repository, resolve(INVOCATION.argv, repository.root))
    assert "linked" not in result.stdout
    assert str(outside) not in result.stdout + result.stderr


@pytest.mark.parametrize(
    "link", [".metrics_book/state", ".metrics_book/state/trivy_config"]
)
def test_a_symlinked_snapshot_parent_refuses_and_writes_nothing_through_it(
    repository: Repository, tmp_path: Path, link: str
) -> None:
    from metrics_book.checks.runner import subprocess_runner

    target = tmp_path / "target"
    target.mkdir()
    (repository.root / link).parent.mkdir(parents=True, exist_ok=True)
    (repository.root / link).symlink_to(target, target_is_directory=True)
    repository.write("Dockerfile", "FROM scratch\nUSER 65532\n")
    repository.commit()
    outcome = subprocess_runner(resolve_argv(), repository.root)
    assert outcome.exit_code == 1 and not outcome.started
    assert outcome.output.startswith("trivy_snapshot_unsafe: ")
    assert list(target.rglob("*")) == []
    assert os.path.islink(repository.root / link)


def resolve_argv() -> list[str]:
    return ["trivy", "config", "--exit-code", "1", "."]
