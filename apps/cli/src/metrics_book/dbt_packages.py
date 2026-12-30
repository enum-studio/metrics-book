"""Reviewed dbt package pins and the lock shared by host and image checks."""

import argparse
import json
import os
import re
import subprocess
import sys
import threading
from collections.abc import Iterator, Mapping
from contextlib import contextmanager, redirect_stderr, redirect_stdout
from copy import deepcopy
from dataclasses import asdict
from functools import cache
from io import StringIO
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

import yaml

from metrics_book.dbt_profile import NO_DOTENV
from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError, refuse
from metrics_book.project import ProjectError, as_refusal, parse_yaml
from metrics_book.project.syncs import safe_input

DBT_IMPORT_LOCK = threading.Lock()


@contextmanager
def _no_dotenv() -> Iterator[None]:
    # Only the first import loads the file. Later calls leave the environment alone:
    # another thread may be copying it for a child.
    if "dbt.cli.main" in sys.modules:
        yield
        return
    before = {name: os.environ.get(name) for name in NO_DOTENV}
    os.environ.update(NO_DOTENV)
    try:
        yield
    finally:
        for name, value in before.items():
            if value is None:
                os.environ.pop(name, None)
            else:
                os.environ[name] = value


def import_dbt() -> None:
    """Import the dbt modules this file uses, one thread at a time.

    dbt's modules import each other in a cycle, so two threads importing them
    for the first time at once can deadlock, and Python then raises in one of
    them. The e2e controller builds several projects' images in threads.

    These modules import dbt's command line, which loads a dotenv file into this
    process, and every child started later would inherit what it holds. So this is
    the only place mb imports that command line, with the loading turned off.
    """
    with DBT_IMPORT_LOCK, _no_dotenv():
        import dbt.config.project
        import dbt.config.renderer
        import dbt.contracts.project
        import dbt.task.deps  # noqa: F401
        import dbt_common.context
        import dbt_common.events.event_manager_client
        import dbt_common.exceptions
        import dbt_common.semver  # noqa: F401


PACKAGE_LOCK = "transform/package-lock.yml"
PACKAGE_FILES = frozenset({"packages.yml", "dependencies.yml", "package-lock.yml"})
# Version, repository, release commit, transitive Hub dependencies.
PINS = {
    "dbt-labs/dbt_utils": (
        "1.4.1",
        "https://github.com/dbt-labs/dbt-utils.git",
        "49b932cb1f6fd0f7dfbf9048512db6415f570b20",
        (),
    ),
    "dbt-labs/dbt_project_evaluator": (
        "1.4.1",
        "https://github.com/dbt-labs/dbt-project-evaluator.git",
        "fb3b3bcb68a473d61f8f4c0da55f962080c48f14",
        ("dbt-labs/dbt_utils",),
    ),
}


def _repository(value: str) -> str:
    try:
        parsed = urlsplit(value)
    except ValueError:
        return ""
    return f"{parsed.netloc}{parsed.path.rstrip('/').removesuffix('.git')}".lower()


def _public_repository(value: str) -> bool:
    try:
        parsed = urlsplit(value)
        return bool(
            value.isascii()
            and not any(ord(char) <= 32 or ord(char) == 127 for char in value)
            and not any(char in value for char in "%?#\\")
            and value.startswith("https://")
            and parsed.scheme == "https"
            and parsed.hostname
            and not any(
                parsed.hostname == suffix or parsed.hostname.endswith("." + suffix)
                for suffix in (
                    "test",
                    "example",
                    "invalid",
                    "onion",
                    "alt",
                    "arpa",
                    "localhost",
                    "localdomain",
                    "internal",
                    "local",
                    "lan",
                    "home.arpa",
                    "intranet",
                    "corp",
                    "svc",
                    "cluster.local",
                    "nip.io",
                    "sslip.io",
                    "xip.io",
                    "localtest.me",
                    "lvh.me",
                )
            )
            and len(parsed.netloc) <= 253
            and re.fullmatch(
                r"(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?",
                parsed.netloc,
            )
            and parsed.username is None
            and parsed.password is None
            and parsed.port is None
            and parsed.path.startswith("/")
            and not any(char in parsed.path for char in "@:")
            and all(part not in ("", ".", "..") for part in parsed.path[1:].split("/"))
        )
    except ValueError:
        return False


def _known(package: object) -> str | None:
    import_dbt()
    from dbt.contracts.project import GitPackage, RegistryPackage
    from dbt_common.exceptions.base import SemverError
    from dbt_common.semver import reduce_versions

    for hub, pin in PINS.items():
        if isinstance(package, RegistryPackage) and package.package.lower() == hub:
            version = package.version
            try:
                if any(
                    "+" in str(item)
                    for item in (version if isinstance(version, list) else [version])
                ):
                    raise SemverError("Build metadata is unsupported")
                reduced = reduce_versions(
                    *(
                        str(item).removeprefix("v")
                        for item in (
                            version if isinstance(version, list) else [version]
                        )
                    )
                )
            except SemverError:
                raise refuse(
                    codes.SYNC_PACKAGE_CONTENTS_UNPINNED,
                    "Package version constraints are invalid",
                    field="transform/packages.yml",
                    value=hub,
                    suggestion="Use valid dbt semantic version constraints, "
                    "then run mb packages lock.",
                ) from None
            if (
                reduced.start.to_version_string(skip_matcher=True)
                == reduced.end.to_version_string(skip_matcher=True)
                == pin[0]
            ):
                return hub
        elif isinstance(package, GitPackage) and _repository(
            package.git
        ) == _repository(pin[1]):
            return hub
    return None


def _safe_identity(name: object) -> str:
    return (
        name
        if isinstance(name, str) and name in {hub.rsplit("/", 1)[-1] for hub in PINS}
        else "invalid"
    )


def read_package_yaml(field: str, text: str | bytes | None) -> Any:
    try:
        if isinstance(text, bytes):
            text = text.decode("utf-8")
        document = parse_yaml(field, text or "")
        # dbt also requires YAML 1.1 scalar constructors to accept this input.
        yaml.safe_load(text or "")
        json.dumps(document, ensure_ascii=False).encode("utf-8")
        return document
    except (ProjectError, yaml.YAMLError, ValueError, TypeError, RecursionError):
        raise ProjectError(
            "Invalid package YAML",
            field=field,
            suggestion="Restore valid YAML, then run mb packages lock.",
        ) from None


def check_diff_yaml(text: str) -> None:
    allowed = {
        "StreamStartToken",
        "StreamEndToken",
        "BlockMappingStartToken",
        "BlockSequenceStartToken",
        "BlockEntryToken",
        "BlockEndToken",
        "KeyToken",
        "ValueToken",
        "ScalarToken",
    }
    try:
        tokens = list(yaml.scan(text))
        for index, token in enumerate(tokens):
            if type(token).__name__ not in allowed:
                pair = (
                    tokens[index : index + 2]
                    if isinstance(token, yaml.tokens.FlowSequenceStartToken)
                    else tokens[max(0, index - 1) : index + 1]
                )
                if (
                    len(pair) != 2
                    or not isinstance(pair[0], yaml.tokens.FlowSequenceStartToken)
                    or not isinstance(pair[1], yaml.tokens.FlowSequenceEndToken)
                    or text[pair[0].start_mark.index : pair[1].end_mark.index] != "[]"
                ):
                    raise _installed_error("Package lock format is invalid")
    except (yaml.YAMLError, ValueError, RecursionError):
        raise _installed_error("Package lock format is invalid") from None


def _read_lock(text: str) -> dict[str, Any]:
    check_diff_yaml(text)
    try:
        locked = read_package_yaml(PACKAGE_LOCK, text)
    except ProjectError:
        raise _installed_error("Package lock format is invalid") from None
    if (
        not isinstance(locked, dict)
        or set(locked) - {"packages", "sha1_hash"}
        or "#" in text
        or re.search(r"://.*@", text)
    ):
        raise refuse(
            codes.SYNC_PACKAGE_CONTENTS_UNPINNED,
            "Package lock format is invalid",
            field=PACKAGE_LOCK,
            value="invalid",
            suggestion="Private Git packages are unsupported. "
            "Remove comments and invalid generated lock fields, "
            "then run mb packages lock.",
        )
    entries = locked.get("packages")
    if not isinstance(entries, list):
        raise refuse(
            codes.SYNC_PACKAGE_CONTENTS_UNPINNED,
            "A package list is required",
            field=PACKAGE_LOCK,
            suggestion="Replace packages with a YAML list of named Git commit entries.",
        )
    for entry in entries:
        if (
            not isinstance(entry, dict)
            or set(entry) != {"name", "git", "revision"}
            or not all(isinstance(value, str) for value in entry.values())
            or not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", str(entry.get("name", "")))
            or not re.fullmatch(r"[0-9a-f]{40}", str(entry.get("revision", "")))
        ):
            name = (
                entry.get("name", str(entry.get("package", "")).rsplit("/", 1)[-1])
                if isinstance(entry, dict)
                else None
            )
            pin = next(
                (pin for hub, pin in PINS.items() if name == hub.rsplit("/", 1)[-1]),
                None,
            )
            raise refuse(
                codes.SYNC_PACKAGE_CONTENTS_UNPINNED,
                "Package lock format is invalid",
                field=PACKAGE_LOCK,
                value=_safe_identity(name) if isinstance(entry, dict) else "invalid",
                suggestion=(
                    f"Replace the entry with name: {name}, git: {pin[1]}, "
                    f"revision: {pin[2]}. "
                    if pin
                    else "Use git ls-remote to review unknown commits. "
                )
                + "Remove package and version. Private Git packages are unsupported. "
                "Remove invalid generated lock entries and run mb packages lock.",
            )
    if "sha1_hash" in locked and not re.fullmatch(
        r"[0-9a-f]{40}", str(locked["sha1_hash"])
    ):
        raise refuse(
            codes.SYNC_PACKAGE_LOCK_UNTRACKED,
            "Sync packages require a current reviewed lock",
            field=PACKAGE_LOCK,
            value="stale",
            suggestion="Remove the invalid generated lock and run mb packages lock.",
        )
    return locked


def _render_declarations(
    declarations: dict[str, object], *, render: bool = True
) -> Any:
    import_dbt()
    from dbt.config.project import package_config_from_data
    from dbt.config.renderer import PackageRenderer
    from dbt_common.context import set_invocation_context
    from dbt_common.events.event_manager_client import get_event_manager

    manager = get_event_manager()
    loggers, callbacks = manager.loggers, manager.callbacks
    # This swaps process-wide stdout, stderr and dbt loggers; never render on
    # threads in parallel. Handlers retain their original streams, so redirection
    # alone cannot contain log(env_var(...)). Callers emit fixed refusals.
    manager.loggers, manager.callbacks = [], []
    failed = False
    failure_value: str | None = None if render else "invalid"
    try:
        with redirect_stdout(StringIO()), redirect_stderr(StringIO()):
            set_invocation_context(os.environ)
            rendered = (
                PackageRenderer().render_data(declarations) if render else declarations
            )
            if render:
                # Native Jinja can return lazy undefined values or Python objects.
                json.dumps(rendered)
            failure_value = "invalid"
            return package_config_from_data(rendered, declarations)
    except Exception:
        failed = True
    finally:
        manager.loggers, manager.callbacks = loggers, callbacks
    # Even suppressed context can expose rendered values to a future caller.
    if failed:
        raise ProjectError(
            "Invalid dbt package declarations",
            field="transform/packages.yml",
            value=failure_value,
            suggestion="Correct the dbt package declarations and provide required "
            "variables, then run mb packages lock.",
        ) from None


def pinned_lock(
    declarations: dict[str, object], previous: str = "", *, render: bool = True
) -> str:
    import_dbt()
    from dbt.contracts.project import GitPackage, RegistryPackage
    from dbt.task.deps import _create_sha1_hash, dbtPackageDumper
    from dbt_common.exceptions import DbtBaseException

    prior = _read_lock(previous) if previous else {}
    original = deepcopy(declarations)
    try:
        configured = _render_declarations(original, render=render).packages
        retained = prior.get("packages", [])
    except (DbtBaseException, ProjectError, TypeError, KeyError) as error:
        raise refuse(
            codes.SYNC_PACKAGE_CONTENTS_UNPINNED,
            "Package declarations or the existing lock cannot be read",
            field="transform/packages.yml" if render else "transform/dependencies.yml",
            value="unrenderable"
            if isinstance(error, ProjectError) and error.value is None
            else "invalid",
            suggestion="Correct the package YAML and supply required declaration "
            "variables, then run mb packages lock.",
        ) from None
    if any(
        isinstance(package, GitPackage) and not _public_repository(package.git)
        for package in configured
    ) or any(
        "git" in entry and not _public_repository(str(entry["git"]))
        for entry in retained
    ):
        raise refuse(
            codes.SYNC_PACKAGE_CONTENTS_UNPINNED,
            "Package repositories must be public HTTPS URLs",
            field=PACKAGE_LOCK,
            suggestion="Private Git packages are unsupported. Remove credentials "
            "and use a public HTTPS repository without ports, parameters, "
            "escapes, control characters or dot or empty path segments; "
            "then run mb packages lock.",
        )
    entries = {}

    def add(package: str) -> None:
        _version, repository, revision, dependencies = PINS[package]
        name = package.rsplit("/", 1)[-1]
        entries[name] = {"name": name, "git": repository, "revision": revision}
        for dependency in dependencies:
            add(dependency)

    for package in configured:
        known = _known(package)
        if known:
            add(known)
        else:
            name = (
                package.package.rsplit("/", 1)[-1]
                if isinstance(package, RegistryPackage)
                else package.name
            )
            matches = [
                entry
                for entry in retained
                if entry["name"] == name
                or (
                    isinstance(package, GitPackage)
                    and (entry["git"], entry["revision"], None)
                    == (package.git, package.revision, package.subdirectory)
                )
            ]
            if matches:
                for entry in matches:
                    entries.setdefault(entry["name"], entry)
            else:
                raise refuse(
                    codes.SYNC_PACKAGE_CONTENTS_UNPINNED,
                    "Unknown packages need reviewed Git lock entries",
                    field=PACKAGE_LOCK,
                    value="invalid",
                    suggestion="Look up this repository with git ls-remote. Add its "
                    "dbt project name, public Git URL and full reviewed SHA-1 to "
                    "package-lock.yml, then run mb packages lock.",
                )
    extras = (
        {entry["name"] for entry in retained}
        - entries.keys()
        - {hub.rsplit("/", 1)[-1] for hub in PINS}
    )
    if extras:
        raise refuse(
            codes.SYNC_PACKAGE_CONTENTS_UNPINNED,
            "Retained packages have no declaration",
            field=PACKAGE_LOCK,
            value="invalid",
            suggestion="Remove obsolete lock entries, or explicitly declare each "
            "reviewed dependency before running mb packages lock.",
        )
    return yaml.dump(
        {
            "packages": list(entries.values()),
            "sha1_hash": _create_sha1_hash(configured),
        },
        Dumper=dbtPackageDumper,
        sort_keys=False,
    )


def package_preview(content: bytes | None, *, template_lock: bool = False) -> list[str]:
    if content is None:
        return []
    try:
        document = read_package_yaml("package preview", content)
    except ProjectError:
        return ["invalid\n"]
    if template_lock:
        templates = document.get("templates") if isinstance(document, dict) else None
        if not isinstance(templates, dict):
            return ["invalid\n"]
        return yaml.safe_dump({"templates": len(templates)}).splitlines(True)
    entries = document.get("packages") if isinstance(document, dict) else None
    if not isinstance(entries, list):
        return ["invalid\n"]
    known = [
        entry
        for entry in entries
        if any(
            entry
            in (
                {"package": hub, "version": pin[0]},
                {"name": hub.rsplit("/", 1)[-1], "git": pin[1], "revision": pin[2]},
                {"git": pin[1], "revision": pin[2]},
            )
            for hub, pin in PINS.items()
        )
    ]
    return yaml.safe_dump(
        {"packages": known, "invalid": len(entries) - len(known)}
    ).splitlines(True)


def scan_declarations(text: str) -> None:
    try:
        if any(
            isinstance(
                token,
                (
                    yaml.tokens.AnchorToken,
                    yaml.tokens.AliasToken,
                    yaml.tokens.TagToken,
                    yaml.tokens.DirectiveToken,
                ),
            )
            for token in yaml.scan(text)
        ):
            raise ProjectError("Unsupported package YAML syntax")
    except (yaml.YAMLError, ValueError, RecursionError):
        raise ProjectError("Invalid package YAML") from None


def read_package(path: Path) -> str:
    try:
        return path.read_text(encoding="utf-8", newline="")
    except UnicodeError:
        raise refuse(
            codes.SYNC_PACKAGE_CONTENTS_UNPINNED,
            "Package file must be UTF-8",
            field=f"transform/{path.name}",
            suggestion="Save valid UTF-8 package YAML, then run mb packages lock.",
        ) from None


def read_declarations(transform: Path) -> tuple[dict[str, object], str]:
    declarations: dict[str, object] = {}
    source = "packages.yml"
    for name in ("packages.yml", "dependencies.yml"):
        path = safe_input(transform.parent, f"{transform.name}/{name}", optional=True)
        try:
            text = read_package(path) if path.is_file() else ""
            scan_declarations(text)
            document = read_package_yaml(name, text)
        except ProjectError:
            raise refuse(
                codes.SYNC_PACKAGE_CONTENTS_UNPINNED,
                "Invalid package declarations",
                field=f"transform/{name}",
                suggestion="Use valid package YAML, then run mb packages lock.",
            ) from None
        if document is None:
            document = {}
        if not isinstance(document, dict):
            raise ProjectError(
                "Package declarations must be a mapping",
                field=f"transform/{name}",
                suggestion="Use a packages list in a YAML mapping.",
            )
        if (name == "packages.yml" and "projects" in document) or (
            "packages" in document and not isinstance(document["packages"], list)
        ):
            raise ProjectError(
                "Package declarations require a packages list",
                field=f"transform/{name}",
                suggestion="Use a packages list; put projects in dependencies.yml.",
            )
        if "packages" in document:
            if declarations:
                raise ProjectError(
                    "Packages must have one declaration file",
                    field=f"transform/{name}",
                    suggestion="Remove packages from one declaration file.",
                )
            declarations, source = {"packages": document["packages"]}, name
    return declarations, source


def validate_lock(root: Path) -> None:
    import_dbt()
    from dbt.contracts.project import GitPackage, RegistryPackage
    from dbt.task.deps import _create_sha1_hash
    from dbt_common.exceptions import DbtBaseException

    declarations, source = read_declarations(root / "transform")
    path = safe_input(root, PACKAGE_LOCK, optional=True)
    if not declarations.get("packages") and not path.exists():
        return
    try:
        configured = _render_declarations(
            declarations, render=source == "packages.yml"
        ).packages
    except (ProjectError, DbtBaseException, TypeError, KeyError) as error:
        raise ProjectError(
            "Invalid dbt package declarations",
            field=f"transform/{source}",
            value="unrenderable"
            if isinstance(error, ProjectError) and error.value is None
            else "invalid",
            suggestion="Correct the dbt package declarations and provide required "
            "variables, then run mb packages lock.",
        ) from None
    required = {hub for package in configured if (hub := _known(package))}
    if any(
        isinstance(package, GitPackage) and not _public_repository(package.git)
        for package in configured
    ):
        raise refuse(
            codes.SYNC_PACKAGE_CONTENTS_UNPINNED,
            "Git packages require public HTTPS repositories",
            field=f"transform/{source}",
            suggestion="Private Git packages are unsupported in this version. "
            "Use an HTTPS URL with a host and no username or password.",
        )
    unknown = any(_known(package) is None for package in configured)
    for hub in list(required):
        required.update(PINS[hub][3])
    try:
        locked = _read_lock(read_package(safe_input(root, PACKAGE_LOCK)))
    except (ProjectError, OSError):
        raise refuse(
            codes.SYNC_PACKAGE_CONTENTS_UNPINNED,
            "Missing or invalid package lock YAML",
            field=PACKAGE_LOCK,
            suggestion="Correct the lock YAML, then run mb packages lock.",
        ) from None
    entries = locked["packages"]
    names = set()
    for entry in entries:
        name = entry["name"]
        pin = next(
            (
                pin
                for hub, pin in PINS.items()
                if hub in required and name == hub.rsplit("/", 1)[-1]
            ),
            None,
        )
        suggestion = (
            (
                f"Replace the entry with name: {name}, git: {pin[1]}, "
                f"revision: {pin[2]}. "
                if pin
                else "Look up the package repository and resolve its release tag "
                "to a full lowercase SHA-1 with git ls-remote; tag names vary "
                "(1.4.1 for dbt_utils, v1.4.1 for the evaluator). "
            )
            + "Remove package and version; remove subdirectory from the lock "
            "and declarations too. Commit the lock for fresh review. "
            "Private Git packages are unsupported in this version; "
            "use a public HTTPS host without a username or password."
        )
        repository = next(
            (pin[1] for hub, pin in PINS.items() if name == hub.rsplit("/", 1)[-1]),
            None,
        )
        if (
            not all(
                isinstance(value, str) and "{{" not in value and "{%" not in value
                for value in entry.values()
            )
            or not _public_repository(str(entry.get("git", "")))
            or entry["name"] in names
            or (pin and entry != {"name": name, "git": pin[1], "revision": pin[2]})
            or (repository and _repository(entry["git"]) != _repository(repository))
        ):
            raise refuse(
                codes.SYNC_PACKAGE_CONTENTS_UNPINNED,
                "Package contents require a reviewed Git commit",
                field=PACKAGE_LOCK,
                value=_safe_identity(name),
                suggestion=suggestion,
            )
        names.add(entry["name"])
    if locked.get("sha1_hash") != _create_sha1_hash(configured):
        unused = not declarations.get("packages")
        raise refuse(
            codes.SYNC_PACKAGE_LOCK_UNTRACKED,
            "Sync packages require a current reviewed lock",
            field=PACKAGE_LOCK,
            value="unused" if unused else "stale",
            suggestion=f"Run git rm {PACKAGE_LOCK}; commit the deletion."
            if unused
            else "Restore the reviewed Git lock matching the declarations; "
            "regenerate known pins with mb packages lock "
            "and review other packages.",
        )
    for hub in sorted(required):
        name = hub.rsplit("/", 1)[-1]
        if name not in names:
            pin = PINS[hub]
            raise refuse(
                codes.SYNC_PACKAGE_CONTENTS_UNPINNED,
                "A core dependency is missing",
                field=PACKAGE_LOCK,
                value=f"{name}@missing",
                suggestion=f"Add name: {name}, git: {pin[1]}, revision: {pin[2]}. "
                "Remove package and version; commit for fresh review.",
            )
    declared_names = set()
    for index, package in enumerate(configured):
        matched = [
            entry
            for entry in entries
            if (
                isinstance(package, RegistryPackage)
                and entry["name"] == package.package.lower().rsplit("/", 1)[-1]
            )
            or (
                isinstance(package, GitPackage)
                and _repository(entry["git"]) == _repository(package.git)
                and entry.get("subdirectory") == package.subdirectory
                and entry["revision"] == package.revision
            )
        ]
        if not matched or matched[0]["name"] in declared_names:
            name = (
                str(package.unrendered["package"]).rsplit("/", 1)[-1]
                if isinstance(package, RegistryPackage)
                else str(package.unrendered.get("name") or f"git declaration {index}")
                if isinstance(package, GitPackage)
                else "unsupported declaration"
            )
            if isinstance(package, GitPackage):
                name = next(
                    (
                        hub.rsplit("/", 1)[-1]
                        for hub, pin in PINS.items()
                        if package.git == pin[1]
                    ),
                    name,
                )
            pin = next(
                (
                    pin
                    for hub, pin in PINS.items()
                    if hub in required and name == hub.rsplit("/", 1)[-1]
                ),
                None,
            )
            raise refuse(
                codes.SYNC_PACKAGE_CONTENTS_UNPINNED,
                "Every declaration must match a locked package",
                field=PACKAGE_LOCK,
                value=_safe_identity(name),
                suggestion="Remove duplicate declarations. "
                + (
                    f"Add name: {name}, git: {pin[1]}, revision: {pin[2]}. "
                    if pin
                    else "Look up the repository and full commit with git ls-remote; "
                    "add the declared package's name and matching Git revision. "
                )
                + "Pin any Git declaration to the same full revision and regenerate "
                "sha1_hash after declaration edits. Remove package and version; "
                "commit the lock for fresh review.",
            )
        declared_names.add(matched[0]["name"])
    allowed = declared_names | {
        hub.rsplit("/", 1)[-1] for hub in (PINS if unknown else required)
    }
    if names - allowed:
        raise refuse(
            codes.SYNC_PACKAGE_CONTENTS_UNPINNED,
            "Undeclared packages require review",
            field=PACKAGE_LOCK,
            value="invalid",
            suggestion="Remove undeclared entries; use git ls-remote "
            "to review any new declaration.",
        )


PACKAGE_BUILD_SUGGESTION = (
    "Remove generated dbt_packages, correct declarations "
    "and run mb packages lock; review every Git pin before rebuilding."
)


def _installed_error(rule: str) -> RefusalError:
    return refuse(
        codes.SYNC_PACKAGE_CONTENTS_UNPINNED,
        rule,
        field=PACKAGE_LOCK,
        value="dbt_packages",
        suggestion="Replace packages with a YAML list of named Git commit entries."
        if rule == "Package lock format is invalid"
        else PACKAGE_BUILD_SUGGESTION,
    )


# Git's repository variables, as git rev-parse --local-env-vars lists them,
# and the ones that name a repository from outside it.
_GIT_REPOSITORY_VARIABLES = frozenset(
    {
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_COMMON_DIR",
        "GIT_OBJECT_DIRECTORY",
        "GIT_ALTERNATE_OBJECT_DIRECTORIES",
        "GIT_INDEX_FILE",
        "GIT_CONFIG",
        "GIT_CONFIG_PARAMETERS",
        "GIT_CONFIG_COUNT",
        "GIT_NAMESPACE",
        "GIT_GRAFT_FILE",
        "GIT_REPLACE_REF_BASE",
        "GIT_NO_REPLACE_OBJECTS",
        "GIT_SHALLOW_FILE",
        "GIT_IMPLICIT_WORK_TREE",
        "GIT_PREFIX",
    }
)


def _git_unavailable() -> RefusalError:
    return refuse(
        codes.PROJECT_UNUSABLE,
        "Git repository environment cannot be determined",
        field="git",
        value="unavailable",
        suggestion="Install Git on PATH and check git rev-parse --local-env-vars, "
        "then retry.",
    )


@cache
def _git_repository_environment(*, git_required: bool) -> frozenset[str]:
    try:
        output = subprocess.check_output(
            ["git", "rev-parse", "--local-env-vars"],
            cwd=Path("/"),
            env={
                "PATH": os.environ.get("PATH", os.defpath),
                "GIT_CONFIG_GLOBAL": os.devnull,
                "GIT_CONFIG_NOSYSTEM": "1",
            },
            stdin=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            text=True,
        )
        if "GIT_DIR" not in output.splitlines():
            raise ValueError("Incomplete Git repository environment")
    except FileNotFoundError:
        if git_required:
            raise _git_unavailable() from None
        # With no Git on PATH, no child can reach a repository through these
        # variables; dropping the fixed list still keeps them from the child.
        return _GIT_REPOSITORY_VARIABLES
    except (OSError, subprocess.CalledProcessError, ValueError):
        raise _git_unavailable() from None
    return frozenset(output.splitlines()) | _GIT_REPOSITORY_VARIABLES


def package_git_environment(
    environment: Mapping[str, str] | None = None,
    *,
    git_required: bool = True,
) -> dict[str, str]:
    """The environment without Git's repository variables, for a Git command
    or a process that may start one. git_required=False serves a process that
    needs no Git: with Git missing from PATH it drops the fixed list instead
    of refusing."""
    source = os.environ if environment is None else environment
    repository_environment = _git_repository_environment(git_required=git_required)
    return {
        name: value
        for name, value in source.items()
        if name not in repository_environment
    } | {"GIT_TERMINAL_PROMPT": "0"}


def validate_installed(transform: Path) -> None:
    import_dbt()
    from dbt_common.exceptions import DbtBaseException

    try:
        _validate_installed(transform)
    except (
        OSError,
        ProjectError,
        DbtBaseException,
        ValueError,
        KeyError,
        TypeError,
        AttributeError,
        subprocess.CalledProcessError,
    ):
        raise _installed_error("Installed packages cannot be verified") from None


def _validate_installed(transform: Path) -> None:
    """Bind dbt's installed project names and checkout identities to the lock."""
    entries = read_package_yaml(
        PACKAGE_LOCK, read_package(transform / "package-lock.yml")
    )["packages"]
    if (transform / "dbt_packages").is_symlink():
        raise _installed_error("Installed package root is a symlink")
    folders = list((transform / "dbt_packages").iterdir())
    if len(folders) != len(entries) or {folder.name for folder in folders} != {
        entry["name"] for entry in entries
    }:
        raise _installed_error("Installed package folders differ from package-lock.yml")
    for entry in entries:
        folder = transform / "dbt_packages" / entry["name"]
        if (
            folder.is_symlink()
            or (folder / ".git").is_symlink()
            or not (folder / ".git").is_dir()
        ):
            raise _installed_error("Installed package is not a Git checkout")
        for directory, directories, files in os.walk(folder, followlinks=False):
            directories[:] = [name for name in directories if name != ".git"]
            if any(
                (Path(directory) / name).is_symlink() for name in directories + files
            ):
                raise _installed_error("Installed package contains a symlink")
        project = parse_yaml(
            "dbt_project.yml", (folder / "dbt_project.yml").read_text()
        )
        head = subprocess.run(
            ["git", "-C", str(folder), "rev-parse", "HEAD"],
            env=package_git_environment(),
            stdin=subprocess.DEVNULL,
            check=True,
            capture_output=True,
            text=True,
        ).stdout.strip()
        if project["name"] != entry["name"] or head != entry["revision"]:
            raise _installed_error(
                "Installed package name or HEAD differs from package-lock.yml"
            )

    import_dbt()
    from dbt.contracts.project import GitPackage, RegistryPackage

    pending, reached = [transform], set()
    while pending:
        project_folder = pending.pop()
        original, source = read_declarations(project_folder)
        if not original:
            continue
        configured = _render_declarations(
            deepcopy(original), render=source == "packages.yml"
        ).packages
        for package in configured:
            matched = [
                entry
                for entry in entries
                if (
                    isinstance(package, RegistryPackage)
                    and entry["name"] == package.package.lower().rsplit("/", 1)[-1]
                )
                or (
                    isinstance(package, GitPackage)
                    and _repository(entry["git"]) == _repository(package.git)
                    and entry["revision"] == package.revision
                )
            ]
            known = _known(package)
            if len(matched) != 1 or (
                known
                and matched[0]
                != {
                    "name": known.rsplit("/", 1)[-1],
                    "git": PINS[known][1],
                    "revision": PINS[known][2],
                }
            ):
                raise _installed_error("Installed package dependency differs from lock")
            name = matched[0]["name"]
            if name not in reached:
                reached.add(name)
                pending.append(transform / "dbt_packages" / name)
    if reached != {entry["name"] for entry in entries}:
        raise _installed_error("Installed package lies outside the declaration closure")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("transform", type=Path)
    parser.add_argument("--lock-only", action="store_true")
    arguments = parser.parse_args()
    try:
        if arguments.lock_only:
            validate_lock(arguments.transform.parent)
        else:
            validate_installed(arguments.transform)
    except (RefusalError, ProjectError) as error:
        refusal = as_refusal(
            error, PACKAGE_LOCK, code=codes.SYNC_PACKAGE_CONTENTS_UNPINNED
        )
        print(json.dumps(asdict(refusal.refusals[0])), file=sys.stderr)
        sys.exit(1)
