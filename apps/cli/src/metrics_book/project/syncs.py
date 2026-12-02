"""Git declarations only. Runtime publication, DNS and Cerbos remain separate gates."""

import re
import stat
from collections.abc import Mapping
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any, NoReturn
from urllib.parse import urlsplit

from metrics_book.output import codes
from metrics_book.output.refusal import refuse
from metrics_book.project import (
    SCHEMA_BY_FILE,
    ProjectError,
    check_names_once,
    parse_yaml,
    validate,
)

FILE = "syncs.yml"


def refuse_sync(field: str, value: str | float, suggestion: str) -> NoReturn:
    raise ProjectError(
        f"{field}: {suggestion}", field=field, value=value, suggestion=suggestion
    )


def safe_input(root: Path, relative: str, *, optional: bool = False) -> Path:
    path = root / relative
    for candidate in (path, *path.parents):
        if candidate == root:
            break
        if (
            candidate.is_symlink()
            or candidate.name.startswith(".env")
            or candidate.suffix == ".key"
        ):
            raise ProjectError(
                f"{relative}: a regular input without links is required",
                field=relative,
                value="symlink or forbidden path",
                suggestion=f"Replace links in {relative} with regular project files.",
            )
    if optional and not path.exists():
        return path
    mode = path.stat().st_mode
    if not stat.S_ISREG(mode) or path.stat().st_size > 16 * 1024 * 1024:
        raise ProjectError(
            f"{relative}: a regular input of at most 16 MiB is required",
            field=relative,
            value=path.stat().st_size,
            suggestion=f"Use a regular {relative} of at most 16777216 bytes.",
        )
    return path


def origin_problem(text: str) -> str | None:
    # Syntax only. The sender must resolve and vet every address at runtime.
    try:
        parts = urlsplit(text)
    except ValueError:
        return "invalid URL syntax"
    for present, reason in (
        (parts.path, "path present"),
        (parts.query, "query present"),
        (parts.fragment, "fragment present"),
        (parts.username, "credentials present"),
    ):
        if present:
            return reason
    if not re.fullmatch(r"https://[a-z0-9.-]+(?::443)?", text):
        return "invalid HTTPS origin syntax"
    host = parts.hostname
    if not host or host.endswith(
        (".local", ".localhost", ".internal", ".home", ".lan")
    ):
        return "non-public hostname"
    labels = host.split(".")
    valid = (
        len(labels) >= 2
        and len(host) <= 253
        and not any(label.startswith("xn--") for label in labels)
        and bool(re.fullmatch(r"[a-z]{2,63}", labels[-1]))
        and all(
            re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", label)
            for label in labels
        )
    )

    return None if valid else "invalid or punycode hostname"


def public_origin(text: str) -> bool:
    return origin_problem(text) is None


@dataclass(frozen=True)
class SyncLimits:
    max_rows: int = 1000
    max_bytes: int = 262144
    max_requests: int = 16
    retry_requests: int = 4
    min_interval_seconds: int = 3600
    attempts_per_day: int = 24
    bytes_per_day: int = 16777216
    callback_rows: int = 100
    preflight_seconds: int = 60
    read_lease_seconds: int = 90
    timeout_seconds: int = 300
    storage_bytes: int = 33554432

    def __post_init__(self) -> None:
        validate(
            "syncs.yml:limits",
            asdict(self),
            "syncs",
            path=("properties", "syncs", "items", "properties", "limits"),
        )
        reserve = (self.max_requests + 3) // 4
        if not (reserve <= self.retry_requests < self.max_requests):
            refuse_sync(
                "limits.retry_requests",
                self.retry_requests,
                f"Set retry_requests between {reserve} and {self.max_requests - 1}.",
            )
        fresh = self.max_requests - self.retry_requests
        ceilings = {
            "max_bytes": min(fresh * 32768, self.bytes_per_day, self.storage_bytes),
            "max_rows": fresh * self.callback_rows,
        }
        for name, high in ceilings.items():
            value = self.max_bytes if name == "max_bytes" else self.max_rows
            if not (value <= high):
                refuse_sync("limits." + name, value, f"Set {name} to at most {high}.")
        for name, value, low in (
            (
                "read_lease_seconds",
                self.read_lease_seconds,
                self.preflight_seconds + 30,
            ),
            (
                "timeout_seconds",
                self.timeout_seconds,
                self.preflight_seconds + self.max_requests * 8 + 1,
            ),
        ):
            if not (value >= low):
                refuse_sync("limits." + name, value, f"Set {name} to at least {low}.")


@dataclass(frozen=True)
class SyncDestination:
    adapter: str
    origin: str
    secret_names: tuple[str, ...]


@dataclass(frozen=True)
class SyncDefinition:
    name: str
    owner: str
    principal: str
    model: str
    columns: Mapping[str, str]
    primary_key: tuple[str, ...]
    destination: SyncDestination
    trigger: str
    limits: SyncLimits
    purpose: str | None = None
    # Policy tags sent in the clear; every other tagged field is sent masked.
    unmask: tuple[str, ...] = ()
    labels: tuple[str, ...] = ()


def parse_syncs(document: dict[str, Any]) -> tuple[SyncDefinition, ...]:
    entries = document["syncs"]
    check_names_once(FILE, [entry["name"] for entry in entries], prefix="syncs")
    principals = [entry["principal"] for entry in entries]
    if len(set(principals)) != len(principals):
        refuse_sync(
            "principal",
            len(principals) - len(set(principals)),
            "Give each sync a distinct dedicated service account.",
        )
    result = []
    secrets: set[str] = set()
    for entry in entries:
        for name, value in entry.get("limits", {}).items():
            if type(value) is not int:
                raise refuse(
                    codes.PROJECT_UNUSABLE,
                    "Sync limits require integers",
                    field="limits." + name,
                    value=type(value).__name__,
                    suggestion="Write the limit as an integer without a decimal point.",
                )
        columns = entry["columns"]
        if len(set(columns.values())) != len(columns) or not set(
            entry["primary_key"]
        ) <= set(columns):
            refuse_sync(
                "columns",
                len(set(entry["primary_key"]) - set(columns))
                or len(columns) - len(set(columns.values())),
                "Map every primary-key column and use distinct target names.",
            )
        destination = entry["destination"]
        names = tuple(destination["secret_names"])
        if secrets.intersection(names):
            refuse_sync(
                "destination.secret_names",
                len(secrets.intersection(names)),
                "Declare distinct destination secret names for each sync.",
            )
        secrets.update(names)
        result.append(
            SyncDefinition(
                entry["name"],
                entry["owner"],
                entry["principal"],
                entry["model"],
                dict(columns),
                tuple(entry["primary_key"]),
                SyncDestination(destination["adapter"], destination["origin"], names),
                entry["trigger"],
                SyncLimits(**entry.get("limits", {})),
                entry.get("purpose"),
                tuple(sorted(entry.get("unmask", ()))),
                tuple(entry.get("labels", ())),
            )
        )
    return tuple(result)


def check_input_safety(root: Path) -> None:
    from metrics_book.perf.budgets import FILE as BUDGETS_FILE

    for relative in ("stack.yml", "secrets.yml", *SCHEMA_BY_FILE):
        safe_input(root, relative, optional=relative in SCHEMA_BY_FILE)
    safe_input(root, BUDGETS_FILE, optional=True)
    for folder in ("semantic", "terms", "access"):
        base = root / folder
        if base.is_symlink():
            refuse_sync(
                base.relative_to(root).as_posix(),
                "symlink",
                "Replace linked input folders with regular directories.",
            )
        for path in base.rglob("*"):
            if path.is_symlink():
                refuse_sync(
                    path.relative_to(root).as_posix(),
                    "symlink",
                    "Replace the linked input with a regular file or directory.",
                )
            if path.is_file() and (
                path.suffix in (".aml", ".md", ".yml", ".yaml")
                or path.name == "_meta.yaml"
            ):
                safe_input(root, path.relative_to(root).as_posix())


def load_syncs(root: Path) -> tuple[SyncDefinition, ...]:
    path = safe_input(root, FILE, optional=True)
    if not path.exists():
        return ()
    document = parse_yaml(FILE, path.read_text(newline=""))
    if document is None:
        document = {"version": 1, "syncs": []}
    validate(FILE, document, SCHEMA_BY_FILE[FILE])
    syncs = parse_syncs(document)
    if syncs:
        check_input_safety(root)
    return syncs
