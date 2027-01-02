"""apps/<name>.yml: the project's apps with their own backend, and what each one
declares (docs/specs/2026-12-23-apps-and-their-contracts.md).

`load_app_files` reads and validates every file; `app_file_problems` names what a
schema cannot see: names that do not exist, an origin that cannot be framed
safely and a permission given too widely. `mb check` prints every problem and
`mb build` refuses to compile the catalog with an error among them.

access/apps.yml is something else: the project's own frontends that sign people
in with OAuth (metrics_book.project.apps)."""

import re
from collections.abc import Collection, Iterator, Mapping, Sequence
from dataclasses import dataclass, field
from difflib import get_close_matches
from pathlib import Path
from typing import Any, Final

from metrics_book.output import codes
from metrics_book.project import ProjectError, parse_yaml, validate
from metrics_book.project.action_policies import (
    ALLOW,
    DENY,
    TESTS,
    action_policy_files,
    read_action_policy,
    tested_answers,
)
from metrics_book.project.action_policies import (
    FOLDER as ACTION_POLICIES,
)
from metrics_book.project.apps import FILE as FRONTENDS_FILE
from metrics_book.project.apps import bare_origin
from metrics_book.project.goals import _team_roles
from metrics_book.project.inputs import definition_inputs
from metrics_book.project.pages import load_shell, menu_entries
from metrics_book.project.parts import EVERYONE_ROLE, FRONT_SCREENS, app_screen
from metrics_book.project.policy_tags import (
    dbt_columns,
    load_policy_tags,
    meta_declassify,
    meta_tags,
)
from metrics_book.project.syncs import origin_problem, safe_input
from metrics_book.semantic_rules.aml import AmlBlock
from metrics_book.semantic_rules.tagged_fields import TaggedFields

FOLDER: Final = "apps"
HANDLERS: Final = "handlers"
ANONYMOUS: Final = "access/anonymous.yml"
SCHEMA: Final = "app"
NAME: Final = re.compile(r"[a-z][a-z0-9]*(?:_[a-z0-9]+)*")
CONTRACTS: Final = ("trial-1",)
"""The contracts this core serves, newest last."""
# The entry of shell.yml that is a screen of the core's own.
GOALS: Final = "goals"
# A feed loads into raw_<app>, and raw_records holds the published records.
CORE_NAMES: Final = {
    GOALS: "the core's own screen",
    "records": "the core's published records",
    "feed_tables": "the core's step that makes the feeds' tables",
}
# Words of a column's name that say it holds personal data.
PERSONAL_WORDS: Final = frozenset({"email", "phone", "address", "name"})
# The contracts whose entries each name a permission of the app.
WITH_PERMISSION: Final = (
    "screens",
    "opens",
    "operations",
    "reads",
    "provides",
    "views",
)
# What Cerbos is told of an app's permission, also where its own policy is asked
# (apps/api/src/services/apps.ts).
PERMISSION_ATTRIBUTES: Final = frozenset(
    {"app", "permission", "roles", "writes", "sensitive"}
)
# Of a person, what only the press of an action says.
NOT_SAID: Final = frozenset({"email", "via", "asked_via"})


@dataclass(frozen=True)
class AppFile:
    name: str
    path: Path
    document: Mapping[str, Any]
    source: str = field(repr=False)

    def holders(self, permission: str) -> tuple[str, ...]:
        """The roles that hold a permission; nobody when it names none."""
        return tuple(self.document["permissions"][permission].get("roles", ()))


@dataclass(frozen=True)
class AppFileProblem:
    path: Path
    where: tuple[str | int, ...]
    code: str
    value: str | None
    rule: str
    suggestion: str
    severity: str = "error"

    @property
    def field(self) -> str:
        shown = ""
        for part in self.where:
            shown += f"[{part}]" if isinstance(part, int) else f".{part}"
        return shown.removeprefix(".")


def folded(name: str) -> str:
    """A name as secrets are named: upper case, with every separator one `_`."""
    return re.sub(r"[^A-Z0-9]+", "_", name.upper())


def read_app_files(root: Path) -> Iterator[tuple[str, Path, str]]:
    """Each file's name, path and text, before its YAML is read."""
    for path in sorted(definition_inputs(root, FOLDER)):
        relative = path.relative_to(root).as_posix()
        safe_input(root, relative)
        if not NAME.fullmatch(path.stem):
            raise ProjectError(
                f"{relative}: an app is named in snake_case, like purchasing.yml",
                field=relative,
                value=path.stem,
                suggestion=f"Rename the file to match {NAME.pattern}.yml.",
            )
        yield path.stem, path, path.read_text(newline="")


def load_app_files(root: Path) -> tuple[AppFile, ...]:
    """Every app the project declares, by name; () when it has no apps/."""
    found = []
    for name, path, source in read_app_files(root):
        relative = path.relative_to(root).as_posix()
        document = parse_yaml(relative, source)
        validate(relative, document, SCHEMA)
        found.append(AppFile(name, path, document, source))
    return tuple(found)


def field_tags(root: Path, tags: set[str], blocks: Sequence[AmlBlock]) -> TaggedFields:
    """The tags of the semantic fields, as an app's file and its views on a
    page are held to them."""
    return TaggedFields(
        tags,
        dbt_columns(root)[0] if tags else (),
        blocks,
        lambda column: (
            set(meta_tags(column.meta, tags)) & tags - set(meta_declassify(column.meta))
        ),
    )


def compiled_app(app: AppFile) -> dict[str, Any]:
    """The app as the page catalog carries it: the file, with a role list written
    out for every permission, so a missing one reads as nobody."""
    permissions = {
        name: {**entry, "roles": list(entry.get("roles", ()))}
        for name, entry in app.document["permissions"].items()
    }
    return {
        "name": app.name,
        **app.document,
        "contract": str(app.document["contract"]),
        "permissions": permissions,
    }


def app_file_problems(
    root: Path, apps: Sequence[AppFile], blocks: Sequence[AmlBlock]
) -> list[AppFileProblem]:
    """Everything the declarations and shell.yml's app entries get wrong."""
    found = [*_shell_problems(root, apps), *_part_problems(root, apps)]
    if not apps:
        return found
    taken = _taken_names(root)
    project = _Known(root, blocks)
    frontends = _frontend_origins(root)
    origins: dict[str, str] = {}
    accounts: dict[str, str] = {}
    for app in apps:
        found += _name_problems(app, apps, taken)
        found += _contract_problems(app)
        found += _origin_problems(app, origins, frontends)
        found += _account_problems(app, project.accounts, accounts)
        found += _permission_problems(app, project.roles)
        found += _guest_problems(root, app)
        found += _policy_problems(root, app)
        found += _reference_problems(app, project)
        found += _link_problems(app, apps)
        found += _field_problems(app, project)
        found += _view_problems(app)
        found += _read_problems(app, project)
        found += _feed_problems(app, project)
    return found


def feed_type_problems(
    app: AppFile, before: Mapping[str, Any]
) -> Iterator[AppFileProblem]:
    """Each feed column whose type differs from the file at the branch's base."""
    for name, feed in app.document.get("feeds", {}).items():
        earlier = _entry(_entry(before, "feeds"), name)
        for column, spec in feed["columns"].items():
            old = _entry(_entry(earlier, "columns"), column).get("type")
            if isinstance(old, str) and old != spec["type"]:
                yield AppFileProblem(
                    app.path,
                    ("feeds", name, "columns", column, "type"),
                    codes.APPS_FEED_TYPE_CHANGED,
                    spec["type"],
                    f"A feed column keeps its type, since the rows already loaded "
                    f"have it; {column} is {old} on the base branch",
                    f"Keep {column} as {old} and add a column such as "
                    f"{column}_{spec['type']}",
                )


def _entry(value: object, key: str) -> Mapping[str, Any]:
    inner = value.get(key) if isinstance(value, Mapping) else None
    return inner if isinstance(inner, Mapping) else {}


def _near(value: str, choices: Collection[str]) -> str | None:
    return next(iter(get_close_matches(value, sorted(choices), n=1, cutoff=0)), None)


class _Known:
    """What the project declares, by the names an app file may use."""

    def __init__(self, root: Path, blocks: Sequence[AmlBlock]) -> None:
        self.actions = _stems(root, "actions")
        self.records = _stems(root, "records")
        self.pages = {
            path.relative_to(root / "pages").with_suffix("").as_posix()
            for path in definition_inputs(root, "pages")
        }
        self.accounts = {
            str(entry["name"])
            for entry in _entries(root, "access/service_accounts.yml")
            if isinstance(entry, Mapping) and "name" in entry
        }
        self.roles = named_roles(root)
        secrets = _entries(root, "secrets.yml")
        self.secrets = {
            str(entry["name"])
            for entry in secrets
            if isinstance(entry, Mapping) and "name" in entry
        }
        self.dimensions = {
            f"{block.name}.{each.name}": each
            for block in blocks
            for each in block.fields
            if each.kind == "dimension"
        }
        self.keys = {name for name, each in self.dimensions.items() if each.primary_key}
        self.metrics: dict[str, set[str]] = {}
        for block in blocks:
            for each in block.fields:
                if block.kind == "dataset" and each.kind == "metric":
                    self.metrics.setdefault(each.name, set()).add(block.name)
        # The models each dataset holds, whose fields its metrics can be split by.
        self.datasets = {
            block.name: {*block.models, block.name}
            for block in blocks
            if block.kind == "dataset"
        }
        self.tags = set(load_policy_tags(root))
        self.tagged = field_tags(root, self.tags, blocks)

    def metric_names(self) -> set[str]:
        return {
            *self.metrics,
            *(
                f"{dataset}.{name}"
                for name, all_ in self.metrics.items()
                for dataset in all_
            ),
        }


def _stems(root: Path, folder: str) -> set[str]:
    return {path.stem for path in definition_inputs(root, folder)}


def _entries(root: Path, relative: str) -> list[Any]:
    path = root / relative
    if not path.is_file():
        return []
    document = parse_yaml(relative, path.read_text(newline=""))
    return document if isinstance(document, list) else []


def named_roles(root: Path) -> set[str]:
    """Every role the project's files name: its policies, the shell's teams, the
    pages' audiences, its actions and its service accounts."""
    roles = {"admin", EVERYONE_ROLE, *_team_roles(root)}

    def collect(value: object) -> None:
        if isinstance(value, list):
            roles.update(role for role in value if isinstance(role, str))

    for folder, key in (("pages", "audience"), ("actions", "roles")):
        for path in definition_inputs(root, folder):
            document = parse_yaml(path.relative_to(root).as_posix(), path.read_text())
            if isinstance(document, Mapping):
                collect(document.get(key))
    for account in _entries(root, "access/service_accounts.yml"):
        if isinstance(account, Mapping):
            collect(account.get("roles"))
    return roles


def _frontends(root: Path) -> list[dict[str, Any]]:
    path = root / FRONTENDS_FILE
    if not path.is_file():
        return []
    document = parse_yaml(FRONTENDS_FILE, path.read_text(newline=""))
    validate(FRONTENDS_FILE, document, "apps")
    found: list[dict[str, Any]] = document["apps"]
    return found


def _frontend_origins(root: Path) -> dict[str, str]:
    """Each origin a frontend calls from or returns to, with the frontend's name."""
    return {
        origin: each["name"]
        for each in _frontends(root)
        for url in (*each.get("origins", ()), *each["redirect_uris"])
        if (origin := bare_origin(url))
    }


def _taken_names(root: Path) -> list[tuple[str, str]]:
    """Every name an app may not take, with what holds it."""
    taken = list(CORE_NAMES.items())
    taken += [
        (each["name"], f"a frontend in {FRONTENDS_FILE}") for each in _frontends(root)
    ]
    taken += [
        (name, f"the connection connections/{name}.yml")
        for name in sorted(_stems(root, "connections"))
    ]
    taken += [
        (path.parent.name, f"the pipeline pipelines/{path.parent.name}/")
        for path in sorted((root / "pipelines").glob("*/__init__.py"))
    ]
    return taken


def _name_problems(
    app: AppFile, apps: Sequence[AppFile], taken: Sequence[tuple[str, str]]
) -> Iterator[AppFileProblem]:
    others = [
        (other.name, f"the app apps/{other.name}.yml")
        for other in apps
        if other is not app
    ]
    for name, holder in (*taken, *others):
        if folded(name) == folded(app.name):
            yield AppFileProblem(
                app.path,
                (),
                codes.APPS_NAME_TAKEN,
                app.name,
                f"An app shares its name with nothing else, and {name} is {holder}: "
                "the two would share the names of secrets, tables or addresses",
                f"Rename the file, like apps/{app.name}_app.yml",
            )
            return


def _contract_problems(app: AppFile) -> Iterator[AppFileProblem]:
    contract = str(app.document["contract"])
    if contract not in CONTRACTS:
        yield AppFileProblem(
            app.path,
            ("contract",),
            codes.APPS_CONTRACT_NEWER,
            contract,
            "An app is written for a contract this core serves: "
            + ", ".join(CONTRACTS),
            f"Use contract: {CONTRACTS[-1]}, or upgrade the core to a version that "
            "serves the newer one",
        )


def _origin_problems(
    app: AppFile, seen: dict[str, str], frontends: Mapping[str, str]
) -> Iterator[AppFileProblem]:
    origin = str(app.document["origin"])
    bare = bare_origin(origin)
    example = f"https://{app.name.replace('_', '-')}.example.com"

    def problem(code: str, rule: str, suggestion: str) -> AppFileProblem:
        return AppFileProblem(
            app.path, ("origin",), code, _without_login(origin), rule, suggestion
        )

    if not origin.startswith("https://"):
        yield problem(
            codes.APPS_ORIGIN_NOT_HTTPS,
            "An app's origin is https: a person's token is sent to it",
            example if bare is None else f"https://{bare.split('://', 1)[1]}",
        )
    elif bare != origin:
        yield problem(
            codes.APPS_ORIGIN_NOT_BARE,
            "An app has one exact origin, as a browser sends it: https and a "
            "lowercase host, with no user name, default port, path, query, "
            "fragment or trailing slash",
            bare or example,
        )
    elif reason := origin_problem(origin):
        yield problem(
            codes.APPS_ORIGIN_INVALID,
            f"An app's origin is a public host name on the default port ({reason})",
            example,
        )
    elif origin in seen:
        yield problem(
            codes.APPS_ORIGIN_SHARED,
            f"Each app has an origin of its own, and apps/{seen[origin]}.yml has "
            "this one: a browser cannot keep two apps on one origin apart",
            f"Serve this app from a host of its own, like {example}",
        )
    elif origin in frontends:
        yield problem(
            codes.APPS_ORIGIN_SHARED,
            f"An app has an origin of its own, and the frontend {frontends[origin]} in "
            f"{FRONTENDS_FILE} has this one: a browser would let each read what "
            "the other holds",
            f"Serve this app from a host of its own, like {example}",
        )
    else:
        seen[origin] = app.name


def _without_login(origin: str) -> str:
    """An origin as a refusal may print it: a user name or password may be real."""
    return re.sub(r"//[^/?#]*@", "//<login>@", origin)


def _account_problems(
    app: AppFile, accounts: Collection[str], serves: dict[str, str]
) -> Iterator[AppFileProblem]:
    account = app.document.get("service_account")
    if account is None:
        return
    if account not in accounts:
        yield _unknown(
            app,
            ("service_account",),
            codes.APPS_UNKNOWN_SERVICE_ACCOUNT,
            account,
            accounts,
            "an account in access/service_accounts.yml",
        )
    elif account in serves:
        yield AppFileProblem(
            app.path,
            ("service_account",),
            codes.APPS_SERVICE_ACCOUNT_SHARED,
            account,
            f"A service account serves one app, and apps/{serves[account]}.yml "
            "has this one",
            f"Declare an account for this app alone, like {app.name}_app",
        )
    serves.setdefault(account, app.name)


def _permission_problems(
    app: AppFile, known: Collection[str]
) -> Iterator[AppFileProblem]:
    for name, entry in app.document["permissions"].items():
        where = ("permissions", name)
        roles = app.holders(name)
        if entry.get("sensitive") is True and EVERYONE_ROLE in roles:
            kept = [role for role in roles if role != EVERYONE_ROLE]
            yield AppFileProblem(
                app.path,
                (*where, "roles"),
                codes.APPS_SENSITIVE_FOR_EVERYONE,
                EVERYONE_ROLE,
                f"A sensitive permission is not held by {EVERYONE_ROLE}, the role "
                "everyone has",
                f"roles: [{', '.join(kept)}]"
                if kept
                else "Name the roles that need it, or remove sensitive: true",
            )
        if not roles:
            yield AppFileProblem(
                app.path,
                where,
                codes.APPS_PERMISSION_UNHELD,
                name,
                "No role holds this permission, so nobody does, admin included",
                "Add the roles that hold it, like roles: [admin]",
                "warning",
            )
        for index, role in enumerate(roles):
            near = get_close_matches(role, sorted(known), n=1, cutoff=0.8)
            if role not in known and near:
                yield AppFileProblem(
                    app.path,
                    (*where, "roles", index),
                    codes.APPS_UNKNOWN_ROLE,
                    role,
                    "No policy, page, team, action or service account of the "
                    "project uses this role, and one that is used reads like it",
                    near[0],
                    "warning",
                )
    held = {name for name in app.document["permissions"] if app.holders(name)}
    for name, screen in app.document["screens"].items():
        permission = screen["permission"]
        if permission in app.document["permissions"] and permission not in held:
            yield AppFileProblem(
                app.path,
                ("screens", name),
                codes.APPS_SCREEN_UNREACHABLE,
                name,
                f"Nobody who may open the app sees this screen: no role holds "
                f"{permission}",
                f"Give {permission} a role, or use a permission that has one",
                "warning",
            )


def _guest_problems(root: Path, app: AppFile) -> Iterator[AppFileProblem]:
    """`guests: true` opens a permission to anyone who finds the address, so it stands
    only in a project that anonymous access holds to the shipped sample."""
    if (root / ANONYMOUS).is_file():
        return
    for name, entry in app.document["permissions"].items():
        if entry.get("guests") is True:
            yield AppFileProblem(
                app.path,
                ("permissions", name, "guests"),
                codes.APPS_GUESTS_CLOSED,
                "true",
                f"guests: true gives {name} to visitors without a sign-in, which only "
                f"the public demo has: this project has no {ANONYMOUS}",
                "Remove guests: true, and name the roles that hold it under roles",
            )


def _policy_problems(root: Path, app: AppFile) -> Iterator[AppFileProblem]:
    """Each permission's `policy:`: the file is there, decides `submit` from what
    Cerbos is told of a permission, and has a test for both answers."""
    for name, entry in app.document["permissions"].items():
        policy = entry.get("policy")
        if policy is None:
            continue
        where = ("permissions", name, "policy")
        file = f"{ACTION_POLICIES}/{policy}.yaml"

        def problem(
            code: str,
            rule: str,
            suggestion: str,
            where: tuple[str, ...] = where,
            policy: str = policy,
        ) -> AppFileProblem:
            return AppFileProblem(app.path, where, code, policy, rule, suggestion)

        if not (root / file).is_file():
            stems = sorted(path.stem for path in action_policy_files(root))
            # Only a likely typo: another policy would change who holds it.
            near = get_close_matches(policy, stems, n=1, cutoff=0.8)
            yield problem(
                codes.APPS_UNKNOWN_POLICY,
                f"policy: names {ACTION_POLICIES}/<policy>.yaml, and {file} is not "
                "there, so nobody would hold the permission",
                near[0]
                if near
                else f"Run mb access policies new {policy}, then write {file}",
            )
            continue
        read = read_action_policy(root, root / file)
        if read.faults:
            fault = read.faults[0]
            yield problem(
                codes.APPS_POLICY_INVALID,
                f"{file} cannot decide a permission: {fault.rule}",
                f"In {file}: {fault.suggestion}",
            )
            continue
        unsaid = [
            *sorted(
                f"R.attr.{each}" for each in read.resource_reads - PERMISSION_ATTRIBUTES
            ),
            *sorted(f"P.attr.{each}" for each in read.person_reads & NOT_SAID),
        ]
        if unsaid:
            yield problem(
                codes.APPS_POLICY_INVALID,
                f"{file} reads {', '.join(unsaid)}, which Cerbos is not told of an "
                "app's permission. The rows inside an app are its backend's to decide",
                "Decide on P.id, P.roles, the person's assigned values, R.attr.app and "
                "R.attr.permission, or give the permission a policy of its own",
            )
            continue
        # A service account never holds a permission, so refusing one proves nothing.
        answers = tested_answers(root, policy, refused_person=True)
        missing = [
            word
            for answer, word in ((ALLOW, "allows"), (DENY, "refuses a person"))
            if answer not in answers
        ]
        if missing:
            none = " or ".join(missing)
            yield problem(
                codes.APPS_POLICY_UNTESTED,
                f"A policy has a test for both answers, and none {none}",
                f"Add to {TESTS}/ a case for each answer of submit, on a resource with "
                f"kind: action and policyVersion: {policy}, for a principal with "
                "principal_kind: person",
            )


def _unknown(
    app: AppFile,
    where: tuple[str | int, ...],
    code: str,
    value: str,
    choices: Collection[str],
    kind: str,
) -> AppFileProblem:
    return AppFileProblem(
        app.path,
        where,
        code,
        value,
        f"The name is {kind}",
        _near(value, choices) or f"Declare {kind} before naming it here",
    )


def _reference_problems(app: AppFile, project: _Known) -> Iterator[AppFileProblem]:
    from metrics_book.semantic_rules.pages import shell_icons

    document = app.document
    permissions = document["permissions"]
    for section in WITH_PERMISSION:
        for name, entry in document.get(section, {}).items():
            permission = entry["permission"]
            if permission not in permissions:
                yield _unknown(
                    app,
                    (section, name, "permission"),
                    codes.APPS_UNKNOWN_PERMISSION,
                    permission,
                    permissions,
                    "a permission of this app",
                )
            elif (
                section == "operations"
                and permissions[permission].get("writes") is not True
            ):
                yield AppFileProblem(
                    app.path,
                    (section, name, "permission"),
                    codes.APPS_WRITE_WITHOUT_MARK,
                    permission,
                    "An operation changes something, so its permission says "
                    "writes: true and Access shows it",
                    f"Add writes: true to permissions.{permission}",
                )
    for key, code, choices, kind in (
        (
            "actions",
            codes.APPS_UNKNOWN_ACTION,
            project.actions,
            "an action in actions/",
        ),
        (
            "records",
            codes.APPS_UNKNOWN_RECORD_TYPE,
            project.records,
            "a record type in records/",
        ),
        ("links", codes.APPS_UNKNOWN_PAGE, project.pages, "a page under pages/"),
    ):
        for index, name in enumerate(document.get(key, ())):
            # Another app's entry under links is `_link_problems`' to judge.
            if isinstance(name, str) and name not in choices:
                yield _unknown(app, (key, index), code, name, choices, kind)
    for name, entry in document.get("work", {}).items():
        if entry["screen"] not in document["screens"]:
            yield _unknown(
                app,
                ("work", name, "screen"),
                codes.APPS_UNKNOWN_SCREEN,
                entry["screen"],
                document["screens"],
                "a screen of this app",
            )
    icons = shell_icons()
    for name, screen in document["screens"].items():
        if "icon" in screen and screen["icon"] not in icons:
            yield _unknown(
                app,
                ("screens", name, "icon"),
                codes.PAGES_UNKNOWN_ICON,
                screen["icon"],
                icons,
                "a lucide icon the sidebar draws, in kebab-case",
            )


def _link_problems(app: AppFile, apps: Sequence[AppFile]) -> Iterator[AppFileProblem]:
    """An entry of `links` that names another app's entry under opens (D12)."""
    others = {each.name: each for each in apps if each.name != app.name}
    for index, link in enumerate(app.document.get("links", ())):
        if isinstance(link, str):
            continue
        name, entry = link["app"], link["opens"]
        if name not in others:
            yield AppFileProblem(
                app.path,
                ("links", index, "app"),
                codes.APPS_UNKNOWN_APP,
                name,
                "A link names another app in apps/; the app moves within itself",
                _near(name, others) or f"Add apps/{name}.yml, or remove the link",
            )
            continue
        opens = others[name].document.get("opens", {})
        if entry not in opens:
            yield AppFileProblem(
                app.path,
                ("links", index, "opens"),
                codes.APPS_UNKNOWN_OPEN,
                entry,
                f"The entry is one under opens in apps/{name}.yml",
                _near(entry, opens) or f"Declare opens.{entry} in apps/{name}.yml",
            )


def _view_problems(app: AppFile) -> Iterator[AppFileProblem]:
    """What a view's own entry gets wrong; what a page gets wrong with it is
    the page's finding (semantic_rules/live_columns.py)."""
    for name, view in app.document.get("views", {}).items():
        if "{key}" in view["path"] and "entity" not in view:
            yield AppFileProblem(
                app.path,
                ("views", name, "path"),
                codes.APPS_VIEW_KEY,
                view["path"],
                "{key} is the key of the open entity, so a view whose path holds "
                "it names an entity",
                "Add entity: <model>.<key> to the view, or take {key} out of path",
            )
        if name in app.document.get("provides", {}):
            yield AppFileProblem(
                app.path,
                ("views", name),
                codes.APPS_NAME_REPEATED,
                name,
                "A name stands under provides or under views, not both: its "
                "token's use is part:<name>",
                f"Rename views.{name}, such as {name}_view",
            )


def _field_problems(app: AppFile, project: _Known) -> Iterator[AppFileProblem]:
    """The dimensions, metrics and policy tags an app names, and what is tagged
    leaving without unmask."""
    for section, keys, unique in (
        ("opens", ("entity",), True),
        ("operations", ("entity",), True),
        ("views", ("entity",), True),
        ("reads", ("rows", "filters"), False),
        ("provides", ("by",), False),
    ):
        for name, entry in app.document.get(section, {}).items():
            unmask = entry.get("unmask", ())
            for index, tag in enumerate(unmask):
                if tag not in project.tags:
                    yield _unknown(
                        app,
                        (section, name, "unmask", index),
                        codes.APPS_UNKNOWN_POLICY_TAG,
                        tag,
                        project.tags,
                        "a tag in access/policy_tags.yml",
                    )
            for index, metric in enumerate(entry.get("metrics", ())):
                yield from _metric_problems(
                    app, (section, name, "metrics", index), metric, project
                )
            for key in keys:
                written = entry.get(key)
                named: list[tuple[tuple[str | int, ...], str]] = (
                    [((section, name, key, i), each) for i, each in enumerate(written)]
                    if isinstance(written, list)
                    else [((section, name, key), written)]
                    if written is not None
                    else []
                )
                for where, dimension in named:
                    yield from _dimension_problems(
                        app, where, dimension, project, unmask, unique=unique
                    )


def _read_problems(app: AppFile, project: _Known) -> Iterator[AppFileProblem]:
    """A read answers as one table: each metric once by its name, and its rows
    and filters held by every metric's dataset, as a page's table holds them."""
    for name, read in app.document.get("reads", {}).items():
        seen: set[str] = set()
        datasets: list[str] = []
        for index, written in enumerate(read.get("metrics", ())):
            metric = written.rsplit(".", 1)[-1]
            if metric in seen:
                yield AppFileProblem(
                    app.path,
                    ("reads", name, "metrics", index),
                    codes.APPS_NAME_REPEATED,
                    written,
                    "A read's answer names each column by its metric, so a "
                    "name is listed once",
                    f"Move one {metric} to a read of its own",
                )
            seen.add(metric)
            holders = project.metrics.get(metric, set())
            if "." in written:
                holders = holders & {written.split(".", 1)[0]}
            if len(holders) == 1:
                datasets.append(min(holders))
        dimensions: list[tuple[tuple[str | int, ...], str]] = [
            (("reads", name, "filters", index), dimension)
            for index, dimension in enumerate(read.get("filters", ()))
        ]
        if "rows" in read:
            rows = project.dimensions.get(read["rows"])
            if rows is not None and rows.hidden:
                yield AppFileProblem(
                    app.path,
                    ("reads", name, "rows"),
                    codes.APPS_UNKNOWN_DIMENSION,
                    read["rows"],
                    "A read's rows are a dimension a table can show, and this "
                    "one is hidden: true",
                    "Use a dimension that is not hidden",
                )
            dimensions.append((("reads", name, "rows"), read["rows"]))
        for where, dimension in dimensions:
            if dimension not in project.dimensions:
                continue
            model = dimension.split(".")[0]
            for dataset in dict.fromkeys(datasets):
                if model in project.datasets[dataset]:
                    continue
                yield AppFileProblem(
                    app.path,
                    where,
                    codes.APPS_UNKNOWN_DIMENSION,
                    dimension,
                    f"Every dataset a read takes a metric from holds its rows "
                    f"and filters; {dataset} does not hold {dimension}",
                    f"Use a dimension of a model in {dataset}, or move its "
                    "metrics to a read of their own",
                )


def _metric_problems(
    app: AppFile, where: tuple[str | int, ...], metric: str, project: _Known
) -> Iterator[AppFileProblem]:
    if metric not in project.metric_names():
        yield _unknown(
            app,
            where,
            codes.APPS_UNKNOWN_METRIC,
            metric,
            project.metric_names(),
            "a metric of a dataset",
        )
    elif len(holders := project.metrics.get(metric, set())) > 1:
        yield AppFileProblem(
            app.path,
            where,
            codes.APPS_UNKNOWN_METRIC,
            metric,
            "A metric several datasets declare is named with its dataset: "
            + ", ".join(sorted(holders)),
            f"{min(holders)}.{metric}",
        )


def _dimension_problems(
    app: AppFile,
    where: tuple[str | int, ...],
    dimension: str,
    project: _Known,
    unmask: Collection[str],
    *,
    unique: bool,
) -> Iterator[AppFileProblem]:
    if unique and dimension not in project.keys:
        model = dimension.split(".")[0]
        own = {key for key in project.keys if key.split(".")[0] == model}
        yield AppFileProblem(
            app.path,
            where,
            codes.APPS_OPEN_NOT_ENTITY_KEY,
            dimension,
            "The entity is a model's unique key, a dimension with "
            "primary_key: true, so one key opens one thing",
            _near(dimension, own or project.keys)
            or "Declare a primary_key: true dimension on the entity's model",
        )
        return
    if dimension not in project.dimensions:
        yield _unknown(
            app,
            where,
            codes.APPS_UNKNOWN_DIMENSION,
            dimension,
            project.dimensions,
            "a dimension written as model.field",
        )
        return
    masked = project.tagged.dimension_tags(dimension) - set(unmask)
    if masked:
        tags = ", ".join(sorted(masked))
        yield AppFileProblem(
            app.path,
            where,
            codes.APPS_MASKED_FILTER,
            dimension,
            f"A column tagged {tags} is no key or filter for an app: the rows that "
            "come back would tell its value",
            f"Use a column without the tag, or add unmask: [{tags}] so the "
            "person's own right decides",
        )


def _feed_problems(app: AppFile, project: _Known) -> Iterator[AppFileProblem]:
    feeds = app.document.get("feeds", {})
    # CONNECTION__<APP>__SIGNING_KEY is asked for by the action that sends to one of
    # the app's operations (semantic_rules/writes.py), and by nothing else.
    secret = f"SOURCES__{app.name.upper()}__TOKEN"
    if feeds and secret not in project.secrets:
        yield AppFileProblem(
            app.path,
            ("feeds",),
            codes.APPS_SECRET_MISSING,
            secret,
            "A feed is read with a credential, and its name is declared in secrets.yml",
            f"Add {secret} with used_by: [jobs] to secrets.yml",
        )
    tag = "pii" if "pii" in project.tags else min(project.tags, default="")
    for name, feed in feeds.items():
        columns = feed["columns"]
        if feed["key"] not in columns:
            yield _unknown(
                app,
                ("feeds", name, "key"),
                codes.APPS_UNKNOWN_COLUMN,
                feed["key"],
                columns,
                "a column of this feed",
            )
        for column, spec in columns.items():
            where = ("feeds", name, "columns", column)
            if "policy_tags" not in spec:
                if spec["type"] == "text" and PERSONAL_WORDS & set(column.split("_")):
                    yield AppFileProblem(
                        app.path,
                        where,
                        codes.APPS_FEED_UNTAGGED_PERSONAL,
                        column,
                        "A text column whose name reads like personal data says "
                        "which policy tags it carries",
                        f"Add policy_tags: [{tag}], or policy_tags: [] when it "
                        "holds nothing personal",
                    )
                continue
            for index, tag in enumerate(spec["policy_tags"]):
                if tag not in project.tags:
                    yield _unknown(
                        app,
                        (*where, "policy_tags", index),
                        codes.APPS_UNKNOWN_POLICY_TAG,
                        tag,
                        project.tags,
                        "a tag in access/policy_tags.yml",
                    )


def _part_problems(root: Path, apps: Sequence[AppFile]) -> Iterator[AppFileProblem]:
    """Each front screen of shell.yml `parts` that names an app's screen."""
    by_name = {app.name: app for app in apps}
    path = root / "shell.yml"
    for part, choice in load_shell(root).get("parts", {}).items():
        named = app_screen(choice) if part in FRONT_SCREENS else None
        if named is None:
            continue
        name, screen = named
        where = ("parts", part, "screen")
        app = by_name.get(name)
        if app is None:
            yield AppFileProblem(
                path,
                (*where, "app"),
                codes.APPS_UNKNOWN_APP,
                name,
                "A front screen names an app in apps/",
                _near(name, by_name) or "Add apps/<name>.yml, or remove screen",
            )
        elif screen not in app.document["screens"]:
            yield AppFileProblem(
                path,
                (*where, "screen"),
                codes.APPS_UNKNOWN_SCREEN,
                screen,
                f"The screen is one that apps/{app.name}.yml declares",
                _near(screen, app.document["screens"]) or "",
            )
        else:
            permission = app.document["screens"][screen]["permission"]
            held = app.document["permissions"].get(permission, {}).get("roles", ())
            if EVERYONE_ROLE not in held:
                yield AppFileProblem(
                    path,
                    where,
                    codes.SHELL_SCREEN_AUDIENCE,
                    f"{name}/{screen}",
                    f"Fewer people may open the screen than see {part}: "
                    "everyone else gets our screen",
                    f"Give {permission} to {EVERYONE_ROLE} in apps/{name}.yml, "
                    "or keep it",
                    "warning",
                )


def _shell_problems(root: Path, apps: Sequence[AppFile]) -> Iterator[AppFileProblem]:
    """Each app and screen shell.yml lists that no file declares."""
    by_name = {app.name: app for app in apps}
    path = root / "shell.yml"
    for i, group in enumerate(load_shell(root).get("groups", [])):
        for place, entry, _ in menu_entries(group):
            if not isinstance(entry, dict) or entry.get("app", GOALS) == GOALS:
                continue
            where = ("groups", i, *place)
            app = by_name.get(entry["app"])
            if app is None:
                yield AppFileProblem(
                    path,
                    (*where, "app"),
                    codes.APPS_UNKNOWN_APP,
                    entry["app"],
                    "An app entry names goals or an app in apps/",
                    _near(entry["app"], {GOALS, *by_name}) or GOALS,
                )
            elif "screen" in entry and entry["screen"] not in app.document["screens"]:
                yield AppFileProblem(
                    path,
                    (*where, "screen"),
                    codes.APPS_UNKNOWN_SCREEN,
                    entry["screen"],
                    f"The screen is one that apps/{app.name}.yml declares",
                    _near(entry["screen"], app.document["screens"]) or "",
                )
