"""A template owns its labelled account block, never the project's accounts."""

import hashlib
from collections.abc import Sequence
from pathlib import Path

from metrics_book.project import parse_yaml
from metrics_book.templates import TemplateError
from metrics_book.templates.library import Template
from metrics_book.templates.paths import project_path

ACCOUNTS = "access/service_accounts.yml"
BEGIN = b"# template:ecommerce@1 service_accounts begin\n"
END = b"# template:ecommerce@1 service_accounts end\n"


def account_block(content: bytes) -> bytes | None:
    if BEGIN not in content and END not in content:
        return None
    if content.count(BEGIN) != 1 or content.count(END) != 1:
        raise TemplateError("service_accounts.yml: restore its one template block")
    start = content.index(BEGIN)
    end = content.index(END) + len(END)
    if end <= start:
        raise TemplateError("service_accounts.yml: template block markers are reversed")
    return content[start:end]


def merge_accounts(existing: bytes, source: bytes) -> bytes:
    old = account_block(existing)
    outside = existing.replace(old, b"") if old is not None else existing
    accounts = parse_yaml(ACCOUNTS, outside.decode())
    if isinstance(accounts, list) and any(
        isinstance(account, dict) and account.get("name") == "report_preview"
        for account in accounts
    ):
        raise TemplateError("Refuse to replace an unlabelled report_preview account")
    if old is not None:
        return existing.replace(old, source)
    if existing.strip() == b"[]":
        existing = b""
    if existing and not existing.endswith(b"\n"):
        existing += b"\n"
    return existing + source


def remove_accounts(content: bytes) -> bytes:
    block = account_block(content)
    if block is None:
        return content
    return content.replace(block, b"") or b"[]\n"


def reconcile_accounts(
    root: Path, template: Template, edits: Sequence[str]
) -> tuple[dict[str, str | None], tuple[str, ...]]:

    changes: dict[str, str | None] = {}
    owned: list[str] = []
    for part in template.parts:
        if part.kind != "service_accounts":
            continue
        if part.source is None or part.destination != ACCOUNTS:
            raise TemplateError(
                "A service_accounts part names its source "
                "and access/service_accounts.yml"
            )
        source = project_path(template.root, part.source).read_bytes()
        target = project_path(root, ACCOUNTS)
        existing = target.read_bytes() if target.is_file() else b"[]\n"
        block = account_block(existing)
        wanted = hashlib.sha256(source).hexdigest()
        prefix = "service_accounts:" + template.id + ":"
        previous = next(
            (edit.removeprefix(prefix) for edit in edits if edit.startswith(prefix)),
            None,
        )
        if block is not None and hashlib.sha256(block).hexdigest() not in {
            wanted,
            previous,
        }:
            raise TemplateError(
                "access/service_accounts.yml: preview account changed since installed"
            )
        merged = merge_accounts(existing, source)
        if existing != merged:
            changes[ACCOUNTS] = merged.decode()
        owned.append(prefix + wanted)
    return changes, tuple(owned)


def undo_accounts(
    root: Path, template: Template, edits: Sequence[str], force: bool
) -> dict[str, str | None]:

    prefix = "service_accounts:" + template.id + ":"
    expected = next(
        (edit.removeprefix(prefix) for edit in edits if edit.startswith(prefix)), None
    )
    target = project_path(root, ACCOUNTS)
    if expected is None or not target.is_file():
        return {}
    content = target.read_bytes()
    block = account_block(content)
    if block is None:
        return {}
    if hashlib.sha256(block).hexdigest() != expected and not force:
        raise TemplateError(
            "access/service_accounts.yml: preview account changed since installed"
        )
    return {ACCOUNTS: remove_accounts(content).decode()}


def account_problems(root: Path, template: Template, edits: Sequence[str]) -> list[str]:

    for part in template.parts:
        if part.kind != "service_accounts":
            continue
        if part.source is None:
            raise TemplateError("A service_accounts part needs a source")
        target = project_path(root, ACCOUNTS)
        block = account_block(target.read_bytes()) if target.is_file() else None
        source = project_path(template.root, part.source).read_bytes()
        expected = (
            "service_accounts:" + template.id + ":" + hashlib.sha256(source).hexdigest()
        )
        if block != source or expected not in edits:
            return [
                "access/service_accounts.yml: preview account "
                "differs from template or lock"
            ]
    return []
