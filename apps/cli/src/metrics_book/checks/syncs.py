"""Refuse unsafe git export declarations without reading rows or secret values."""

import argparse
import json
import os
import re
import subprocess
import sys
from collections.abc import Callable, Mapping
from dataclasses import asdict, dataclass, replace
from pathlib import Path
from typing import Any

from metrics_book.assets import ASSETS
from metrics_book.checks.registry import Check, register
from metrics_book.checks.tools import words
from metrics_book.dbt_packages import read_declarations, validate_lock
from metrics_book.dbt_rules.projects import outermost_with
from metrics_book.dbt_rules.rules import model_layer
from metrics_book.definition_digest import definition_covered, definition_excluded
from metrics_book.output import codes
from metrics_book.output.publish_contract import PUBLISH_MATERIALIZATIONS
from metrics_book.output.refusal import RefusalError, refuse
from metrics_book.project import (
    Project,
    ProjectError,
    as_refusal,
    load_project,
    parse_yaml,
)
from metrics_book.project.codeowners import (
    CODEOWNERS_PATHS,
    WHEN_PRESENT,
    compare_ownership,
    git,
    read_ownership,
)
from metrics_book.project.domains import load_domains, tag_domains
from metrics_book.project.policy_tags import (
    PolicyTag,
    aml_tags,
    column_meta,
    load_policy_tags,
    mask_fits,
    meta_tags,
)
from metrics_book.project.sync_adapters import (
    ADAPTERS,
    SECRET_SUFFIXES,
    AdapterDescriptor,
    registered_adapter,
)
from metrics_book.project.syncs import (
    SyncDefinition,
    origin_problem,
    refuse_sync,
    safe_input,
)
from metrics_book.secrets import SecretsError, load_manifest
from metrics_book.secrets.manifest import SYNC_DESTINATION_NAME
from metrics_book.semantic_rules.aml import AmlBlock, AmlReadError, read_repo

PACKAGE_LOCK = "transform/package-lock.yml"
DBT_MANIFEST = "transform/target/manifest.json"


@dataclass(frozen=True)
class SyncField:
    dataset: str
    column: str
    field: str
    scalar_type: str
    restricted: bool
    # Every policy tag the column carries: those its own dbt meta declares,
    # and the AML field's `policy:` tags. Nothing is inherited: mb check
    # refuses a column whose lineage reaches a tag it does not declare.
    policy_tags: tuple[str, ...] = ()
    # Its tags whose mask cannot apply to the column, or that are undeclared.
    unfit: tuple[str, ...] = ()


def publish_materialization(warehouse_type: str) -> str | None:
    """The mart materialization a warehouse can publish; None means any."""
    name = "publish_materialization.json"
    try:
        declared = json.loads((ASSETS / name).read_text())
    except (OSError, ValueError, RecursionError) as error:
        raise refuse(
            codes.PROJECT_UNUSABLE,
            "The shipped publish contract must be a readable JSON object.",
            field=name,
            value=type(error).__name__,
            suggestion="Reinstall the pinned core with its shipped assets.",
        ) from None
    if not isinstance(declared, dict):
        raise refuse(
            codes.PROJECT_UNUSABLE,
            "The shipped publish contract must be a JSON object.",
            field=name,
            value=json.dumps(declared),
            suggestion="Reinstall the pinned core with its shipped assets.",
        )
    for warehouse, materialization in declared.items():
        if materialization not in PUBLISH_MATERIALIZATIONS:
            raise refuse(
                codes.PROJECT_UNUSABLE,
                "Publish materialization must be null, table, external or unsupported.",
                field=f"{name}.{warehouse}",
                value=json.dumps(materialization),
                suggestion="Reinstall the pinned core with its shipped assets.",
            )
    if declared.get(warehouse_type, "unsupported") == "unsupported":
        field, rule, suggestion = codes.SYNC_DELIVERY_REFUSALS[
            codes.SYNC_WAREHOUSE_UNSUPPORTED
        ]
        raise refuse(
            codes.SYNC_WAREHOUSE_UNSUPPORTED,
            rule,
            field=field,
            value=warehouse_type,
            suggestion=suggestion,
        )
    required = declared[warehouse_type]
    return required if isinstance(required, str) else None


def resolve_fields(project: Project, sync: SyncDefinition) -> tuple[SyncField, ...]:
    """Resolve physical columns to explicit fields in every containing dataset.

    This is offline eligibility, not proof of a successful retained publication
    or a Cerbos decision. The runtime must authorize every returned membership.
    """
    return field_resolver(project)(sync)


def field_resolver(
    project: Project,
) -> Callable[[SyncDefinition], tuple[SyncField, ...]]:
    """Share an unchanged manifest parse within this project's current command."""
    last: tuple[str, Any] | None = None

    def read_manifest(text: str) -> Any:
        nonlocal last
        if last is None or last[0] != text:
            last = None
            # Match read_text's original universal-newline behavior in the
            # parser while comparing the unnormalized file contents above.
            normalized = text.replace("\r\n", "\n").replace("\r", "\n")
            last = (text, parse_yaml(DBT_MANIFEST, normalized))
        return last[1]

    return lambda sync: _resolve_fields(project, sync, read_manifest)


def _resolve_fields(
    project: Project,
    sync: SyncDefinition,
    read_manifest: Callable[[str], Any],
) -> tuple[SyncField, ...]:
    """Each field with its declared tags, refused where its unmask is unusable."""
    resolved = declared_fields(project, sync, read_manifest)
    check_unmask(sync, resolved, load_policy_tags(project.root))
    return resolved


def declared_fields(
    project: Project,
    sync: SyncDefinition,
    read_manifest: Callable[[str], Any],
) -> tuple[SyncField, ...]:
    """Each field the sync sends with the tags its column declares, before
    check_unmask decides whether the sync may send it."""
    materialization = publish_materialization(project.stack.warehouse.type)
    schema_macro = "transform/macros/generate_schema_name.sql"
    for name, shipped, suggestion in (
        (
            schema_macro,
            "generate_schema_name.sql",
            "Restore the shipped schema macro before syncing.",
        ),
        (
            "transform/macros/json_values.sql",
            "json_values.sql",
            "Restore the shipped JSON macros before syncing.",
        ),
    ):
        macro = safe_input(project.root, name, optional=True)
        if (
            not macro.is_file()
            or macro.read_bytes() != (ASSETS / "project" / shipped).read_bytes()
        ):
            refuse_sync("model", name, suggestion)
    path = safe_input(project.root, DBT_MANIFEST)
    try:
        manifest = read_manifest(path.read_text(newline=""))
        expected = re.findall(
            r"{%\s*macro\s+(\w+)",
            (ASSETS / "project/generate_schema_name.sql").read_text(),
        )
        protected = [
            "adapter",
            "env_var",
            "exceptions",
            "modules",
            "namespace",
            "project_name",
            "target",
        ]
        if any(
            item["package_name"] in protected for item in manifest["macros"].values()
        ):
            refuse_sync(
                "model", schema_macro, "Rename packages that shadow the schema context."
            )
        macros = [
            (item["name"], item["package_name"], item["original_file_path"])
            for item in manifest["macros"].values()
            if (
                item["name"] in expected + protected
                and item["package_name"] == manifest["metadata"]["project_name"]
            )
            or item["name"].endswith(("marts_schema_name", "marts_database_name"))
        ]
        if sorted(macros) != sorted(
            (
                item,
                manifest["metadata"]["project_name"],
                "macros/generate_schema_name.sql",
            )
            for item in expected
        ):
            refuse_sync(
                "model",
                schema_macro,
                "Use only the shipped schema macros and macro path.",
            )
        nodes = manifest["nodes"]
        if not isinstance(nodes, dict) or not all(
            isinstance(item, dict) for item in nodes.values()
        ):
            raise TypeError("invalid nodes")
        node = nodes[sync.model]
        if not isinstance(node["meta"], dict):
            raise TypeError("invalid model metadata")
        for value in (node["name"], node.get("alias", node["name"])):
            if not isinstance(value, str):
                raise TypeError("invalid model name")
        for column in sync.columns:
            declared = node["columns"][column]
            if not isinstance(declared["meta"], dict) or not isinstance(
                declared["data_type"], str
            ):
                raise TypeError("invalid column")
        # Match generate_schema_name; physical schemas identify runs, not layers.
        if (
            node["resource_type"] != "model"
            or node["package_name"] != manifest["metadata"]["project_name"]
            or model_layer(node["fqn"]) != "marts"
            or node["config"]["contract"].get("enforced") is not True
        ):
            raise ProjectError(
                "syncs.yml: select a contracted materialized mart the warehouse "
                "can publish",
                field="model",
                value=sync.model,
                suggestion=(f"Use a contracted {materialization or 'table'} mart."),
            )
        if node["config"]["materialized"] != "table" or (
            materialization is not None
            and node["config"]["materialized"] != materialization
        ):
            # A sync's input is copied whole into every generation, never linked,
            # so its grants stay per inode (docs/specs/2026-12-09-ducklake-marts.md,
            # D11): a large incremental fact would be copied on every publish.
            built = node["config"]["materialized"]
            why = (
                "publish copies a synced mart whole into every generation, so it "
                "stays small"
                if built == "incremental"
                else "publish serves a sync only the tables it builds"
            )
            raise ProjectError(
                "syncs.yml: a sync reads a contracted materialized mart built as "
                f"a table, not {built!r}: {why}",
                field="model",
                value=sync.model,
                suggestion=(
                    f"Sync a small contracted {materialization or 'table'} mart "
                    "built over the fact, holding only the rows and columns the "
                    "sync sends."
                ),
            )
        for key in sync.primary_key:
            tests = {
                test.get("test_metadata", {}).get("name")
                for test in nodes.values()
                if test.get("resource_type") == "test"
                and isinstance(test.get("depends_on", {}).get("nodes", []), list)
                and sync.model in test.get("depends_on", {}).get("nodes", [])
                and test.get("test_metadata", {}).get("kwargs", {}).get("column_name")
                == key
                and test.get("config", {}).get("enabled", True) is True
                and test.get("config", {}).get("severity", "ERROR").upper() == "ERROR"
                and not test.get("config", {}).get("where")
            }
            if not {"unique", "not_null"} <= tests:
                raise ProjectError(
                    "syncs.yml: each key needs unfiltered unique and not_null tests",
                    field="primary_key",
                    value=key,
                    suggestion="Add unfiltered unique and not_null tests for the key.",
                )
    except (KeyError, TypeError, AttributeError) as error:
        raise as_refusal(error, DBT_MANIFEST) from None
    blocks = read_repo(project.root / "semantic")
    models = [
        block
        for block in blocks
        if block.kind == "model"
        and block.data_source_name == "serve"
        and block.table_name == f'"marts"."{node.get("alias", node["name"])}"'
    ]
    if len(models) != 1:
        refuse_sync("columns", len(models), "Expose exactly one serving model.")
    if len({block.name for block in blocks}) != len(blocks):
        refuse_sync(
            "semantic",
            len(blocks) - len({block.name for block in blocks}),
            "Use distinct semantic block names.",
        )
    model = models[0]
    project_domains = load_domains(project.root)

    def dataset_restricted(dataset: AmlBlock) -> bool:
        # A field is restricted when its dataset's declared domain is
        # (docs/specs/2026-11-29-access-by-domain.md, decision 6); a dataset
        # without one declared domain counts as restricted, as the api sends it.
        domains = tag_domains(dataset.tags)
        return len(domains) != 1 or (
            project_domains[domains[0]].restricted
            if domains[0] in project_domains
            else True
        )

    datasets = [
        block
        for block in blocks
        if block.kind == "dataset" and model.name in block.models
    ]
    if not datasets:
        refuse_sync("columns", len(datasets), "Add the model to a governed dataset.")
    policies = load_policy_tags(project.root)
    result: list[SyncField] = []
    for column in sync.columns:
        declared = node["columns"][column]
        metadata = (node["meta"], declared["meta"])
        if not any("pii" in meta for meta in metadata) or any(
            ("pii" in meta and type(meta["pii"]) is not bool)
            or (
                "sensitivity" in meta
                and meta["sensitivity"] not in ("public", "internal", "restricted")
            )
            for meta in metadata
        ):
            refuse_sync(
                "columns",
                "missing or inconsistent classification",
                "Declare dbt pii and sensitivity metadata.",
            )
        fields = [
            field
            for field in model.fields
            if field.kind == "dimension"
            and not field.hidden
            and field.definition == "{{ #SOURCE." + column + " }}"
        ]
        if len(fields) != 1:
            refuse_sync(
                "columns",
                len(fields),
                "Expose one visible direct dimension per column.",
            )
        field = fields[0]
        # Imported here: contracts loads DuckDB, whose worker threads would let a
        # signal bypass the atomic writer's mask in every command that loads checks.
        from metrics_book.dbt_rules.contracts import STRING_FAMILY

        types = {
            **dict.fromkeys(STRING_FAMILY, ("text", "text")),
            "integer": ("integer", "number"),
            "bigint": ("integer", "number"),
            "boolean": ("boolean", "truefalse"),
            "date": ("date", "date"),
            "timestamp with time zone": ("timestamp", "datetime"),
            "decimal": ("decimal", "number"),
        }
        data_type = declared["data_type"].lower()
        if re.fullmatch(r"(?:decimal|numeric)\([1-9][0-9]*,\s*[0-9]+\)", data_type):
            data_type = "decimal"
        scalar, semantic_type = types.get(data_type, (None, None))
        if scalar is None or field.type != semantic_type:
            refuse_sync(
                "columns",
                "unsupported or mismatched scalar type",
                "Use matching supported exact scalar types.",
            )
        restricted = any(
            meta.get("pii") is True or meta.get("sensitivity") == "restricted"
            for meta in metadata
        )
        tags = tuple(
            sorted(
                set(meta_tags(column_meta(declared), policies))
                | set(aml_tags(field.tags))
            )
        )
        unfit = tuple(
            tag
            for tag in tags
            if tag not in policies
            or mask_fits(policies[tag].mask, declared["data_type"]) is not True
        )
        result.extend(
            SyncField(
                dataset.name,
                column,
                f"{model.name}.{field.name}",
                scalar,
                restricted or dataset_restricted(dataset),
                tags,
                unfit,
            )
            for dataset in datasets
        )
    return tuple(result)


def check_unmask(
    sync: SyncDefinition,
    fields: tuple[SyncField, ...],
    policies: Mapping[str, PolicyTag],
) -> None:
    """Refuse an `unmask` the sync cannot use, and a field it cannot send.

    Spec decision 5: a tag under `unmask` is sent in the clear, after review
    and the account's Cerbos grant; every other tagged field is sent masked.
    A field whose tag is `deny`, or whose mask cannot apply to the column, has
    no masked form, so the sync is invalid unless it unmasks that tag.
    """
    field = f"syncs.{sync.name}.unmask"
    for tag in sync.unmask:
        if tag not in policies:
            raise refuse(
                codes.SYNC_UNMASK_UNDECLARED,
                "A sync unmasks only tags access/policy_tags.yml declares",
                field=field,
                value=tag,
                suggestion=f"Declare {tag} in access/policy_tags.yml, "
                "or remove it from unmask.",
            )
    carried = {tag for each in fields for tag in each.policy_tags}
    for tag in sync.unmask:
        if tag not in carried:
            raise refuse(
                codes.SYNC_UNMASK_UNUSED,
                "A sync unmasks only tags its columns carry",
                field=field,
                value=tag,
                suggestion=f"Remove {tag} from unmask: no column of this sync "
                "carries it.",
            )
    for each in fields:
        for tag in each.policy_tags:
            if tag in sync.unmask:
                continue
            if tag in each.unfit or policies[tag].mask == "deny":
                raise refuse(
                    codes.SYNC_FIELD_DENIED,
                    "A column whose tag denies it, or whose tag's mask cannot "
                    "apply to it, is sent only when the sync unmasks that tag",
                    field=f"syncs.{sync.name}.columns.{each.column}",
                    value=tag,
                    suggestion=f"Remove {each.column} from the sync's columns, "
                    f"or add {tag} to unmask and grant {sync.principal} "
                    "policy_tag unmask.",
                )
    # A masked key breaks the destination's upsert: hashed or nulled keys merge
    # the wrong rows or none, so a key is sent only in the clear.
    for each in fields:
        if each.column not in sync.primary_key:
            continue
        for tag in each.policy_tags:
            if tag not in sync.unmask:
                raise refuse(
                    codes.SYNC_KEY_MASKED,
                    "A primary key column is sent only in the clear: the "
                    "destination upserts on it",
                    field=f"syncs.{sync.name}.primary_key.{each.column}",
                    value=tag,
                    suggestion=f"Add {tag} to unmask and grant {sync.principal} "
                    "policy_tag unmask, or choose a primary key no policy tag "
                    "masks.",
                )


ORIGIN = "refs/remotes/origin/"


def _ownership(
    root: Path, syncs: tuple[SyncDefinition, ...], protected_base: str | None
) -> None:
    problem = "shallow repository"
    try:
        if git(root, "rev-parse", "--is-shallow-repository").strip() != b"false":
            raise ValueError(problem)
        problem = "invalid or self-referencing branch"
        current = git(root, "branch", "--show-current").decode().strip()
        if protected_base is None:
            reference = git(root, "symbolic-ref", ORIGIN + "HEAD").decode().strip()
            name = reference.removeprefix(ORIGIN)
        else:
            name = protected_base
            reference = ORIGIN + name
            upstream = (
                git(
                    root,
                    "for-each-ref",
                    "--format=%(upstream)",
                    "refs/heads/" + current,
                )
                .decode()
                .strip()
            )
            if not name or reference == upstream or upstream == "refs/heads/" + name:
                raise ValueError(problem)
        if git(root, "check-ref-format", "--branch", name).decode().strip() != name:
            raise ValueError(problem)
        if not reference.startswith(ORIGIN) or name == current:
            raise ValueError(problem)
        if git(root, "for-each-ref", "--format=%(symref)", reference).strip():
            raise ValueError(problem)
        base = git(root, "show-ref", "--verify", "--hash", reference).decode().strip()
        problem = "base is not an ancestor"
        git(root, "merge-base", "--is-ancestor", base, "HEAD")
    except (RefusalError, ValueError):
        raise refuse(
            codes.SYNC_REVIEW_UNVERIFIED,
            "A full checkout and protected ancestor branch are required",
            field="protected_base",
            value=problem,
            suggestion="Fetch full history; use origin's distinct ancestor branch.",
        ) from None
    try:
        for arguments in (
            ("diff", "--name-only", "HEAD", "--", *CODEOWNERS_PATHS),
            ("ls-files", "--others", "--", *CODEOWNERS_PATHS),
        ):
            if git(root, *arguments):
                raise refuse(
                    codes.SYNC_REVIEW_REQUIRED,
                    "Ownership changes require committed review",
                    field="CODEOWNERS",
                    value="changed",
                    suggestion="Commit ownership changes for data-owner review.",
                )
        trusted = frozenset(read_ownership(root, revision=base).owners_for("syncs.yml"))
        compare_ownership(root, base, "HEAD", trusted)
        for sync in syncs:
            if sync.owner.lower() not in trusted:
                raise refuse(
                    codes.SYNC_REVIEW_REQUIRED,
                    "The sync owner must be a protected-base data owner",
                    field="owner",
                    value=sync.owner,
                    suggestion="Use an owner from protected-base CODEOWNERS.",
                )
    except RefusalError as error:
        raise RefusalError(
            [replace(item, code=codes.SYNC_REVIEW_REQUIRED) for item in error.refusals]
        ) from None


def _package_lock_error(value: str) -> RefusalError:
    return refuse(
        codes.SYNC_PACKAGE_LOCK_UNTRACKED,
        "Sync packages require a current reviewed regular lock",
        field=PACKAGE_LOCK,
        value=value,
        suggestion=(
            f"Run git rm {PACKAGE_LOCK}; commit the deletion."
            if value == "unused"
            else (
                f"Replace {PACKAGE_LOCK} with a regular lock matching declared "
                "packages; commit for protected review."
            )
            if value == "symlink"
            else f"Remove any ignore rule for {PACKAGE_LOCK}; restore its reviewed "
            "Git pins or regenerate known pins with "
            "mb packages lock; "
            f"commit {PACKAGE_LOCK}."
        ),
    )


def check_root(
    root: Path,
    *,
    adapters: tuple[AdapterDescriptor, ...] = ADAPTERS,
    protected_base: str | None = None,
) -> list[dict[str, object]]:
    return _findings(
        root, adapters, lambda root, syncs: _ownership(root, syncs, protected_base)
    )


def check_build_root(
    root: Path, *, adapters: tuple[AdapterDescriptor, ...] = ADAPTERS
) -> list[dict[str, object]]:
    def ownership(root: Path, syncs: tuple[SyncDefinition, ...]) -> None:
        # A deployment build is already on the protected branch. Its immutable
        # first parent supplies the offline gate; API verification proves review.
        paths = (*CODEOWNERS_PATHS, PACKAGE_LOCK)
        dirty = git(root, "diff", "--name-only", "HEAD", "--", *paths)
        if PACKAGE_LOCK.encode() in dirty.splitlines():
            raise _package_lock_error("uncommitted")
        base = git(root, "rev-parse", "HEAD^1").decode().strip()
        trusted = frozenset(read_ownership(root, revision=base).owners_for("syncs.yml"))
        _, head = compare_ownership(root, base, "HEAD", trusted)
        # The build copies the folder on disk, which HEAD may not hold.
        head.require_data_owners(
            trusted,
            tuple(
                each
                for each in WHEN_PRESENT
                if os.path.lexists(root / each.removesuffix("/"))
            ),
        )
        if any(sync.owner.lower() not in trusted for sync in syncs):
            raise refuse(
                codes.SYNC_REVIEW_REQUIRED,
                "A protected data owner is required",
                field="owner",
                suggestion="Use a first-parent data owner.",
            )
        if dirty:
            raise refuse(
                codes.SYNC_REVIEW_REQUIRED,
                "Commit ownership before building",
                field="CODEOWNERS",
                suggestion="Commit for protected review.",
            )

    return _findings(root, adapters, ownership, "HEAD")


def check_catalog_root(root: Path) -> list[dict[str, object]]:
    # The build host checks ownership before building. This second pass uses the
    # built tree's freshly parsed manifest; review then binds these exact bytes.
    return _findings(root, ADAPTERS, None)


def _findings(
    root: Path,
    adapters: tuple[AdapterDescriptor, ...],
    ownership: Callable[[Path, tuple[SyncDefinition, ...]], None] | None,
    revision: str | None = None,
) -> list[dict[str, object]]:
    path = root / "syncs.yml"
    if not path.exists() and not path.is_symlink():
        if (root / "transform/dbt_project.yml").is_file():
            try:
                validate_lock(root)
            except (ProjectError, RefusalError) as error:
                return [
                    {"file": str(root / PACKAGE_LOCK), "line": 0, **asdict(item)}
                    for item in as_refusal(error).refusals
                ]
        return []
    code = codes.PROJECT_UNUSABLE
    field = "syncs.yml"
    try:
        project = load_project(root)
        if (not project.syncs or ownership is None) and (
            root / "transform/dbt_project.yml"
        ).is_file():
            validate_lock(root)
        if not project.syncs:
            return []
        if (root / "access/anonymous.yml").exists():
            raise ProjectError(
                "Anonymous projects cannot enable syncs",
                field="access/anonymous.yml",
                value="present",
                suggestion="Remove anonymous sample access before enabling syncs.",
            )
        if ownership is not None:
            tree = (
                git(root, "ls-tree", "-r", "--name-only", "-z", revision)
                if revision
                else git(root, "ls-files", "-z")
            )
            for tracked in map(os.fsdecode, tree.split(b"\0")):
                if definition_covered(tracked) and definition_excluded(tracked):
                    raise refuse(
                        codes.SYNC_REVIEW_UNVERIFIED,
                        "Generated definitions must not be tracked",
                        field="git",
                        value=tracked,
                        suggestion="Remove the generated definition from git.",
                    )
            declarations, _ = read_declarations(root / "transform")
            lock = PACKAGE_LOCK
            mode = git(root, "ls-files", "-s", "--", lock).split(b" ", 1)[0]
            needs_lock = bool(
                declarations.get("packages")
                or mode
                or (root / lock).exists()
                or (root / lock).is_symlink()
            )
            if needs_lock:
                argv = ["git", "check-ignore", "--no-index", lock]
                ignored = subprocess.run(
                    argv,
                    cwd=root,
                    stdin=subprocess.DEVNULL,
                    capture_output=True,
                    check=False,
                )
                if ignored.returncode not in (0, 1):
                    raise ProjectError(
                        "Cannot check package lock ignore rules", field=lock
                    )
                if ignored.returncode == 0:
                    raise _package_lock_error("ignored")
                if mode not in (b"100644", b"100755") or (root / lock).is_symlink():
                    raise _package_lock_error("untracked" if not mode else "symlink")
            ownership(root, project.syncs)
            if needs_lock:
                if not (root / lock).is_file():
                    raise _package_lock_error("not_regular")
                validate_lock(root)
        accounts = parse_yaml(
            "access/service_accounts.yml",
            (root / "access/service_accounts.yml").read_text(),
        )
        secrets = load_manifest(root)
        try:
            policies = [
                parse_yaml("policy", policy.read_text())
                for policy in sorted((root / "access/policies").rglob("*"))
                if policy.is_file() and policy.suffix in (".yaml", ".yml")
            ]
            rules = [
                rule
                for policy in policies
                if policy.get("resourcePolicy", {}).get("resource") == "sync"
                and policy["resourcePolicy"].get("version") == "default"
                for rule in policy["resourcePolicy"]["rules"]
            ]
            for rule in rules:
                if not isinstance(rule, dict) or any(
                    not isinstance(rule.get(key, []), list)
                    or not all(isinstance(value, str) for value in rule.get(key, []))
                    for key in ("roles", "actions")
                ):
                    raise TypeError("invalid policy rule")
                if "*" in rule.get("roles", []):
                    raise refuse(
                        codes.SYNC_INVALID,
                        "Sync policies require named roles",
                        field="access/policies.roles",
                        value="*",
                        suggestion="Name the dedicated sync account's narrow role.",
                    )
        except (KeyError, TypeError, AttributeError) as error:
            raise as_refusal(error, "access/policies") from None
        resolve = field_resolver(project)
        for sync in project.syncs:
            limits = sync.limits
            maximum = max(
                rows
                for rows in range(limits.max_requests + 1)
                if rows
                + max(
                    (limits.max_requests + 3) // 4,
                    limits.retry_requests,
                    min(limits.callback_rows, rows),
                )
                <= limits.max_requests
            )
            if limits.max_rows > maximum:
                raise refuse(
                    codes.SYNC_LIMIT_EXCEEDED,
                    "Every selected row and the callback replay reserve must fit",
                    field=f"syncs.{sync.name}.limits.max_rows",
                    value=limits.max_rows,
                    suggestion=f"Set max_rows to at most {maximum} for these limits.",
                )
            account = next(
                (item for item in accounts if item["name"] == sync.principal), None
            )
            if (
                account is None
                or sync.principal in ("admin", "agent_readonly", "report_preview")
                or set(account["roles"])
                & {"admin", "agent_readonly", "viewer", "no_permissions"}
            ):
                raise ProjectError(
                    "Each sync requires a dedicated narrowly scoped account",
                    field="principal",
                    value="missing or reserved account/role",
                    suggestion="Declare a dedicated account and narrow export role.",
                )
            if not any(
                policy.get("effect") == "EFFECT_ALLOW"
                and "send" in policy.get("actions", [])
                and set(account["roles"]) & set(policy.get("roles", []))
                for policy in rules
            ):
                refuse_sync(
                    "principal",
                    0,
                    "Add an explicit default sync send allow for the dedicated role.",
                )
            for name in sync.destination.secret_names:
                if not SYNC_DESTINATION_NAME.fullmatch(name):
                    refuse_sync(
                        "destination.secret_names",
                        name,
                        "Name a destination credential DESTINATION__<destination>__"
                        f"<{' or '.join(SECRET_SUFFIXES)}>, never a warehouse's.",
                    )
                secret = secrets.get(name)
                if (
                    secret is None
                    or secret.core
                    or secret.used_by != ("jobs",)
                    or not secret.required
                ):
                    refuse_sync(
                        "destination.secret_names",
                        "missing" if secret is None else ",".join(secret.used_by),
                        "Declare a required destination secret with used_by: [jobs].",
                    )
            field = "destination.origin"
            problem = origin_problem(sync.destination.origin)
            if problem is not None:
                code = codes.SYNC_DESTINATION_ADDRESS
                refuse_sync(
                    "destination.origin",
                    problem,
                    "Use a public HTTPS origin without credentials or URL suffixes.",
                )
            field = "columns"
            fields = resolve(sync)
            field = "destination.adapter"
            adapter = registered_adapter(sync.destination.adapter, adapters)
            if len(sync.primary_key) != adapter.key_columns or any(
                field.scalar_type not in dict(adapter.scalar_encodings)
                for field in fields
            ):
                code = codes.SYNC_NON_IDEMPOTENT
                refuse_sync(
                    "destination.adapter",
                    sync.destination.adapter,
                    "Install a reviewed adapter for these types and key.",
                )
    except (
        ProjectError,
        RefusalError,
        SecretsError,
        AmlReadError,
        OSError,
    ) as error:
        refusals = as_refusal(error, field, code=code).refusals
        return [{"file": str(path), "line": 0, **asdict(item)} for item in refusals]
    return []


def project_of(path: Path) -> Path | None:
    root = outermost_with("stack.yml", path.absolute())
    if root and (
        os.path.lexists(root / "syncs.yml")
        or (root / "transform/dbt_project.yml").is_file()
    ):
        return root
    return None


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--protected-base")
    parser.add_argument("paths", nargs="+", type=Path)
    arguments = parser.parse_args()
    roots = dict.fromkeys(
        root for path in arguments.paths if (root := project_of(path))
    )
    findings = [
        finding
        for root in roots
        for finding in check_root(root, protected_base=arguments.protected_base)
    ]
    for finding in findings:
        print(json.dumps(finding))
    return int(bool(findings))


register(
    Check(
        "sync_definitions",
        "syncs",
        words("{python} -m metrics_book.checks.syncs {files}"),
        lambda path: project_of(path) is not None,
        required=True,
    )
)

if __name__ == "__main__":
    sys.exit(main())
