"""The kit render (design kit, K6 layer 2), in the dev stack only.

`mb kit preview <page or report>` requests this job. It shoots the page or
report with the renderer of the stored previews (jobs/report_previews), as the
same service account and the first audience role the stored preview uses, so a
local shot matches a deployed one at 1280 by 800. The differences:

- the sizes are a fixed list (metrics_book.kit.render.SIZES), and the PNG check
  refuses any other;
- after the shot the render child runs the core's measuring script, read from
  this image (metrics_book_runner/kit_measure.js), never from the project or
  the request, and at 1280 a second pass with the type tokens doubled;
- the PNGs and measurements.json go to <target>/ in a volume only the dev
  overlay mounts, which `mb` copies into the project's
  .metrics_book/state/kit-preview/, and never to Postgres. Outside the dev
  stack the job refuses.

The render child is untrusted, as in report_previews: the worker checks each
PNG's size, reads its facts as data and decides the findings itself
(metrics_book.kit.render), and console messages are redacted as engine errors
are before they are written.
"""

import json
import os
import re
import sys
import time
from collections.abc import Mapping
from contextlib import closing, suppress
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from urllib.parse import unquote, urlsplit

from playwright.sync_api import CDPSession, Page, sync_playwright
from playwright.sync_api import Error as BrowserError

from metrics_book.brand.look import modes_of
from metrics_book.kit.nav_render import (
    MANY,
    NONE,
    OWN,
    WIDE,
    Shot,
    asked_of,
    cleaned,
    nav_findings,
    never_returned,
    plain,
)
from metrics_book.kit.render import (
    JOB_SECONDS,
    NAVIGATION,
    NOTES,
    PROJECT,
    SHA_WAIT_SECONDS,
    SIZE_NAMES,
    SPECIMEN,
    folder_name,
    parse_size,
    shot_findings,
    size_name,
    top_band,
)
from metrics_book.page_catalog import page_catalog_json
from metrics_book.palettes.resolve import PaletteError, resolve_project
from metrics_book.project import parse_yaml
from metrics_book.project.pages import load_shell
from metrics_book.project.parts import own_template
from metrics_book.remote.key_material import parse_private_jwk
from metrics_book.report_catalog import report_catalog
from metrics_book_runner.context import JobContext
from metrics_book_runner.jobs.report_previews import (
    ACCOUNT,
    NOTHING_TO_DRAW,
    PNG_MAX_BYTES,
    BlockedRequestError,
    checked_output,
    child_diagnostic,
    child_results,
    confirm_api_sha,
    failure_code,
    frame_result,
    guide_reads,
    page_sample,
    page_targets,
    read_datasets,
    render_page,
    safe_url,
    token_for,
)

# The measuring script ships in this package, so it is the image's own copy.
SCRIPT = Path(__file__).resolve().parent.parent / "kit_measure.js"
TOTAL_TIMEOUT_SECONDS = JOB_SECONDS
FACTS_MAX_BYTES = 4 * 1024 * 1024
FRAME_MAX_BYTES = 4 + PNG_MAX_BYTES + FACTS_MAX_BYTES
MEASUREMENTS_FILE = "measurements.json"
TARGET = re.compile(r"[A-Za-z0-9_][A-Za-z0-9_./\[\]-]{0,199}")
PNG_NAME = re.compile(
    r"(?:kit-|sign-in-|many-|none-)?\d{3,4}x\d{3,4}-(light|dark)\.png"
)
FINDINGS_MAX = 500
SETTLE_MS = 250
# Targets whose main frame the core draws; a report's host page carries the
# report, so a report's every line is the project's.
CORE_KINDS = frozenset({"page", "kit", "sign_in"})

REFUSALS = frozenset(
    {
        "kit_preview_not_dev",
        "kit_preview_output_unsafe",
        "kit_preview_arguments_invalid",
        "kit_preview_size_refused",
        "kit_preview_target_unknown",
        "kit_preview_script_missing",
        "kit_preview_palette_invalid",
        "kit_preview_script_seconds_invalid",
    }
)


def output_directory(environ: Mapping[str, str]) -> Path:
    """The kit-preview folder, a volume only the dev overlay mounts.

    The dev overlay sets KIT_PREVIEW_URI, the env secrets provider and a
    localhost PUBLIC_BASE_URL together; a deployment sets none of the three.
    """
    uri = environ.get("KIT_PREVIEW_URI", "")
    public = urlsplit(environ.get("PUBLIC_BASE_URL", ""))
    if (
        not uri
        or environ.get("MB_SECRETS_PROVIDER") != "env"
        or public.scheme != "http"
        or public.hostname != "localhost"
    ):
        raise ValueError("kit_preview_not_dev")
    location = urlsplit(uri)
    path = Path(unquote(location.path))
    if (
        location.scheme != "file"
        or location.netloc
        or location.query
        or location.fragment
        or not path.is_absolute()
        or ".." in path.parts
        or path.is_symlink()
        or not path.is_dir()
    ):
        raise ValueError("kit_preview_output_unsafe")
    return path


def script_seconds(environ: Mapping[str, str]) -> int:
    """How long the navigation's script may hold the page before the preview ends
    its browser: an operator setting of the dev stack, 2 to 60, 5 unset."""
    value = environ.get("KIT_PREVIEW_SCRIPT_SECONDS") or "5"
    if not value.isdecimal() or not 2 <= int(value) <= 60:
        raise ValueError("kit_preview_script_seconds_invalid")
    return int(value)


def arguments(requested: Mapping[str, object]) -> tuple[str, list[tuple[int, int]]]:
    """The target and the sizes asked for; any size outside the list is refused.

    The database holds a requested job's arguments (ops_job_args_valid, migration
    0115). This check stays because `mbr run kit_preview --args` runs the job
    with no job_request row for the database to check.
    """
    if not set(requested) <= {"target", "sizes"} or not isinstance(
        requested.get("target"), str
    ):
        raise ValueError("kit_preview_arguments_invalid")
    target = str(requested["target"])
    if not TARGET.fullmatch(target) or any(
        part in {"", ".", ".."} for part in target.split("/")
    ):
        raise ValueError("kit_preview_target_unknown")
    asked = requested.get("sizes", list(SIZE_NAMES))
    if not isinstance(asked, list) or not asked or len(asked) > len(SIZE_NAMES):
        raise ValueError("kit_preview_arguments_invalid")
    sizes: list[tuple[int, int]] = []
    for name in asked:
        size = parse_size(name) if isinstance(name, str) else None
        if size is None:
            raise ValueError("kit_preview_size_refused")
        if size not in sizes:
            sizes.append(size)
    return target, sizes


def catalog_entry(root: Path, target: str) -> dict[str, Any]:
    """The page or report the target names, as the stored previews read it, or
    the specimen or the navigation, shot as the service account's first role."""
    if target in {SPECIMEN, NAVIGATION}:
        return {
            "kind": "specimen" if target == SPECIMEN else "nav",
            "audience": account_roles(root)[:1],
        }
    for entry in report_catalog(root):
        if entry["path"] == target:
            return {**entry, "kind": "report"}
    if (root / "pages").is_dir():
        for entry in page_targets(
            json.loads(page_catalog_json(root)), account_roles(root), guide_reads(root)
        ):
            if entry["path"] == target:
                return entry
    raise ValueError("kit_preview_target_unknown")


def account_roles(root: Path) -> list[str]:
    """The roles of the stored previews' service account."""
    accounts = parse_yaml(
        "access/service_accounts.yml",
        (root / "access/service_accounts.yml").read_text(),
    )
    return list(
        next(
            (account["roles"] for account in accounts if account["name"] == ACCOUNT),
            [],
        )
    )


# Engine-error redaction (apps/api/src/semantic/engine-errors.ts,
# redactEngineText), the parts that apply to a console line: secrets,
# connection strings and URLs, key=value credentials, quoted users and roles,
# absolute paths, addresses, host:port and ports.
SECRET_TOKEN = re.compile(r"\bmb_[a-z]{2}_[A-Za-z0-9_-]+")
REDACTIONS = (
    (re.compile(r"\b[a-z][a-z0-9+.-]*://[^\s'\"`]+", re.I), "[connection]"),
    (
        re.compile(
            r"\b(user|username|password|host|hostaddr|port|dbname|database|role"
            r"|sslcert|sslkey|sslrootcert)=(\"[^\"]*\"|'[^']*'|[^\s`'\",;)]+)",
            re.I,
        ),
        r"\1=[redacted]",
    ),
    (
        re.compile(
            r"\b(user|role|database|server at|host|schema owner)\s+\"[^\"]*\"", re.I
        ),
        r'\1 "[redacted]"',
    ),
    (
        re.compile(
            r"(?<![\w.:/])(?:~|[A-Za-z]:)?(?:/|\\)(?:[\w.@+-]+(?:/|\\))+[\w.@+-]*"
        ),
        "[path]",
    ),
    (
        re.compile(r"(?<![\w.])(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?(?![\w.])"),
        "[address]",
    ),
    (
        re.compile(r"(?<![\w:])(?:[0-9A-Fa-f]{0,4}:){2,7}[0-9A-Fa-f]{0,4}(?![\w:])"),
        "[address]",
    ),
    (re.compile(r"\b([A-Za-z][\w.-]*):(\d{2,5})\b"), "[address]"),
    (re.compile(r"\bport\s+\d{1,5}\b", re.I), "port [redacted]"),
    (SECRET_TOKEN, "[secret]"),
)
MESSAGE_MAX_LENGTH = 512


def redacted(text: str, secrets: tuple[str, ...] = ()) -> str:
    """A console line with infrastructure and credentials taken out."""
    out = without_secrets(text, secrets)
    for pattern, mark in REDACTIONS:
        out = pattern.sub(mark, out)
    out = "".join(c if c.isprintable() else " " for c in out)
    return (
        out
        if len(out) <= MESSAGE_MAX_LENGTH
        else out[:MESSAGE_MAX_LENGTH] + " [truncated]"
    )


def without_secrets(text: str, secrets: tuple[str, ...]) -> str:
    """Text with the job's secrets taken out, and its paths and names left."""
    for secret in sorted(secrets, key=len, reverse=True):
        if len(secret) >= 6:
            text = text.replace(secret, "[secret]")
    return text


def clean_name(text: str, secrets: tuple[str, ...]) -> str:
    """A name the navigation's page gave, whose line breaks are spaces by now. An
    address is a name there, so nothing but secrets is taken out."""
    said = tuple(plain(secret, len(secret)) for secret in secrets)
    return SECRET_TOKEN.sub("[secret]", without_secrets(text, (*secrets, *said)))


class ShotError(ValueError):
    """A shot the child could not take: its failure code and console lines."""

    def __init__(
        self,
        error: Exception,
        console: list[str],
        main_console: list[str] | None = None,
    ) -> None:
        super().__init__(str(error))
        self.error = error
        self.console = console
        self.main_console = list(main_console or [])


def parsed_frame(token: str, api: str, assets: Path) -> Any:
    def parse(data: bytes) -> bytes | Exception:
        if data[:1] != b"{":
            return data
        try:
            message = json.loads(data)
        except (ValueError, RecursionError):
            return ValueError("preview_render_failed")
        if not isinstance(message, dict):
            return ValueError("preview_render_failed")
        console, main_console = (
            [
                line.replace(token, "[redacted]")
                for line in _list(message.get(key))
                if isinstance(line, str)
            ][:20]
            for key in ("console", "main_console")
        )
        try:
            diagnostic = frame_result(
                json.dumps(message.get("diagnostic")).encode(), token, api, assets
            )
        except ValueError as error:
            diagnostic = error
        if isinstance(diagnostic, bytes):
            diagnostic = ValueError("preview_render_failed")
        return ShotError(diagnostic, console, main_console)

    return parse


def shot_parts(data: bytes, size: tuple[int, int]) -> tuple[bytes, dict[str, Any]]:
    """The PNG, checked at the size asked for, and the facts as plain data."""
    length = int.from_bytes(data[:4], "big")
    if length > PNG_MAX_BYTES or 4 + length > len(data):
        raise ValueError("preview_output_too_large")
    png, rest = data[4 : 4 + length], data[4 + length :]
    checked_output(png, "png", size)
    if len(rest) > FACTS_MAX_BYTES:
        raise ValueError("preview_output_too_large")
    try:
        facts = json.loads(rest)
    except (ValueError, RecursionError):
        raise ValueError("preview_render_failed") from None
    if not isinstance(facts, dict):
        raise ValueError("preview_render_failed")
    return png, facts


def unfinished_findings(error: Exception, shot: Any, seconds: int) -> list[Any]:
    """The finding of a shot whose browser was ended because the script never
    returned, which has no picture; empty for any other failure."""
    cause = error.error if isinstance(error, ShotError) else error
    if failure_code(cause) != "preview_script_unfinished":
        return []
    return never_returned(shot, seconds)


def written(folder: int, name: str, data: bytes) -> None:
    # A new file only: opened_folder unlinked the earlier one, so a link
    # planted under the name since then is refused, never truncated.
    descriptor = os.open(
        name,
        os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
        0o600,
        dir_fd=folder,
    )
    with os.fdopen(descriptor, "wb") as file:
        file.write(data)


def private(folder: int) -> None:
    """Mode 0700 on a folder this uid owns; another owner's folder is left."""
    with suppress(OSError):
        if os.fstat(folder).st_uid == os.geteuid():
            os.fchmod(folder, 0o700)


def opened_folder(base: Path, name: str) -> int:
    """The target's folder under base, emptied of earlier shots, as a dir fd.

    Both folders are kept to their owner, mode 0700
    (docs/security/threat_model.md, the kit render).
    """
    if "/" in name or name in {"", ".", ".."}:
        raise ValueError("kit_preview_output_unsafe")
    parent = os.open(base, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        private(parent)
        # An earlier shot of the same target made it.
        with suppress(FileExistsError):
            os.mkdir(name, 0o700, dir_fd=parent)
        folder = os.open(
            name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent
        )
    except OSError:
        raise ValueError("kit_preview_output_unsafe") from None
    finally:
        os.close(parent)
    private(folder)
    for entry in os.listdir(folder):
        if PNG_NAME.fullmatch(entry) or entry == MEASUREMENTS_FILE:
            os.unlink(entry, dir_fd=folder)
    return folder


def run(context: JobContext) -> None:
    started = datetime.now(UTC)
    tick = time.monotonic()
    status = "failed"
    detail: dict[str, object] = {}
    try:
        base = output_directory(os.environ)
        target, sizes = arguments(context.args)
        seconds = script_seconds(os.environ)
        detail["target"] = target
        if not SCRIPT.is_file():
            raise ValueError("kit_preview_script_missing")
        entry = catalog_entry(context.project.root, target)
        audience = entry.get("audience")
        if not isinstance(audience, list) or not audience:
            raise ValueError("preview_audience_missing")
        role = str(audience[0])
        modes = modes_of(context.project.stack.brand)
        try:
            _, palette = resolve_project(context.project.root)
        except PaletteError:
            raise ValueError("kit_preview_palette_invalid") from None
        api = os.environ["REPORT_PREVIEW_API_URL"].rstrip("/")
        public = os.environ["PUBLIC_BASE_URL"].rstrip("/")
        location = urlsplit(os.environ["REPORT_PREVIEW_ASSETS_URI"])
        if location.scheme != "file" or location.netloc:
            raise ValueError("preview_assets_uri")
        assets = Path(unquote(location.path))
        if "REPORT_PREVIEW_PRIVATE_JWK" not in os.environ:
            raise ValueError("preview_key_missing")
        key = parse_private_jwk(json.loads(os.environ["REPORT_PREVIEW_PRIVATE_JWK"]))
        deadline = time.monotonic() + TOTAL_TIMEOUT_SECONDS
        confirm_api_sha(api, context.git_sha, wait_seconds=SHA_WAIT_SECONDS)
        token = token_for(api, public, key, role)
        kind = str(entry.get("kind", "report"))
        path, filters = (
            page_sample(api, token, entry, deadline=deadline)
            if kind == "page"
            else (target, {})
        )
        # The specimen (K7) shoots the kit sheet and the sign-in page; a page
        # or report is shot alone. Each shot: its page's kind, path and prefix.
        # The navigation is drawn with the project's entries, with many and with
        # none; how it fits has no mode, so the last two take the first.
        pages = (
            [("kit", "/kit-preview", "kit-"), ("sign_in", "/sign-in", "sign-in-")]
            if kind == "specimen"
            else [(OWN, "/", ""), (MANY, "/", "many-"), (NONE, "/", "none-")]
            if kind == "nav"
            else [(kind, path, "")]
        )
        shots = [
            (page, shown, prefix, width, height, mode)
            for page, shown, prefix in pages
            for width, height in sizes
            for mode in modes
            if kind != "nav" or page == OWN or mode == modes[0]
        ]
        template = navigation_script(context.project.root) if kind == "nav" else None
        # One size beside the screen and one in the drawer press every entry.
        pressed = {
            next((size for size in sizes if (size[0] >= WIDE) is wide), None)
            for wide in (True, False)
        }
        folder = opened_folder(base, folder_name(kind, target))
        pngs: list[dict[str, object]] = []
        measurements: list[dict[str, object]] = []
        measured: list[dict[str, object]] = []
        doubled: list[str] = []
        secrets = (*context.secret_values, token)
        try:
            results = child_results(
                api,
                token,
                "",
                "",
                assets,
                targets=[
                    {
                        "path": shown,
                        "filters": filters,
                        "kind": "nav" if kind == "nav" else page,
                        "datasets": read_datasets(entry),
                        "alert_rules": list(entry.get("alert_rules", [])),
                        "width": width,
                        "height": height,
                        "theme": mode,
                        "public": public if page != "kit" else "",
                        **(
                            {
                                "script_seconds": seconds,
                                "scene": page,
                                "keys": page == OWN
                                and mode == modes[0]
                                and (width, height) in pressed,
                            }
                            if kind == "nav"
                            else {}
                        ),
                    }
                    for page, shown, _, width, height, mode in shots
                ],
                timeout_seconds=TOTAL_TIMEOUT_SECONDS,
                module=__name__,
                parse=parsed_frame(token, api, assets),
                frame_max=FRAME_MAX_BYTES,
            )
            with closing(results):
                for (page, _, prefix, width, height, mode), result in zip(
                    shots, results, strict=False
                ):
                    name = size_name(width, height)
                    try:
                        if isinstance(result, Exception):
                            raise result
                        png, facts = shot_parts(result, (width, height))
                    except Exception as error:
                        if template is not None and (
                            found := unfinished_findings(
                                error,
                                Shot(
                                    page,
                                    width,
                                    height,
                                    mode,
                                    palette[mode],
                                    template,
                                ),
                                seconds,
                            )
                        ):
                            measurements += shown_on(found, kind, page)
                            continue
                        console = error.console if isinstance(error, ShotError) else []
                        main = (
                            error.main_console if isinstance(error, ShotError) else []
                        )
                        lines, core_lines = console_owners(
                            console, main, "page" if kind == "nav" else page
                        )
                        cause = error.error if isinstance(error, ShotError) else error
                        message = (
                            "preview_request_blocked "
                            + safe_url(cause.url, api, assets)
                            if isinstance(cause, BlockedRequestError)
                            else failure_code(cause)
                        )
                        found = shot_findings(
                            [],
                            palette[mode],
                            width,
                            height,
                            mode,
                            errors=[
                                message,
                                *(redacted(line, secrets) for line in lines),
                            ],
                            core_errors=[
                                redacted(line, secrets) for line in core_lines
                            ],
                        )
                        measurements += shown_on(found, kind, page)
                        continue
                    file = f"{prefix}{name}-{mode}.png"
                    written(folder, file, png)
                    pngs.append(
                        {
                            "file": file,
                            "size": name,
                            "width": width,
                            "height": height,
                            "mode": mode,
                            "bytes": len(png),
                            **_part(kind, page),
                        }
                    )
                    frames = _frames(facts.get("frames"))
                    zoomed = _frames(facts.get("zoomed"))
                    tokens = facts.get("doubled")
                    if isinstance(tokens, list) and not doubled:
                        doubled = sorted(
                            str(name)
                            for name in tokens
                            if isinstance(name, str)
                            and re.fullmatch(
                                r"--mb-(type|leading)-[a-z0-9-]{1,40}", name
                            )
                        )
                    lines, core_lines = console_owners(
                        _list(facts.get("console")),
                        _list(facts.get("main_console")),
                        "page" if kind == "nav" else page,
                    )
                    for frame in frames:
                        if frame.get("console_replaced") is True:
                            # The frame the host fills around a drawing is ours.
                            core = (
                                frame.get("frame") in {0, 1}
                                if kind == "nav"
                                else page in CORE_KINDS and frame.get("child") is False
                            )
                            (core_lines if core else lines).append(CONSOLE_REPLACED)
                    errors = [redacted(line, secrets) for line in lines]
                    core_errors = [redacted(line, secrets) for line in core_lines]
                    nav = facts.get("nav")
                    nav = cleaned(
                        nav if isinstance(nav, dict) else {},
                        lambda text: clean_name(text, secrets),
                    )
                    found = (
                        nav_findings(
                            Shot(page, width, height, mode, palette[mode], template),
                            nav,
                            frames,
                            thrown=[
                                redacted(line, secrets)
                                for line in _list(nav.get("thrown"))
                                if isinstance(line, str)
                            ],
                            errors=errors,
                            core_errors=core_errors,
                        )
                        if kind == "nav"
                        else shot_findings(
                            frames,
                            palette[mode],
                            width,
                            height,
                            mode,
                            zoomed=zoomed,
                            errors=errors,
                            core_errors=core_errors,
                        )
                    )
                    measurements += shown_on(found, kind, page)
                    band = None
                    if page == "page" and "layout_definition" in entry and frames:
                        band, noted = top_band(
                            entry["layout_definition"], frames[0], width, height, mode
                        )
                        # A mode changes no height, so the note is said once.
                        if mode == modes[0]:
                            measurements += shown_on(noted, kind, page)
                    measured.append(
                        {
                            "size": name,
                            "mode": mode,
                            **_part(kind, page),
                            "frames": len(frames),
                            "texts": sum(len(_list(f.get("texts"))) for f in frames),
                            "charts": sum(len(_list(f.get("charts"))) for f in frames),
                            "controls": sum(
                                len(_list(f.get("controls"))) for f in frames
                            ),
                            "findings": len(found),
                            **(asked_of(nav) if kind == "nav" else {}),
                            **({"top_band": band} if band else {}),
                        }
                    )
            # The project's findings first, so the cap never drops a refusal.
            measurements.sort(key=lambda each: each["owner"] != "project")
            project_count = sum(
                each["owner"] == "project" and each["code"] not in NOTES
                for each in measurements
            )
            noted_count = sum(each["code"] in NOTES for each in measurements)
            document = {
                "run_id": context.run_id,
                "target": target,
                "kind": kind,
                "role": role,
                "modes": list(modes),
                "sizes": [size_name(*size) for size in sizes],
                "zoom_tokens": doubled,
                "pngs": pngs,
                "measured": measured,
                "measurement_count": len(measurements),
                "project_count": project_count,
                "core_count": len(measurements) - project_count - noted_count,
                "measurements": measurements[:FINDINGS_MAX],
            }
            written(
                folder,
                MEASUREMENTS_FILE,
                json.dumps(document, indent=2, sort_keys=True).encode() + b"\n",
            )
        finally:
            os.close(folder)
        detail.update(
            pngs=len(pngs),
            measurements=len(measurements),
            project_findings=project_count,
            codes=sorted({str(each["code"]) for each in measurements}),
        )
        status = "passed"
    except Exception as error:
        code = str(error)
        detail["code"] = (
            code if code in REFUSALS | NOTHING_TO_DRAW else failure_code(error)
        )
        if detail["code"] != code:
            # What nobody foresaw is named by its kind, which holds no value.
            detail["error"] = type(error).__name__
        raise ValueError(detail["code"]) from None
    finally:
        context.record_step(
            "kit_preview",
            "preview",
            started_at=started,
            wall_ms=int((time.monotonic() - tick) * 1000),
            status=status,
            detail=detail,
        )


def shown_on(found: list[Any], kind: str, page: str) -> list[dict[str, object]]:
    """Each finding as JSON; on the specimen, with the page it was found on, and
    on the navigation with the entries it was given."""
    return [{**each.to_json(), **_part(kind, page)} for each in found]


def _part(kind: str, page: str) -> dict[str, object]:
    name = {"specimen": "page", "nav": "scene"}.get(kind)
    return {} if name is None else {name: page}


def navigation_script(root: Path) -> str | None:
    """The project's own drawing of the navigation, as shell.yml names it."""
    nav = load_shell(root).get("parts", {}).get("nav")
    template = nav.get("template") if isinstance(nav, dict) else None
    return template if own_template(template) else None


def console_owners(
    console: list[Any], main_console: list[Any], kind: str
) -> tuple[list[str], list[str]]:
    """The project's console lines and the core's. Only the main frame of a page,
    the kit specimen or the sign-in page is the core's, as the child proved it
    (report_previews.MainFrameConsole); a report's host page carries the
    report, so all of a report's lines are the project's, as is every line of a
    frame the project draws."""
    lines = [line for line in console if isinstance(line, str)]
    main = [line for line in main_console if isinstance(line, str)]
    return (lines, main) if kind in CORE_KINDS else ([*lines, *main], [])


def _frames(value: object) -> list[dict[str, Any]]:
    return (
        [frame for frame in value if isinstance(frame, dict)]
        if isinstance(value, list)
        else []
    )


def _list(value: object) -> list[Any]:
    return value if isinstance(value, list) else []


# The render child: one browser for every shot of the target.


# The measuring script's own world in a frame (CDP Page.createIsolatedWorld).
# It shares the frame's DOM and none of its JavaScript, so a report or custom
# block that patches querySelectorAll, getComputedStyle, getBoundingClientRect,
# Array.prototype.push or CSSStyleDeclaration.setProperty in its own world
# changes nothing the script reads or writes.
WORLD = "mb_kit_measure"
CONSOLE_REPLACED = (
    "the frame replaced console.error, so its errors could not be read: "
    "leave the console as the browser made it"
)


def expression(script: str) -> str:
    """The measuring script as an expression: its arrow function, no `;`."""
    return script.strip().removesuffix(";")


class Worlds:
    """Every frame of a page as the browser's frame trees list it, each with an
    isolated world of the measuring script's; one CDP session per process.

    A frame is found and placed by the browser alone, never by anything a frame
    says. A frame no world could be made in, or one Playwright counts that no
    tree lists, is unmeasured, and an unmeasured frame refuses the shot.
    """

    def __init__(self, page: Page) -> None:
        self.page = page
        self.sessions: list[CDPSession] = [page.context.new_cdp_session(page)]
        for frame in page.frames[1:]:
            # Only an out-of-process frame has a session of its own.
            with suppress(BrowserError):
                self.sessions.append(page.context.new_cdp_session(frame))
        self.defaults: dict[str, int] = {}
        for session in self.sessions:
            session.on("Runtime.executionContextCreated", self.created)
            session.send("Runtime.enable")
        self.parents: dict[str, str | None] = {}
        self.order: list[str] = []
        for session in self.sessions:
            nodes = [session.send("Page.getFrameTree")["frameTree"]]
            while nodes:
                node = nodes.pop(0)
                frame = node["frame"]
                if frame["id"] not in self.parents:
                    self.order.append(frame["id"])
                self.parents[frame["id"]] = (
                    frame.get("parentId") or self.parents.get(frame["id"]) or None
                )
                nodes[:0] = node.get("childFrames", [])
        main = self.sessions[0].send("Page.getFrameTree")["frameTree"]["frame"]["id"]
        self.order.remove(main)
        self.order.insert(0, main)
        self.worlds: dict[str, tuple[CDPSession, int]] = {}
        for frame_id in self.order:
            for session in self.sessions:
                try:
                    answer = session.send(
                        "Page.createIsolatedWorld",
                        {"frameId": frame_id, "worldName": WORLD},
                    )
                except BrowserError:
                    continue
                self.worlds[frame_id] = (session, int(answer["executionContextId"]))
                break

    def created(self, event: dict[str, Any]) -> None:
        context = event.get("context") or {}
        aux = context.get("auxData") or {}
        if aux.get("isDefault") is True and isinstance(context.get("id"), int):
            self.defaults[str(aux.get("frameId"))] = context["id"]

    def missing(self) -> int:
        """Frames Playwright counts that no frame tree listed."""
        return max(0, len(self.page.frames) - len(self.order))

    def run(self, frame_id: str, script: str, options: dict[str, Any]) -> Any:
        if frame_id not in self.worlds:
            raise BrowserError("no world in the frame")
        session, context = self.worlds[frame_id]
        return self.value(
            session.send(
                "Runtime.callFunctionOn",
                {
                    "functionDeclaration": "function (options) { return ("
                    + expression(script)
                    + ")(options); }",
                    "executionContextId": context,
                    "arguments": [{"value": options}],
                    "returnByValue": True,
                },
            )
        )

    def ground(self, frame_id: str, script: str) -> Any:
        """What is behind a frame's element, measured in its parent's world."""
        parent = self.parents.get(frame_id)
        if parent is None or parent not in self.worlds:
            return None
        session, context = self.worlds[parent]
        owner = session.send("DOM.getFrameOwner", {"frameId": frame_id})
        element = session.send(
            "DOM.resolveNode",
            {"backendNodeId": owner["backendNodeId"], "executionContextId": context},
        )["object"]["objectId"]
        return self.value(
            session.send(
                "Runtime.callFunctionOn",
                {
                    "functionDeclaration": "function (element) { return ("
                    + expression(script)
                    + ")({ op: 'ground', element }); }",
                    "objectId": element,
                    "arguments": [{"objectId": element}],
                    "returnByValue": True,
                },
            )
        )

    def console_replaced(self, frame_id: str) -> bool:
        """Whether the frame's own console.error is no longer the browser's.

        Read through the inspector's view of the frame's global object: no
        getter runs and nothing the page defines answers. The browser's
        console.error is a data property, a native function named error, with
        no source location; anything else is a replacement.
        """
        context = self.defaults.get(frame_id)
        if context is None or frame_id not in self.worlds:
            return True
        session = self.worlds[frame_id][0]

        def own(object_id: str, name: str) -> dict[str, Any] | None:
            answer = session.send(
                "Runtime.getProperties",
                {"objectId": object_id, "ownProperties": True},
            )
            return next(
                (each for each in answer["result"] if each.get("name") == name), None
            )

        try:
            top = session.send(
                "Runtime.evaluate", {"expression": "this", "contextId": context}
            )["result"]
            found = own(top["objectId"], "console")
            console = (found or {}).get("value") or {}
            if "objectId" not in console or console.get("subtype") == "proxy":
                return True
            found = own(console["objectId"], "error")
            error = (found or {}).get("value") or {}
            if (
                error.get("type") != "function"
                or error.get("description") != "function error() { [native code] }"
            ):
                return True
            details = session.send(
                "Runtime.getProperties",
                {"objectId": error["objectId"], "ownProperties": True},
            )
        except (BrowserError, KeyError, TypeError):
            return True
        return any(
            each.get("name") == "[[FunctionLocation]]"
            for each in details.get("internalProperties", [])
        )

    @staticmethod
    def value(answer: dict[str, Any]) -> Any:
        if "exceptionDetails" in answer:
            raise BrowserError("the measuring script failed")
        return (answer.get("result") or {}).get("value")

    def detach(self) -> None:
        for session in self.sessions:
            with suppress(BrowserError):
                session.detach()


def measure_frames(
    page: Page, script: str, *, within: str = "", through: bool = False
) -> list[dict[str, Any]]:
    """The script's facts from every frame, main first, each with what is
    behind its frame element in the parent, measured in isolated worlds.

    The script runs in a world of its own, but the DOM it reads is the frame's,
    so nothing that decides a finding's owner is read from its facts: every
    frame but the page's main one is the project's, and frame, child and
    unmeasured come from this loop alone (metrics_book.kit.render, owner). within
    keeps the main frame to one part of it, such as the navigation. through takes
    what is behind a frame from as many parents as let it show, for a drawing in a
    frame of a frame.
    """
    worlds = Worlds(page)
    grounds: dict[str, Any] = {}
    frames: list[dict[str, Any]] = []
    try:
        for index, frame_id in enumerate(worlds.order):
            child = index > 0
            try:
                facts = worlds.run(
                    frame_id,
                    script,
                    {"op": "measure", "within": "" if child else within},
                )
                if isinstance(facts, dict):
                    facts = owned(facts, index, child=child)
                    ground = worlds.ground(frame_id, script)
                    grounds[frame_id] = ground
                    if isinstance(ground, dict) and isinstance(
                        ground.get("layers"), list
                    ):
                        facts["ground_layers"] = ground["layers"]
                    if worlds.console_replaced(frame_id):
                        facts["console_replaced"] = True
            except (BrowserError, KeyError, TypeError, ValueError):
                facts = None
            # A frame that could not be measured is a finding, never a gap.
            frames.append(
                facts
                if isinstance(facts, dict)
                else {"unmeasured": True, "frame": index, "child": child}
            )
        if through:
            for frame_id, each in zip(worlds.order, frames, strict=True):
                each["ground_layers"] = carried(frame_id, worlds.parents, grounds)
        frames += [
            {"unmeasured": True, "frame": len(frames) + extra, "child": True}
            for extra in range(worlds.missing())
        ]
    finally:
        worlds.detach()
    return frames


def carried(
    frame_id: str, parents: Mapping[str, str | None], grounds: Mapping[str, Any]
) -> list[str] | None:
    """What is behind a frame, nearest first, up through each parent that is
    see-through there. None when the last one is not solid, or a picture is."""
    layers: list[str] = []
    at: str | None = frame_id
    # No further than there are frames.
    for _ in parents:
        ground = grounds.get(at) if at is not None else None
        if not isinstance(ground, dict) or not isinstance(ground.get("layers"), list):
            return None
        layers += ground["layers"]
        if ground.get("open") is not True:
            return layers
        at = parents.get(str(at))
    return None


def zoom_frames(page: Page, script: str) -> list[str]:
    """The zoom pass in every frame's isolated world: the tokens it doubled."""
    worlds = Worlds(page)
    doubled: set[str] = set()
    try:
        for frame_id in worlds.order:
            try:
                answer = worlds.run(frame_id, script, {"op": "zoom"})
            except BrowserError:
                continue
            if isinstance(answer, dict):
                doubled.update(
                    name for name in answer.get("doubled", []) if isinstance(name, str)
                )
    finally:
        worlds.detach()
    return sorted(doubled)


def owned(facts: dict[str, Any], index: int, *, child: bool) -> dict[str, Any]:
    """A frame's facts with the worker's own frame, child and owner: a child
    frame's every fact is the project's, whatever the frame said."""
    facts = {key: value for key, value in facts.items() if key != "unmeasured"}
    facts.update(frame=index, child=child)
    if child:
        facts["culprit_owner"] = PROJECT
        for key in ("texts", "charts", "controls"):
            listed = facts.get(key)
            facts[key] = [
                {**fact, "owner": PROJECT}
                for fact in (listed if isinstance(listed, list) else [])
                if isinstance(fact, dict)
            ]
    return facts


def settle(page: Page) -> None:
    page.evaluate(
        "() => new Promise(done => requestAnimationFrame(() => "
        "requestAnimationFrame(done)))"
    )
    page.wait_for_timeout(SETTLE_MS)


def shoot(
    browser: Any, data: dict[str, Any], target: dict[str, Any], script: str
) -> tuple[bytes, bool]:
    """The shot's frame for the worker, and whether its watch ended the browser."""
    size = (int(target["width"]), int(target["height"]))
    if size_name(*size) not in SIZE_NAMES:
        raise ValueError("preview_png_dimensions")
    facts: dict[str, Any] = {}
    console: list[str] = []
    main_console: list[str] = []
    drawing = None
    if target["kind"] == "nav":
        from metrics_book_runner.nav_preview import NavDrawing

        drawing = NavDrawing(target)

    def measure(page: Page) -> None:
        if drawing is not None:
            facts.update(drawing.measure(page, script))
            return
        facts["frames"] = measure_frames(page, script)
        if size == (1280, 800):
            facts["doubled"] = zoom_frames(page, script)
            settle(page)
            facts["zoomed"] = measure_frames(page, script)

    png = b""
    diagnostic: dict[str, object] | None = None
    try:
        png = render_page(
            browser,
            data["api"],
            data["token"],
            target["path"],
            target["theme"],
            Path(data["assets"]),
            tuple(target["datasets"]),
            target["kind"],
            filters=target.get("filters"),
            alert_rules=tuple(target["alert_rules"]),
            public=str(target.get("public", "")),
            viewport=size,
            after_settle=measure,
            console=console,
            main_console=main_console,
            app=drawing,
        )
    except Exception as error:
        diagnostic = child_diagnostic(error)
    finally:
        if drawing is not None:
            drawing.close()
    ended = drawing is not None and drawing.unfinished
    if ended:
        diagnostic = {"code": "preview_script_unfinished"}
    if diagnostic is not None:
        return json.dumps(
            {
                "diagnostic": diagnostic,
                "console": [*(drawing.thrown if drawing is not None else []), *console],
                "main_console": main_console,
            }
        ).encode(), ended
    facts["console"] = console
    facts["main_console"] = main_console
    return len(png).to_bytes(4, "big") + png + json.dumps(facts).encode(), False


def child() -> None:
    data = json.loads(sys.stdin.buffer.readline())
    script = SCRIPT.read_text()
    with sync_playwright() as playwright:

        def started() -> Any:
            return playwright.chromium.launch(
                args=[
                    "--proxy-server=http://127.0.0.1:9",
                    "--proxy-bypass-list=<-loopback>",
                    "--host-resolver-rules=MAP * ~NOTFOUND",
                    "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
                    "--dns-prefetch-disable",
                    "--disable-quic",
                    # The stored previews' rendering flags, so a kit preview draws
                    # exactly as a report preview does.
                    "--disable-gpu",
                    "--disable-partial-raster",
                    "--run-all-compositor-stages-before-draw",
                    "--font-render-hinting=none",
                ]
            )

        browser = started()
        try:
            for index, target in enumerate(data["targets"]):
                output, ended = shoot(browser, data, target, script)
                if ended:
                    # A script that never returned took this browser with it.
                    browser.close()
                    browser = started()
                elif not browser.is_connected():
                    raise ValueError("preview_render_failed")
                sys.stdout.buffer.write(len(output).to_bytes(4, "big") + output)
                sys.stdout.buffer.flush()
                if (
                    index < len(data["targets"]) - 1
                    and sys.stdin.buffer.read(1) != b"\n"
                ):
                    raise ValueError("preview_render_failed")
        finally:
            browser.close()


if __name__ == "__main__":
    try:
        child()
    except Exception:
        sys.exit(1)
