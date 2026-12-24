"""mb kit preview: the kit render (design kit, K6 layer 2) on the local dev stack.
mb shell preview shoots the navigation through it, with NAVIGATION as the target.

It starts nothing. It runs the dev stack's build chain the way
`mb dev run chain --wait` does, then requests the kit_preview job through the
same route with the target and sizes, waits for it, and copies what the job
wrote out of the jobs container into the project's
.metrics_book/state/kit-preview/. Every render finding the project owns is a
refusal; the core's are listed for information (metrics_book.kit.render,
owner). The render checks are not part of mb check.

The job writes a volume of the dev stack, never the project, and nothing in it
is trusted: only measurements.json and the PNGs it lists under the names the
job gives are copied. Each arrives as a tar stream read no further than its
limit, and mb writes the file itself, only for one regular member of that
name. A link at the file's own name, or anywhere under the project's folder,
is refused, and measurements.json is read as data.
"""

import io
import json
import os
import re
import tarfile
import tempfile
from collections.abc import Callable, Sequence
from contextlib import suppress
from pathlib import Path
from typing import Final

from metrics_book.dev import DevError, stack
from metrics_book.dev.process import CaptureTooLargeError, Executor
from metrics_book.dev.workspace import Workspace
from metrics_book.kit.render import (
    NAVIGATION,
    NOTES,
    PROJECT,
    SIZE_NAMES,
    SPECIMEN,
    UNMEASURED,
    folder_name,
)
from metrics_book.output import codes
from metrics_book.output.refusal import Refusal, RefusalError, refuse
from metrics_book.page_catalog import page_catalog_json
from metrics_book.report_catalog import report_catalog

STATE = Path(".metrics_book/state/kit-preview")
MEASUREMENTS = "measurements.json"
MEASUREMENTS_MAX_BYTES = 16 * 1024 * 1024
# Where the dev overlay mounts the job's volume in the jobs container.
JOB_FOLDER = "/data/kit-preview"
# The job's own limit on one PNG (jobs/report_previews.py).
PNG_MAX_BYTES = 5 * 1024 * 1024
# The most one run shoots: three pages, at each size, light and dark.
PNGS_MOST = 3 * len(SIZE_NAMES) * 2
STEP_CODE = re.compile(r"[a-z][a-z0-9_]{0,63}")
PNG_FILE = re.compile(
    r"(?:kit-|sign-in-|many-|none-)?\d{3,4}x\d{3,4}-(light|dark)\.png"
)


def no_stack(command: str) -> RefusalError:
    return refuse(
        codes.KIT_PREVIEW_NO_STACK,
        f"{command} starts nothing; the local dev stack must be running.",
        field="stack",
        value="stopped",
        suggestion="mb dev up --json",
    )


# What a shot of a page leaves out, for a reader who would take it for the whole
# page (docs/specs/2026-12-18-page-layouts.md, L11).
NOT_DRAWN: Final = {
    "parts": ["filters", "tabs", "views", "freshness", "actions", "questions"],
    "columns": True,
    "top_band_measured": False,
    "rule": "The preview draws the title and the sections. It draws no layout rows "
    "and no columns, so it does not measure the layout's top_band.",
    "suggestion": "Look at the rows and columns in the web app: mb dev up --json",
}


def asked_as(kind: str, target: str) -> str:
    """The command that asks for this target."""
    if kind == "nav":
        return "mb shell preview"
    return "mb kit preview " + ("--specimen" if kind == "specimen" else target)


def target_kind(root: Path, target: str) -> str:
    """report or page, from the project on disk; anything else is refused."""
    reports = [str(entry["path"]) for entry in report_catalog(root)]
    if target in reports:
        return "report"
    pages = (
        [page["path"] for page in json.loads(page_catalog_json(root))["pages"]]
        if (root / "pages").is_dir()
        else []
    )
    if target in pages:
        return "page"
    known = sorted([*pages, *reports])
    raise refuse(
        codes.KIT_PREVIEW_TARGET,
        "The target must be a page path or a report path of this project.",
        field="target",
        value=target,
        suggestion=f"mb kit preview {known[0]}"
        if known
        else "Add a page under pages/ or a report under semantic/apps/ first.",
    )


def preview(
    workspace: Workspace,
    executor: Executor,
    target: str,
    sizes: Sequence[str],
    *,
    timeout: int,
    request: str | None = None,
    asked_with: str | None = None,
) -> dict[str, object]:
    """Shoot and measure the target; the job's document, or a RefusalError.

    With request, it waits for that earlier kit_preview request instead of
    running the chain and asking again. asked_with is the command a refusal
    names, where the caller is neither mb kit preview nor mb shell preview.
    """
    root = workspace.project.root
    kind = {SPECIMEN: "specimen", NAVIGATION: "nav"}.get(target) or target_kind(
        root, target
    )
    command = asked_with or ("mb shell preview" if kind == "nav" else "mb kit preview")
    asked = list(dict.fromkeys(sizes)) or list(SIZE_NAMES)
    folder = STATE / folder_name(kind, target)
    unlinked(root, folder / MEASUREMENTS)
    # Before the chain: a folder mb cannot write refuses in seconds.
    _writable(root, folder)
    chain: dict[str, object] | None = None
    if request is None:
        try:
            chain = stack.run_job(
                workspace, executor, "chain", wait=True, dry_run=False, timeout=timeout
            )
        except RefusalError as error:
            if _stopped(error):
                raise no_stack(command) from None
            raise
        except DevError as error:
            raise no_stack(command) from error
    _cleared(root, folder)
    try:
        job = stack.run_job(
            workspace,
            executor,
            "kit_preview",
            wait=True,
            dry_run=False,
            timeout=timeout,
            arguments=None if request else {"target": target, "sizes": asked},
            request_id=request,
        )
    except RefusalError as error:
        if _stopped(error):
            raise no_stack(command) from None
        first = error.refusals[0].code if error.refusals else None
        if first == codes.DEV_RUN_FAILED:
            code = error.details.get("failed_code")
            raise RefusalError(
                [
                    Refusal(
                        codes.KIT_PREVIEW_FAILED,
                        "kit_preview",
                        code
                        if isinstance(code, str) and STEP_CODE.fullmatch(code)
                        else "kit_preview",
                        "The kit_preview job ended failed before it measured; "
                        "value is its step's code.",
                        "Read the step with `mb dev logs jobs --json`.",
                    )
                ],
                details={"chain": chain, "job": error.details},
            ) from None
        if first == codes.DEV_RUN_PENDING:
            waiting = str(error.details.get("request_id") or request or "")
            raise RefusalError(
                [
                    Refusal(
                        codes.KIT_PREVIEW_PENDING,
                        "request",
                        waiting,
                        f"The kit_preview run was still going after {timeout} s; "
                        "it continues.",
                        f"{asked_with or asked_as(kind, target)} "
                        f"--request {waiting} --json",
                    )
                ],
                details={"chain": chain, "job": error.details},
            ) from None
        raise
    try:
        copy = stack.jobs_copier(workspace, executor)
        with tempfile.TemporaryDirectory(dir=root / folder, prefix=".copy-") as staged:
            _copied(
                copy,
                root,
                folder / MEASUREMENTS,
                Path(staged),
                MEASUREMENTS_MAX_BYTES,
            )
            document = _read(root, folder / MEASUREMENTS)
            if document.get("run_id") != job.get("run_id"):
                raise RefusalError(
                    [
                        Refusal(
                            codes.KIT_PREVIEW_FAILED,
                            "measurements.json",
                            str(job.get("run_id")),
                            "The measurements the job wrote are not this run's.",
                            "A later run of this target replaces them. "
                            "Run the preview again.",
                        )
                    ],
                    details={"chain": chain, "job": job},
                )
            listed = document.get("pngs")
            pngs = [
                {**png, "path": (folder / str(png["file"])).as_posix()}
                for png in (listed if isinstance(listed, list) else [])
                if isinstance(png, dict) and PNG_FILE.fullmatch(str(png.get("file")))
            ]
            names = list(dict.fromkeys(str(png["file"]) for png in pngs))
            if len(names) > PNGS_MOST:
                raise refuse(
                    codes.KIT_PREVIEW_FAILED,
                    f"One run shoots at most {PNGS_MOST} PNGs.",
                    field="measurements.json",
                    value=len(names),
                    suggestion="Read the step's code with `mb dev logs jobs --json`.",
                )
            for name in names:
                _copied(copy, root, folder / name, Path(staged), PNG_MAX_BYTES)
    except DevError as error:
        raise no_stack(command) from error
    except OSError:
        raise _unwritable(folder) from None
    return {
        "target": target,
        "kind": kind,
        **({"not_drawn": NOT_DRAWN} if kind == "page" else {}),
        "role": document.get("role"),
        "modes": document.get("modes"),
        "sizes": document.get("sizes"),
        "folder": folder.as_posix(),
        "chain": chain,
        "request_id": job.get("request_id"),
        "run_id": job.get("run_id"),
        "duration_ms": job.get("duration_ms"),
        "zoom_tokens": document.get("zoom_tokens"),
        "pngs": pngs,
        "measured": document.get("measured"),
        "measurement_count": document.get("measurement_count"),
        "project_count": document.get("project_count"),
        "core_count": document.get("core_count"),
        "measurements": document.get("measurements", []),
    }


def refuses(each: dict[str, object]) -> bool:
    """The project's findings refuse, and so does a frame nothing was measured
    in, whoever owns it: an unmeasured frame never passes. A note never does."""
    if each.get("code") in NOTES:
        return False
    return each.get("owner", PROJECT) == PROJECT or (
        each.get("code") == codes.KIT_RENDER_ERROR and each.get("value") == UNMEASURED
    )


def refusals(document: dict[str, object]) -> list[Refusal]:
    """Each refusing measurement as a refusal; its field is the size, mode and
    selector. The core's are left to the document."""
    found = document.get("measurements")
    return [
        Refusal(
            str(each["code"]),
            f"{each['size']} {each['mode']} {each['field']}",
            each.get("value"),
            str(each["rule"]),
            each.get("suggestion"),
        )
        for each in (found if isinstance(found, list) else [])
        if isinstance(each, dict) and refuses(each)
    ]


def core_findings(document: dict[str, object]) -> list[dict[str, object]]:
    """The core's measurements: information, the core's to fix."""
    found = document.get("measurements")
    return [
        each
        for each in (found if isinstance(found, list) else [])
        if isinstance(each, dict)
        and not refuses(each)
        and each.get("code") not in NOTES
    ]


def note_findings(document: dict[str, object]) -> list[dict[str, object]]:
    """The notes: facts to weigh, which neither refuse nor wait for the core."""
    found = document.get("measurements")
    return [
        each
        for each in (found if isinstance(found, list) else [])
        if isinstance(each, dict) and each.get("code") in NOTES
    ]


def unlinked(root: Path, path: Path) -> None:
    """Refuse a link at any step from .metrics_book down to path."""
    current = root
    for part in path.parts:
        current = current / part
        if current.is_symlink():
            shown = current.relative_to(root).as_posix()
            raise refuse(
                codes.KIT_PREVIEW_SYMLINK,
                "Nothing under .metrics_book/state/kit-preview may be a link; "
                "a preview reads only what the job wrote there.",
                field=shown,
                value="symlink",
                suggestion=f"rm {shown}",
            )


def _unwritable(folder: Path) -> RefusalError:
    shown = STATE.as_posix()
    return refuse(
        codes.KIT_PREVIEW_FAILED,
        f"mb must be able to write {folder.as_posix()}. A dev stack of an earlier "
        f"version could leave {shown} owned by root; remove it, with sudo if "
        "that is refused.",
        field=shown,
        value="unwritable",
        suggestion=f"rm -r {shown}",
    )


def _writable(root: Path, folder: Path) -> None:
    """Refuses, before the chain runs, a folder that is there and mb cannot
    write."""
    for part in (STATE, folder):
        if (root / part).is_dir() and not os.access(root / part, os.W_OK | os.X_OK):
            raise _unwritable(folder)


def _cleared(root: Path, folder: Path) -> None:
    """Makes the target's folder, kept to its owner where mb owns it, and removes
    earlier shots and measurements, as the job does in its own folder."""
    try:
        for part in (STATE, folder):
            (root / part).mkdir(mode=0o700, parents=True, exist_ok=True)
            unlinked(root, part)
            with suppress(OSError):
                (root / part).chmod(0o700)
        for name in sorted(os.listdir(root / folder)):
            if PNG_FILE.fullmatch(name) or name == MEASUREMENTS:
                unlinked(root, folder / name)
                (root / folder / name).unlink()
    except OSError:
        raise _unwritable(folder) from None


def _copied(
    copy: Callable[[str, int], bytes],
    root: Path,
    path: Path,
    staged: Path,
    most: int,
) -> None:
    """One file of the job's folder into the project's. The tar stream that
    arrives is untrusted: mb writes its content only when it holds one regular
    member of the file's name and at most most bytes, and it never unpacks it,
    so no link or folder is ever made here."""
    source = f"{JOB_FOLDER}/{path.parent.name}/{path.name}"
    content = None
    too_large = f"It is larger than the {most} bytes allowed."
    why = "What Docker sent is not that one file."
    try:
        with tarfile.open(fileobj=io.BytesIO(copy(source, most)), mode="r:") as sent:
            members = sent.getmembers()
            if len(members) == 1 and members[0].name == path.name:
                (member,) = members
                if member.issym() or member.islnk():
                    raise refuse(
                        codes.KIT_PREVIEW_SYMLINK,
                        "A preview copies only what the job wrote, never a link.",
                        field=source,
                        value="symlink",
                        suggestion="Run the preview again; "
                        "the job replaces what it wrote.",
                    )
                regular = member.type in (tarfile.REGTYPE, tarfile.AREGTYPE)
                if regular and member.size <= most:
                    held = sent.extractfile(member)
                    content = None if held is None else held.read()
                elif regular:
                    why = too_large
    except CaptureTooLargeError:
        why = too_large
    except DevError as error:
        # It timed out, or Docker refused: an engine that is off, no such file.
        why = f"Docker did not copy it: {str(error).rstrip('.')}."
    except (
        OSError,
        ValueError,
        # A size no file has, or headers chained without end.
        OverflowError,
        RecursionError,
        tarfile.TarError,
    ):
        content = None
    if content is None:
        raise refuse(
            codes.KIT_PREVIEW_FAILED,
            (
                "The kit_preview job's measurements were not copied. "
                if path.name == MEASUREMENTS
                else "A listed PNG was not copied. "
            )
            + why,
            field=path.name,
            value=source,
            suggestion="Read the step's code with `mb dev logs jobs --json`.",
        )
    arrived = staged / path.name
    descriptor = os.open(arrived, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, "wb") as file:
        os.fchmod(descriptor, 0o600)
        file.write(content)
    unlinked(root, path)
    arrived.replace(root / path)


def _stopped(error: RefusalError) -> bool:
    first = error.refusals[0] if error.refusals else None
    return first is not None and (
        first.code == codes.DEV_STACK_STOPPED
        or (
            first.code == codes.DEV_REFUSED
            and first.field == "stack"
            and first.value == "unavailable"
        )
    )


def _read(root: Path, path: Path) -> dict[str, object]:
    unlinked(root, path)
    try:
        descriptor = os.open(root / path, os.O_RDONLY | os.O_NOFOLLOW)
        with os.fdopen(descriptor, "rb") as file:
            document = json.loads(file.read(MEASUREMENTS_MAX_BYTES + 1))
    except (OSError, ValueError, RecursionError):
        document = None
    if not isinstance(document, dict):
        raise refuse(
            codes.KIT_PREVIEW_FAILED,
            "The kit_preview job wrote no measurements.",
            field="measurements.json",
            value=path.as_posix(),
            suggestion="Read the step's code with `mb dev logs jobs --json`.",
        )
    return document
