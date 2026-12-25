"""Refuse writing agent roles; enforce the admin guard and anonymous sample boundary."""

import argparse
import json
import re
import sys
from collections.abc import Sequence
from dataclasses import asdict
from os.path import lexists
from pathlib import Path

from metrics_book.assets import ASSETS
from metrics_book.checks.files import is_test_fixture, project_root
from metrics_book.checks.planning import remembered
from metrics_book.checks.registry import Check, register
from metrics_book.checks.tools import words
from metrics_book.dbt_packages import pinned_lock
from metrics_book.demo_app import APP as DEMO_APP
from metrics_book.demo_app import SIGNING_SECRET as DEMO_APP_SECRET
from metrics_book.demo_app import WHOLE as DEMO_APP_FILES
from metrics_book.demo_app import demo_app_files, with_demo_app
from metrics_book.init import COPIED, FOLDERS, MODEL_READMES, access_files
from metrics_book.output import codes
from metrics_book.output.refusal import Refusal, RefusalError
from metrics_book.project import (
    DEFAULT_PALETTE,
    ProjectError,
    parse_yaml,
    refuse_retired_assignments,
    validate,
)
from metrics_book.project.domains import (
    GROUPS_FILE,
    groups_text,
    load_domains,
    model_path,
)
from metrics_book.project.inputs import PROJECT_FILES as PROJECT_FILES
from metrics_book.project.inputs import project_file_findings
from metrics_book.project.pages import COMPARISONS, PERIODS
from metrics_book.secrets.errors import SecretsError
from metrics_book.secrets.manifest import read_entries
from metrics_book.templates import TemplateError
from metrics_book.templates.dbt_files import template_packages_text
from metrics_book.templates.evaluator_exceptions import (
    FILE as EXCEPTIONS_FILE,
)
from metrics_book.templates.evaluator_exceptions import (
    KIND as EXCEPTIONS_KIND,
)
from metrics_book.templates.evaluator_exceptions import (
    merge_exceptions,
    source_rows,
)
from metrics_book.templates.fills import FILLS, add_fills, render_fills
from metrics_book.templates.library import Template, installed_templates
from metrics_book.templates.lock import read_lock, sha256
from metrics_book.templates.look import TILE_LABEL_FIX, load_look
from metrics_book.templates.policy_tags import TAGS, installed_tags
from metrics_book.templates.shell import SHELL, installed_shell
from metrics_book.templates.template_labels import (
    DOMAINS_BLOCK,
    LABELS_BLOCK,
    installed_block,
)
from metrics_book.verify.roles import writing_roles


def _readonly_findings(root: Path) -> list[dict[str, object]]:
    path = root / "access/service_accounts.yml"
    if not path.is_file():
        return []
    try:
        declarations = parse_yaml(str(path), path.read_text())
        validate("access/service_accounts.yml", declarations, "service_accounts")
    except (ProjectError, OSError) as error:
        return [
            dict(
                file=str(path),
                line=0,
                what=str(error),
                code="agent_readonly_config",
                field="service_accounts",
                value="unreadable",
                rule=str(error),
                suggestion="Fix access/service_accounts.yml.",
            )
        ]
    return [
        dict(
            file=str(path),
            line=0,
            what="agent_readonly may hold read-only roles only",
            code="agent_readonly_writing_role",
            field="roles",
            value=writing,
            rule="agent_readonly may hold read-only roles only",
            suggestion="Use ops_reader, viewer or <domain>_viewer roles.",
        )
        for account in declarations
        if account["name"] == "agent_readonly"
        and (writing := writing_roles(account["roles"]))
    ]


def _has_agent_readonly(path: Path) -> bool:
    home = project_root(path)
    return home is not None and (home / "access/service_accounts.yml").is_file()


def check_assignments_retired(root: Path) -> list[dict[str, object]]:
    try:
        refuse_retired_assignments(root)
    except RefusalError as error:
        return [
            {
                "file": str(root / "access/assignments.yml"),
                "line": 0,
                "what": error.refusals[0].rule,
                **asdict(error.refusals[0]),
            }
        ]
    return []


def _sample_shell(root: Path, templates: Sequence[Template]) -> bytes:
    """The shell.yml that mb init and mb templates install write, with the project's
    own default period and comparison. Each is a word of a fixed list, so the result
    is one of a few known files and never holds the project's own text."""
    text = (ASSETS / "project" / COPIED[SHELL]).read_text()
    path = root / SHELL
    if path.is_file() and not path.is_symlink():
        actual = path.read_bytes().decode(errors="replace")
        for kind, choices in (("period", PERIODS), ("compare", COMPARISONS)):
            setting = rf"kind: {kind}, default: (?:{'|'.join(choices)})\b"
            if own := re.search(setting, actual):
                text = re.sub(setting, own[0], text)
    return installed_shell(text, templates).encode()


def check_root(root: Path) -> list[dict[str, object]]:
    file_findings = project_file_findings(root)
    findings = [*file_findings, *_readonly_findings(root)]
    path = root / "access/anonymous.yml"
    if file_findings or not path.exists():
        return findings

    def refuse(
        code: str, field: str, value: object, rule: str, suggestion: str
    ) -> None:
        findings.append(
            dict(
                file=str(path),
                line=0,
                what=rule,
                code=code,
                field=field,
                value=value,
                rule=rule,
                suggestion=suggestion,
            )
        )

    try:
        document = parse_yaml(str(path), path.read_text())
        roles = document.get("roles") if isinstance(document, dict) else None
        if isinstance(roles, list) and any(role != "viewer" for role in roles):
            refuse(
                "anonymous_role_not_viewer",
                "roles",
                roles,
                "Anonymous access permits viewer only",
                "Use roles: [viewer].",
            )
        validate("access/anonymous.yml", document, "anonymous")
    except (ProjectError, OSError) as error:
        if not findings:
            refuse(
                "anonymous_schema",
                "access/anonymous.yml",
                None,
                str(error),
                "Use version: 1 and roles: [viewer].",
            )
    try:
        stack = (
            parse_yaml("stack.yml", (root / "stack.yml").read_text())
            if (root / "stack.yml").is_file()
            else {}
        )
        installed = read_lock(root)
        expected = {
            target: (ASSETS / "project" / source).read_bytes()
            for target, source in COPIED.items()
            if target.startswith("transform/")
        }
        expected.update({key: value.encode() for key, value in access_files().items()})
        expected.update({f"{folder}/.gitkeep": b"" for folder in FOLDERS})
        expected.update(
            {
                target: (ASSETS / "project" / source).read_bytes()
                for target, source in MODEL_READMES.items()
            }
        )
        expected["transform/dbt_project.yml"] = (
            (ASSETS / "project/transform_dbt_project.yml")
            .read_text()
            .replace("PROJECT_NAME", str(stack.get("name", "")))
            .encode()
        )
        library = {template.id: template for template in installed_templates()}
        templates = []
        fills: dict[str, list[str]] = {}
        for template_id, entry in installed.items():
            template = library.get(template_id)
            if (
                template is None
                or not template.sample
                or entry.version != template.version
            ):
                raise TemplateError("installed sample template and version required")
            if entry.sample_removed:
                refuse(
                    "anonymous_needs_sample_data",
                    "templates.lock.yml",
                    "sample_removed",
                    "Anonymous projects must hold the sample data",
                    "Reinstall the template or remove access/anonymous.yml.",
                )
            for registrations in (template.fills, template.sample_fills):
                fills = add_fills(
                    fills,
                    {key: [value] for key, value in registrations.items()},
                )
            templates.append(template)
        if fills:
            expected[FILLS] = render_fills(fills).encode()
        expected["transform/packages.yml"] = template_packages_text(
            expected["transform/packages.yml"].decode(),
            [package for template in templates for package in template.hub_packages],
        ).encode()
        expected["transform/package-lock.yml"] = pinned_lock(
            parse_yaml(
                "transform/packages.yml", expected["transform/packages.yml"].decode()
            )
        ).encode()
        for template in templates:
            for part in template.parts:
                if part.kind == EXCEPTIONS_KIND and part.source is not None:
                    expected[EXCEPTIONS_FILE] = merge_exceptions(
                        expected[EXCEPTIONS_FILE],
                        source_rows(template, part.source),
                        template,
                    )
        # Install appends in install order, the lock lists in its own: the same
        # rows in either order are the same seed. The header stays the first
        # line; only the rows after it compare without order.
        seed = root / EXCEPTIONS_FILE
        if seed.is_file():
            actual = seed.read_bytes()
            # An empty or undecodable seed has no header: the digest loop below
            # refuses it as changed rather than this comparison failing.
            actual_lines = actual.decode(errors="replace").splitlines()
            wanted_lines = expected[EXCEPTIONS_FILE].decode().splitlines()
            if (
                actual_lines
                and wanted_lines
                and actual_lines[0] == wanted_lines[0]
                and sorted(actual_lines[1:]) == sorted(wanted_lines[1:])
            ):
                expected[EXCEPTIONS_FILE] = actual
        for template in templates:
            package_lock = template.root / "transform/package-lock.yml"
            if package_lock.is_file():
                expected["transform/package-lock.yml"] = package_lock.read_bytes()
        expected[SHELL] = _sample_shell(root, templates)
        # The demo's one app, with an entry in the sidebar only while its file is there.
        expected.update(demo_app_files())
        if (root / f"apps/{DEMO_APP}.yml").is_file():
            expected[SHELL] = with_demo_app(expected[SHELL].decode()).encode()
        lacking = [each for each in DEMO_APP_FILES if not (root / each).is_file()]
        if len(lacking) < len(DEMO_APP_FILES):
            for relative in lacking:
                refuse(
                    "anonymous_not_sample_project",
                    relative,
                    "missing",
                    "The demo's app must be whole: its file, its action and both of "
                    "its policies",
                    "Restore the file as mb ships it, or remove the app, its sidebar "
                    "entry and its policies.",
                )
        for block in (LABELS_BLOCK, DOMAINS_BLOCK):
            expected[block.file] = installed_block(
                (ASSETS / "project" / COPIED[block.file]).read_bytes(), templates, block
            )
        if tags := installed_tags(templates):
            expected[TAGS] = tags
        digests = {key: sha256(value) for key, value in expected.items()}
        digests.update(
            {
                key: sha256(source.read_bytes())
                for template in templates
                for key, source in template.files().items()
            }
        )
        # The brand is the default or a template's own look, whole: stack.yml names
        # exactly that look, and only then are its files expected.
        looks = [look for template in templates if (look := load_look(template))]
        worn = next((look for look in looks if look.worn_by(stack)), None)
        if worn is not None:
            digests.update(
                {key: sha256(path.read_bytes()) for key, path in worn.files.items()}
            )
        # mb domains sync writes the dbt groups of the declared domains; the file
        # is the project's own only as that exact text.
        if declared := load_domains(root):
            digests[f"{model_path(root)}/{GROUPS_FILE}"] = sha256(
                groups_text(declared).encode()
            )
        for top in (
            "pipelines",
            "transform",
            "semantic",
            "access/policies",
            "jobs",
            "terms",
            "brand",
            "palettes",
            # What mb build reads into the catalog of pages the api serves.
            SHELL,
            "pages",
            "layouts",
            "styles.css",
            "blocks",
            "shell",
            "goals",
            "actions",
            "records",
            "connections",
            "apps",
            "handlers",
            "alerts",
            # The names, owners and descriptions the catalogs show.
            LABELS_BLOCK.file,
            DOMAINS_BLOCK.file,
            TAGS,
            # Neither mb init nor a template writes these, so any is an extra file.
            "conventions.yml",
            "syncs.yml",
            "access/apps.yml",
            "secrets",
        ):
            base = root / top
            for candidate in sorted([base, *base.rglob("*")]):
                if candidate.is_dir() and not candidate.is_symlink():
                    continue
                if not candidate.exists() and not candidate.is_symlink():
                    continue
                relative = candidate.relative_to(root).as_posix()
                if top == "secrets" and relative != "secrets/.gitkeep":
                    refuse(
                        "anonymous_paid_key",
                        relative,
                        "present",
                        "Anonymous projects must have no secret files",
                        "Remove secret files or remove access/anonymous.yml.",
                    )
                    continue
                if not candidate.is_symlink() and (
                    "__pycache__" in candidate.relative_to(root).parts
                    or ".DS_Store" in candidate.relative_to(root).parts
                    or any(
                        relative == output or relative.startswith(output + "/")
                        for output in (
                            "transform/target",
                            "transform/dbt_packages",
                            "transform/logs",
                            "semantic/.anfra",
                        )
                    )
                ):
                    continue
                # Never follow a link or read a file that could hold a secret value.
                digest = (
                    None
                    if candidate.is_symlink()
                    or candidate.name.startswith(".env")
                    or candidate.suffix == ".key"
                    else sha256(candidate.read_bytes())
                )
                if digest is None or digest != digests.get(relative):
                    refuse(
                        "anonymous_needs_sample_data"
                        if top == "pipelines"
                        else "anonymous_not_sample_project",
                        relative,
                        "extra" if relative not in digests else "changed",
                        "Anonymous project files must match the installed sample "
                        "template or mb init byte for byte"
                        + (
                            ", apart from the default period and comparison"
                            if relative == SHELL
                            else ""
                        ),
                        "Restore files from the installed template, remove extras, "
                        "or remove access/anonymous.yml.",
                    )
        if stack.get("warehouse") != {"type": "duckdb", "settings": {}}:
            refuse(
                "anonymous_not_sample_project",
                "warehouse",
                "nondefault",
                "Anonymous projects require mb init's DuckDB warehouse "
                "with empty settings",
                "Use warehouse: {type: duckdb, settings: {}} "
                "or remove access/anonymous.yml.",
            )
        for relative in worn.files if worn is not None else ():
            if not (root / relative).is_file():
                refuse(
                    "anonymous_not_sample_project",
                    relative,
                    "missing",
                    "The installed sample template's look must be whole",
                    "Run mb templates look ecommerce, or remove access/anonymous.yml.",
                )
        if worn is None and stack.get("brand", {}) != {}:
            refuse(
                "anonymous_not_sample_project",
                "brand",
                "nondefault",
                "Anonymous projects require the default brand "
                "or the installed sample template's exact look",
                (
                    TILE_LABEL_FIX.format(template="ecommerce").removesuffix(".")
                    + ", or remove access/anonymous.yml."
                    if any(look.differs_only_in_tile_label(stack) for look in looks)
                    else "Run mb brand reset, then mb templates look ecommerce "
                    "for the sample's look, or remove access/anonymous.yml."
                ),
            )
        if worn is None and stack.get("palette", DEFAULT_PALETTE) != DEFAULT_PALETTE:
            refuse(
                "anonymous_not_sample_project",
                "palette",
                "nondefault",
                "Anonymous projects require the default palette "
                "or the installed sample template's exact look",
                "Remove palette from stack.yml or remove access/anonymous.yml.",
            )
        if "search" in stack:
            refuse(
                "anonymous_not_sample_project",
                "search",
                "present",
                "Anonymous projects must declare no search provider",
                "Remove search from stack.yml or remove access/anonymous.yml.",
            )
        if "ask_in_search" in stack:
            refuse(
                "anonymous_not_sample_project",
                "ask_in_search",
                "present",
                "Anonymous projects must not turn Ask AI in search on",
                "Remove ask_in_search from stack.yml or remove access/anonymous.yml.",
            )
    except (ProjectError, TemplateError, OSError, ValueError) as error:
        refuse(
            "anonymous_not_sample_project",
            "project",
            type(error).__name__,
            "The sample project must be readable and match "
            "the installed sample template and version",
            "Restore the project files and templates.lock.yml from git.",
        )
    secrets = root / "secrets.yml"
    if secrets.is_file():
        try:
            names = [entry.name for entry in read_entries(secrets)]
        except (SecretsError, OSError) as error:
            refuse(
                "anonymous_schema",
                "secrets.yml",
                None,
                str(error),
                "Fix the secrets manifest.",
            )
            return findings
        # What signs the calls to the demo's own app pays for nothing.
        if (root / f"apps/{DEMO_APP}.yml").is_file():
            names = [name for name in names if name != DEMO_APP_SECRET]
        # A name cannot prove a provider is free. Demo projects declare no other keys.
        if names:
            refuse(
                "anonymous_paid_key",
                "secrets.yml",
                sorted(names),
                "Anonymous projects must declare no project secret keys",
                "Remove project keys or remove access/anonymous.yml.",
            )
    return findings


def require_sample_project(root: Path) -> str:
    findings = check_root(root)
    if findings:
        raise RefusalError(
            [
                Refusal(
                    str(f["code"]),
                    str(f["field"]),
                    str(f["value"])
                    if f["code"] == codes.PROJECT_INPUT_TYPE
                    else json.dumps(f["value"]),
                    str(f["rule"]),
                    str(f["suggestion"]),
                )
                for f in findings
            ]
        )
    return (
        (root / "access/anonymous.yml").read_text()
        if (root / "access/anonymous.yml").is_file()
        else ""
    )


def _reserved_role(
    value: object, field: str = "", *, reserved: str = "no_permissions"
) -> bool:
    if isinstance(value, list):
        return any(_reserved_role(child, field, reserved=reserved) for child in value)
    if isinstance(value, dict):
        return any(
            (field == "definitions" and key == "name" and child == reserved)
            or _reserved_role(child, key, reserved=reserved)
            for key, child in value.items()
        )
    return (
        field in {"roles", "parentRoles", "audience", "role", "derivedRoles"}
        and value == reserved
    )


ASK_POLICY = """\
apiVersion: api.cerbos.dev/v1
resourcePolicy:
  resource: ask_in_search
  version: default
  rules:
    - actions: [use]
      effect: EFFECT_ALLOW
      roles: [admin]
      condition:
        match:
          expr: P.attr.principal_kind == "person"
"""


def _ask_policy_findings(root: Path) -> list[dict[str, object]]:
    """Ask AI turned on with no policy that lets anyone use it."""
    try:
        stack = parse_yaml(str(root / "stack.yml"), (root / "stack.yml").read_text())
        if not isinstance(stack, dict) or "ask_in_search" not in stack:
            return []
        for path in sorted((root / "access/policies").rglob("*")):
            if not path.is_file() or path.suffix not in (".yaml", ".yml", ".json"):
                continue
            document = parse_yaml(str(path), path.read_text())
            policy = document.get("resourcePolicy") if document else None
            if (
                isinstance(policy, dict)
                and policy.get("resource") == "ask_in_search"
                and any(
                    isinstance(rule, dict)
                    and rule.get("effect") == "EFFECT_ALLOW"
                    and "use" in (rule.get("actions") or [])
                    for rule in policy.get("rules") or []
                )
            ):
                return []
    except (ProjectError, OSError, ValueError, RecursionError):
        # The checks of the files themselves say what is wrong with them.
        return []
    rule = "Ask AI in search is on, and no policy lets anyone use it"
    return [
        dict(
            file=str(root / "stack.yml"),
            line=0,
            what=rule,
            code="access_ask_policy",
            field="ask_in_search",
            value="no policy",
            rule=rule,
            suggestion=(
                "Add access/policies/ask_in_search.yaml, with the roles that "
                "may ask:\n" + ASK_POLICY
            ),
        )
    ]


def check_admin_guard(root: Path) -> list[dict[str, object]]:
    policies = root / "access/policies"
    admin_policies = []
    problem = "Require one default admin policy granting manage_access only to admin"
    try:
        if (root / "access").is_symlink() or policies.is_symlink():
            raise ProjectError("Policy symlinks cannot prove the admin guard")
        paths = [
            *sorted(policies.rglob("*")),
            root / "access/service_accounts.yml",
            root / "access/anonymous.yml",
            *sorted((root / "semantic/apps").rglob("_meta.yaml")),
        ]
        for path in paths:
            if any(
                parent.is_symlink()
                for parent in (path, *path.parents)
                if parent.is_relative_to(root)
            ) or any(
                part.startswith(".") or part == "testdata"
                for part in path.relative_to(root).parts
            ):
                raise ProjectError("Policy layout cannot prove the admin guard")
            if not path.is_file() or path.suffix not in (".yaml", ".yml", ".json"):
                continue
            document = parse_yaml(str(path), path.read_text())
            core_name = (
                path.name == "service_accounts.yml"
                and isinstance(document, list)
                and any(
                    isinstance(account, dict) and account.get("name") == "alerts"
                    for account in document
                )
            )
            core_role = (
                _reserved_role(document, reserved="alerts")
                if not path.is_relative_to(policies)
                else (
                    isinstance(document, dict)
                    and _reserved_role(
                        document.get("derivedRoles", {}), reserved="alerts"
                    )
                )
            )
            if core_name or core_role:
                return [
                    dict(
                        file=str(path),
                        line=0,
                        code="access.role_reserved",
                        field="roles" if not core_name else "service_accounts",
                        value="alerts",
                        rule="alerts is reserved for the core follow-up writer",
                        suggestion=(
                            "Use a project name such as metric_notifications "
                            "and read-only roles such as viewer."
                        ),
                    )
                ]
            if _reserved_role(document):
                return [
                    dict(
                        file=str(path),
                        line=0,
                        code="access.role_reserved",
                        field="roles",
                        value="no_permissions",
                        rule="no_permissions is reserved",
                        suggestion="Use a project role such as viewer.",
                    )
                ]
            if not path.is_relative_to(policies):
                continue
            if not isinstance(document, dict) or set(document) - {
                "apiVersion",
                "description",
                "metadata",
                "resourcePolicy",
                "derivedRoles",
                "exportVariables",
                "exportConstants",
            }:
                raise ProjectError("Policy form cannot prove the admin guard")
            policy = document.get("resourcePolicy")
            if policy is None:
                continue
            resource = policy.get("resource") if isinstance(policy, dict) else None
            if not isinstance(resource, str) or any(c in resource for c in "*?["):
                raise ProjectError("Resource patterns cannot prove the admin guard")
            if resource != "admin":
                continue
            admin_policies.append(policy)
        if len(admin_policies) != 1:
            raise ProjectError(problem)
        policy = admin_policies[0]
        if (
            set(policy) - {"resource", "version", "rules"}
            or policy.get("version") != "default"
        ):
            raise ProjectError(problem)
        rules = policy.get("rules")
        if not isinstance(rules, list):
            raise ProjectError(problem)
        grants = 0
        for rule in rules:
            if not isinstance(rule, dict) or "derivedRoles" in rule:
                raise ProjectError(problem)
            actions = rule.get("actions")
            if not isinstance(actions, list) or not all(
                isinstance(action, str) and not any(c in action for c in "*?[")
                for action in actions
            ):
                raise ProjectError(problem)
            if "manage_access" not in actions:
                continue
            if (
                set(rule) - {"actions", "effect", "roles", "name"}
                or rule.get("effect") != "EFFECT_ALLOW"
                or rule.get("roles") != ["admin"]
            ):
                raise ProjectError(problem)
            grants += 1
        if grants != 1:
            raise ProjectError(problem)
    except (ProjectError, OSError, ValueError, RecursionError) as error:
        return [
            dict(
                file=str(policies),
                line=0,
                what=str(error),
                code="access_admin_guard",
                field="access/policies",
                value="unproved",
                rule=problem,
                suggestion=(
                    "Keep one unscoped default admin policy with an unconditional "
                    "manage_access allow for roles: [admin]; "
                    "remove overlays and wildcard actions."
                ),
            )
        ]
    return _ask_policy_findings(root)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--admin-guard", action="store_true")
    parser.add_argument("--database-project", action="store_true")
    parser.add_argument("paths", nargs="*", type=Path, default=[Path.cwd()])
    roots = set()
    arguments = parser.parse_args()
    for path in arguments.paths:
        if is_test_fixture(path):
            continue
        for parent in (path.absolute(), *path.absolute().parents):
            if lexists(parent / "stack.yml"):
                roots.add(parent.resolve())
                break
    check = (
        check_assignments_retired
        if arguments.database_project
        else check_admin_guard
        if arguments.admin_guard
        else check_root
    )
    findings = [finding for root in sorted(roots) for finding in check(root)]
    for finding in findings:
        print(json.dumps(finding))
    return int(bool(findings))


register(
    Check(
        "assignments_retired",
        "access",
        words("{python} -m metrics_book.checks.access --database-project {files}"),
        lambda path: project_root(path) is not None,
        required=True,
    )
)
register(
    Check(
        "access_admin_guard",
        "access",
        words("{python} -m metrics_book.checks.access --admin-guard {files}"),
        lambda path: project_root(path) is not None,
        required=True,
    )
)


@remembered
def _opens_anonymous_check(home: Path) -> bool:
    """Whether home is a project the anonymous access check reads: one that
    declares anonymous access, or whose project files do not read."""
    return lexists(home / "stack.yml") and (
        lexists(home / "access/anonymous.yml") or bool(project_file_findings(home))
    )


register(
    Check(
        "anonymous_access",
        "access",
        words("{python} -m metrics_book.checks.access {files}"),
        lambda path: (
            not is_test_fixture(path)
            and any(
                _opens_anonymous_check(home)
                for home in (path.absolute(), *path.absolute().parents)
            )
        ),
        required=True,
    )
)
register(
    Check(
        "agent_readonly_access",
        "access",
        words("{python} -m metrics_book.checks.access {files}"),
        _has_agent_readonly,
        required=True,
    )
)
if __name__ == "__main__":
    sys.exit(main())
