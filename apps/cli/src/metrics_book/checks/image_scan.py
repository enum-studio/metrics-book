"""Scan locally built images through the pinned scanner and the shared runner."""

import argparse
import json
import os
import re
import signal
import sys
from datetime import UTC, date, datetime
from pathlib import Path
from tempfile import TemporaryDirectory

import yaml

from metrics_book.checks.registry import Outcome
from metrics_book.checks.tools import ToolUnavailableError
from metrics_book.checks.verdict import trivy_refusal
from metrics_book.dev import DevError
from metrics_book.dev.images import core_images, git_commit, project_images
from metrics_book.dev.process import SubprocessExecutor
from metrics_book.dev.workspace import locate
from metrics_book.output.refusal import RefusalError
from metrics_book.remote.private_dir import open_private_dir


def trivy_cache() -> Path:
    temporary = os.environ.get("RUNNER_TEMP")
    return (
        Path(temporary) / "mb/trivy" if temporary else Path.home() / ".cache/mb/trivy"
    ).resolve()


def validate_image_ignores(path: Path, *, today: date | None = None) -> None:
    value: object = None
    current = today or datetime.now(UTC).date()
    try:
        for entry in yaml.safe_load(path.read_text())["vulnerabilities"]:
            value = dict(
                id=entry.get("id"),
                expired_at=str(entry.get("expired_at")),
                today=current.isoformat(),
            )
            created = date.fromisoformat(str(entry["created_at"]))
            expiry = date.fromisoformat(str(entry["expired_at"]))
            scope = entry.get("purls") or entry.get("paths")
            if (
                not re.fullmatch(r"CVE-\d{4}-\d{4,}", entry["id"])
                or not entry["statement"].strip()
                or not isinstance(scope, list)
                or not scope
                or not all(isinstance(value, str) and value for value in scope)
                or any(re.search(r"[*?\[]", path) for path in entry.get("paths", []))
                or not created <= current < expiry
                or not 0 < (expiry - created).days <= 90
            ):
                raise ValueError("invalid exception")
    except (
        OSError,
        ValueError,
        KeyError,
        TypeError,
        AttributeError,
        yaml.YAMLError,
    ) as error:
        raise ToolUnavailableError(
            trivy_refusal(
                "trivy_ignore_invalid",
                str(path),
                value,
                "Require a CVE, scope, statement and unexpired expiry within 90 days",
                "Renew or remove entry; expiry must be within 90 days of created_at",
                "",
            ).output
        ) from error


def image_report(
    output: str,
    stderr: str,
    exit_code: int,
    *,
    image_name: str = "",
    started: bool = True,
) -> Outcome:
    if not started:
        return Outcome(exit_code, output, stderr, started=False)
    try:
        report = json.loads(output)
        if (
            report["SchemaVersion"] != 2
            or report["ArtifactType"] != "container_image"
            or not report["Metadata"]["ImageID"]
        ):
            raise ValueError("expected an image report")
        findings = []
        image_failed = False
        for entry in report.get("Results", []):
            hits = [(hit, False) for hit in entry.get("Vulnerabilities", [])]
            hits += [
                (
                    item["Finding"],
                    item["Status"] == "ignored"
                    and item["Source"] == "/mb/config/trivyignore.yaml",
                )
                for item in entry.get("ExperimentalModifiedFindings", [])
                if item["Type"] == "vulnerability"
            ]
            for hit, ignored in hits:
                if hit["Severity"] not in {"HIGH", "CRITICAL"}:
                    continue
                denied = bool(hit.get("FixedVersion")) or (
                    hit["Severity"] == "CRITICAL" and not ignored
                )
                image_failed |= denied
                name = image_name or report["Metadata"]["ImageID"]
                fixed = hit.get("FixedVersion") or "no fix"
                suggestion = (
                    "Rebuild with a newer base or bump the package"
                    if hit.get("FixedVersion")
                    else "Add a reviewed ignore entry for an unfixed CRITICAL"
                    if hit["Severity"] == "CRITICAL"
                    else "Track an upstream fix and rebuild when available"
                )
                findings.append(
                    json.dumps(
                        dict(
                            code="trivy_vulnerability",
                            file=entry["Target"],
                            line=0,
                            rule=hit["VulnerabilityID"],
                            severity=hit["Severity"],
                            image=name,
                            package=hit["PkgName"],
                            installed_version=hit["InstalledVersion"],
                            fixed_version=fixed,
                            level="error" if denied else "warning",
                            ignored=ignored,
                            what=f"{hit['VulnerabilityID']}: {hit['PkgName']} "
                            f"{hit['InstalledVersion']} -> {fixed} "
                            f"({hit['Severity']}) in {name}",
                            suggestion=suggestion,
                        )
                    )
                )
    except (ValueError, TypeError, KeyError, AttributeError, RecursionError):
        if any(
            text in stderr.lower()
            for text in ("permission denied", "operation not permitted")
        ):
            return trivy_refusal(
                "trivy_image_permission",
                "image",
                image_name or None,
                "The scanner user must be able to access its archive and cache",
                "Grant the current user read access to the archive and traverse "
                "access to its directory; grant read/write on the Trivy cache",
                stderr,
            )
        return trivy_refusal(
            "trivy_report_invalid",
            "report",
            None,
            "Trivy needs a schema 2 image report with an image ID",
            "Restore the vulnerability database and rerun the image scan after "
            "other checkouts finish refreshing the shared cache",
            stderr,
        )
    return Outcome(exit_code or int(image_failed), "\n".join(findings), stderr)


def image_tags(root: Path) -> list[str]:
    workspace = locate(root)
    project = workspace.project
    commit = git_commit(SubprocessExecutor(), project.root)
    tags = list(project_images(project.stack.name, commit).environment().values())
    if workspace.core_root is not None:
        core = core_images(workspace)
        tags = [core.api, core.jobs, *tags]
    return tags


def image_unavailable(
    value: object, rule: str, suggestion: str, required: bool, field: str = "image"
) -> Outcome:
    missing = trivy_refusal(
        "trivy_image_unavailable", field, value, rule, suggestion, ""
    )
    row = json.loads(missing.output)
    row["severity"] = "error" if required else "warning"
    return Outcome(int(required), json.dumps(row))


def scan_images(
    root: Path, images: list[str], *, require_images: bool = False
) -> Outcome:
    from metrics_book.checks.runner import subprocess_runner

    identifiers = []
    outputs = []
    failed = 0
    for image in images:
        inspected = subprocess_runner(
            ["docker", "image", "inspect", "--format", "{{.Id}}", image], root
        )
        if inspected.exit_code:
            missing = image_unavailable(
                image,
                "Images must exist locally; target images are never pulled",
                "Run mb build in this checkout, then rerun mb check --all",
                require_images,
            )
            outputs.append(missing.output)
            failed |= missing.exit_code
            continue
        identifiers.append((image, inspected.output.strip()))
    if not identifiers:
        return Outcome(failed, "\n".join(outputs))
    fetched = subprocess_runner(["trivy", "image", "--download-db-only"], root)
    if fetched.exit_code:
        return image_report(
            fetched.output if not fetched.started else "",
            fetched.output + fetched.stderr,
            fetched.exit_code,
            started=fetched.started,
        )
    state = root / ".metrics_book/state"
    with open_private_dir(state / "_", create=True, refuse_projects=False, root=root):
        pass
    with TemporaryDirectory(dir=state) as temporary:
        archive = Path(temporary) / "image.tar"
        for image, identifier in identifiers:
            saved = subprocess_runner(
                ["docker", "image", "save", "--output", str(archive), identifier], root
            )
            if saved.exit_code:
                refusal = trivy_refusal(
                    "trivy_image_archive_failed",
                    "image",
                    {"image": image, "exit_code": saved.exit_code},
                    "Docker must save the local image before Trivy can scan it",
                    "Check the local image and free space in the project state "
                    "directory, then rerun the image scan",
                    "",
                )
                return Outcome(1, "\n".join([*outputs, refusal.output]))
            archive.chmod(0o600)
            result = subprocess_runner(
                ["trivy", "image", "--input", str(archive)], root
            )
            result = image_report(
                result.output,
                result.stderr,
                result.exit_code,
                image_name=image,
                started=result.started,
            )
            failed |= result.exit_code
            outputs.extend(
                [f"Trivy scanned {image} ({identifier})", result.output, result.stderr]
            )
            archive.unlink()
    return Outcome(int(bool(failed)), "\n".join(outputs))


def main() -> int:
    for sig in (signal.SIGTERM, signal.SIGHUP):
        signal.signal(sig, signal.default_int_handler)
    root = Path.cwd().resolve()
    parser = argparse.ArgumentParser()
    parser.add_argument("--require-images", action="store_true")
    parser.add_argument("images", nargs="*")
    arguments = parser.parse_args()
    try:
        result = scan_images(
            root,
            arguments.images or image_tags(root),
            require_images=arguments.require_images,
        )
    except PermissionError as error:
        result = image_report("", str(error), 1)
    except DevError as error:
        result = image_unavailable(
            error.value,
            str(error),
            error.suggestion
            or "Resolve the discovery error, run mb build and rerun the image scan",
            arguments.require_images,
            field=error.field,
        )
    except (RefusalError, OSError) as error:
        result = Outcome(1, str(error))
    print(result.output)
    return result.exit_code


if __name__ == "__main__":
    sys.exit(main())
