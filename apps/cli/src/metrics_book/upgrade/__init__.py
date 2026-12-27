import os
import re
import stat
import subprocess
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import yaml

from metrics_book import __version__
from metrics_book.assets import ASSETS
from metrics_book.assets.public_documents import CHANGELOG, public_document
from metrics_book.brand import BrandError
from metrics_book.brand.assets import ensure_inside
from metrics_book.commands import project_unusable
from metrics_book.conventions.load import load_conventions
from metrics_book.conventions.render import render
from metrics_book.init import COPIED, access_files, managed_files, write_file
from metrics_book.init.agent_configs import agent_config_files
from metrics_book.init.agents import ManagedBlockError, with_managed_block
from metrics_book.init.managed_lock import (
    HEADER,
    LOCK_PATH,
    locked_targets,
    read_lock,
    write_lock,
)
from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError, refuse
from metrics_book.perf.format import format_rules, rules_path
from metrics_book.project import FORMAT, ProjectError, find_root, parse_yaml
from metrics_book.project.codeowners import (
    CODEOWNERS_PATHS,
    codeowners_files,
    parse_ownership,
)
from metrics_book.project.policy_reads import decides_by_default
from metrics_book.secrets.stored import PLACEHOLDER_OWNERS
from metrics_book.templates.lock import sha256
from metrics_book.upgrade import format_6
from metrics_book.upgrade.changelog import (
    ChangelogEntry,
    entries_between,
    version_tuple,
)
from metrics_book.upgrade.migrations import MIGRATIONS, Migration
from metrics_book.upgrade.stack_file import set_top_level

# Core macro files mb init copies and the core owns: mb upgrade writes each one
# a project lacks and rewrites one it has to the core's version.
ADDED_MACROS = ("transform/macros/json_values.sql",)
# The policies of the Secrets section and their test (docs/decisions/access.md).
# A project from before them has no rule for a secret, so Cerbos refuses
# everyone, admins included.
SECRET_POLICIES = (
    "access/policies/secret.yaml",
    "access/policies/secret_readers.yaml",
    "access/tests/secret_test.yaml",
)
# The ceiling on what a person's assistant may do, which takes nothing away as
# shipped (docs/decisions/access.md). A project from before it has no rule for one,
# so Cerbos would refuse every connector and mb.
ASSISTANT_POLICIES = (
    "access/policies/assistant.yaml",
    "access/tests/assistant_test.yaml",
)
# What a change to can give a role a right, send a token somewhere or run for
# everyone, so mb upgrade gives each one a project holds an owner.
OWNED_WHEN_HELD = (
    "apps/",
    "handlers/",
    "actions/",
    "connections/",
    "layouts/",
    "shell/",
    "styles.css",
)
MACRO_NAME = re.compile(r"{%[-+]?\s*macro\s+(\w+)")
JINJA_COMMENT = re.compile(r"{#.*?#}", re.DOTALL)


def macro_names(text: str) -> set[str]:
    """The macro names a file defines, leaving out commented-out ones."""
    return set(MACRO_NAME.findall(JINJA_COMMENT.sub("", text)))


def is_unlinked(root: Path, target: Path) -> bool:
    """Whether target is inside root with no link on the way to it."""
    try:
        ensure_inside(root, target)
    except BrandError:
        return False
    return True


def macro_folders(root: Path) -> list[str]:
    """The project's macro-paths from transform/dbt_project.yml, as folders
    relative to the project root; macros when it names none."""
    folders = ["macros"]
    config = root / "transform/dbt_project.yml"
    if is_unlinked(root, config) and config.is_file():
        try:
            declared = parse_yaml(config.name, config.read_text()).get("macro-paths")
        except (ProjectError, UnicodeError, AttributeError):
            declared = None
        if isinstance(declared, list) and all(isinstance(f, str) for f in declared):
            folders = declared
    # A folder is a plain path below transform/: no absolute path and no "..",
    # which the system resolves from a link's target, not from the text.
    return [
        f"transform/{folder}".rstrip("/")
        for folder in folders
        if folder and not Path(folder).is_absolute() and ".." not in Path(folder).parts
    ]


def project_macro_files(root: Path) -> list[Path]:
    """Every .sql file under the project's macro folders. A link, or a file
    that is not regular, is refused and never followed."""
    found: list[Path] = []
    for folder in macro_folders(root):
        top = root / folder
        # A linked macro folder is never followed; the write guard below
        # refuses it when the core's file is written there.
        if not is_unlinked(root, top) or not top.is_dir():
            continue
        for where, names, files in os.walk(top, followlinks=False):
            for name in sorted(names + files):
                path = Path(where, name)
                ensure_inside(root, path)
                if name in files and name.endswith(".sql"):
                    if not stat.S_ISREG(path.lstat().st_mode):
                        field = path.relative_to(root).as_posix()
                        raise refuse(
                            codes.PROJECT_UNUSABLE,
                            f"{field} is not a regular file",
                            field=field,
                            value="not a regular file",
                            suggestion=f"replace {field} with a regular file, "
                            "then run mb upgrade again",
                        )
                    found.append(path)
    return sorted(found)


def holds_policy(
    root: Path,
    *wanted: tuple[str, str, str],
    counts: Callable[[dict[Any, Any]], bool] = lambda _: True,
) -> bool:
    """Whether a policy file of any name holds one of the wanted, each the kind of
    policy, the field that names it and its name. One that cannot be read here may
    hold them, so it counts: nothing is written beside it. That is a file that does
    not parse, which mb check refuses, and a link out of the project, which the
    staged copy breaks."""
    for path in sorted((root / "access/policies").rglob("*")):
        if path.suffix not in (".yaml", ".yml", ".json"):
            continue
        if path.is_symlink() and not path.exists():
            return True
        if not path.is_file():
            continue
        try:
            document = parse_yaml(path.name, path.read_text(newline=""))
        except (ProjectError, OSError, UnicodeError):
            return True
        for key, field, name in wanted:
            policy = document.get(key) if isinstance(document, dict) else None
            if (
                isinstance(policy, dict)
                and policy.get(field) == name
                and counts(policy)
            ):
                return True
    return False


def has_secret_policy(root: Path) -> bool:
    """Whether the project has the rules for secrets or the secret_readers roles."""
    return holds_policy(
        root,
        ("resourcePolicy", "resource", "secret"),
        ("derivedRoles", "name", "secret_readers"),
    )


def add_secret_policies(root: Path) -> tuple[str, ...]:
    """Writes the Secrets section's policies and their test into a project that has
    no file of any of those names, and names them. A project that has one decides
    for itself, so nothing is written beside it and nothing is replaced."""
    policies = root / "access/policies"
    names = {Path(relative).stem for relative in SECRET_POLICIES}
    if not policies.is_dir() or any(
        path.stem in names for path in (root / "access").rglob("*.y*ml")
    ):
        return ()
    shipped = access_files()
    for relative in SECRET_POLICIES:
        ensure_inside(root, root / relative)
        write_file(root / relative, shipped[relative])
    return SECRET_POLICIES


def add_assistant_policies(root: Path) -> tuple[str, ...]:
    """Writes the ceiling on assistants and its test into a project that has no
    policy for it, also one that deleted it: a project closes it with EFFECT_DENY,
    and mb check refuses one without it. One that counts is of version default and
    has no scope, as mb check asks. A file of the project's own is kept, and
    where it stands where the policy would, mb check says what to change in it."""
    ceiling = ("resourcePolicy", "resource", "assistant")
    if (
        not (root / "access/policies").is_dir()
        or holds_policy(root, ceiling, counts=decides_by_default)
        or (
            os.path.lexists(root / ASSISTANT_POLICIES[0])
            and holds_policy(root, ceiling)
        )
    ):
        return ()
    shipped = access_files()
    added = []
    for relative in ASSISTANT_POLICIES:
        if os.path.lexists(root / relative):
            continue
        ensure_inside(root, root / relative)
        write_file(root / relative, shipped[relative])
        added.append(relative)
    return tuple(added)


def _holds(path: Path) -> bool:
    """Whether there is something to review: a folder with only the .gitkeep that
    mb init made holds nothing."""
    if path.is_dir():
        return any(
            each.is_file() and each.name != ".gitkeep" for each in path.rglob("*")
        )
    return path.exists()


def add_missing_owners(root: Path, location: str) -> None:
    """Give each of OWNED_WHEN_HELD that the project holds, and nothing owns, the
    owner of /access/, or else of the file at location itself, the CODEOWNERS
    GitHub reads. The lines go above every
    rule: the last match wins, so each rule of the file still decides what it
    decided. A path with a line of its own is left alone, and with neither owner
    or a file that cannot be read nothing is written."""
    owners = root / location
    content = owners.read_bytes()
    try:
        ownership = parse_ownership(content, location)
    except RefusalError:
        return
    own = {rule.pattern.strip("/"): rule.owners for rule in ownership.rules}
    for path in ("access", location):
        if reviewer := [o for o in own.get(path, ()) if o not in PLACEHOLDER_OWNERS]:
            break
    else:
        return
    everyone = frozenset(owner for rule in ownership.rules for owner in rule.owners)
    lines = []
    for name in OWNED_WHEN_HELD:
        if name.rstrip("/") in own or not _holds(root / name):
            continue
        try:
            ownership.require_data_owners(everyone, (name,))
        except RefusalError:
            lines.append(f"/{name} {' '.join(reviewer)}")
    if not lines:
        return
    rows = content.splitlines(keepends=True)
    top = next(i for i, row in enumerate(rows) if not row.lstrip().startswith(b"#"))
    end = b"\r\n" if b"\r\n" in content else b"\n"
    added = ("# Added by mb upgrade, reviewed like access/. A later line wins.", *lines)
    rows[top:top] = [line.encode() + end for line in added]
    owners.write_bytes(b"".join(rows))


def refuse_macro_conflicts(root: Path) -> None:
    """Refuses before any write when a project macro in another file takes the
    name of a macro a core macro file defines, which dbt would reject as a
    duplicate once the core's file is written."""
    files = project_macro_files(root)
    for relative in ADDED_MACROS:
        shipped = (ASSETS / "project" / COPIED[relative]).read_text()
        names = macro_names(shipped)
        for path in files:
            field = path.relative_to(root).as_posix()
            found = names & macro_names(path.read_text(errors="replace"))
            if found and field != relative:
                raise refuse(
                    codes.PROJECT_UNUSABLE,
                    f"{relative} is the core's and defines {', '.join(sorted(found))}; "
                    f"{field} defines the same name",
                    field=field,
                    value=", ".join(sorted(found)),
                    suggestion=f"rename the macro in {field}, or delete it, then "
                    "run mb upgrade again",
                )


@dataclass(frozen=True)
class UpgradePlan:
    current_core: str
    target_core: str
    current_format: int
    target_format: int
    migrations: tuple[int, ...]
    changelog: tuple[ChangelogEntry, ...]
    tracked_managed: tuple[str, ...]
    git_directory: Path | None = None
    # The project has had a Secrets policy, so one that is gone was deleted. Also
    # true for a shallow clone, whose history cannot show that it has not.
    had_secret_policy: bool = False


@dataclass(frozen=True)
class UpgradeOutcome:
    kept: tuple[str, ...]
    # What each migration did and left for the agent, by from_format.
    migrated: tuple[dict[str, object], ...] = ()
    # The policy files it added, for the person who reviews who may do what.
    policies: tuple[str, ...] = ()
    # The Secrets policies the project lacks and did not get.
    policies_missing: tuple[str, ...] = ()
    # The CODEOWNERS files of a project with more than one, the read one first.
    codeowners: tuple[str, ...] = ()


def plan_upgrade(
    root: Path,
    target: str,
    *,
    installed: str = __version__,
    migrations: tuple[Migration, ...] = MIGRATIONS,
    current_format: int = FORMAT,
    changelog_text: str | None = None,
) -> UpgradePlan:
    if not re.fullmatch(r"\d+\.\d+\.\d+", target):
        raise refuse(
            codes.UPGRADE_VERSION_INVALID,
            "a version with three integers",
            field="version",
            value=target,
            suggestion="mb upgrade 0.1.1",
            exit_code=2,
        )
    try:
        root = find_root(root)
        ensure_inside(root, root / "stack.yml")
        document = parse_yaml("stack.yml", (root / "stack.yml").read_text(newline=""))
        if (
            not isinstance(document, dict)
            or not isinstance(document.get("core"), str)
            or not re.fullmatch(r"\d+\.\d+\.\d+", document["core"])
            or type(document.get("format")) is not int
            or not isinstance(document.get("name"), str)
        ):
            raise ProjectError(
                "stack.yml needs name as text, core as a version "
                "and format as an integer"
            )
    except (ProjectError, UnicodeError) as error:
        raise project_unusable(error) from error
    repository = Path(_git(root, "rev-parse", "--show-toplevel").strip()).resolve()
    if repository != root:
        raise project_unusable(
            ProjectError("the project needs its own git repository"),
            field="git",
            suggestion=(
                "move the project outside the enclosing repository, "
                "then run git init and commit its files"
            ),
        )
    core, found = document["core"], document["format"]
    status = "\n".join(
        line
        for line in _git(root, "status", "--porcelain").splitlines()
        if line != "?? transform/package-lock.yml"
    )
    if status:
        raise refuse(
            codes.UPGRADE_DIRTY_TREE,
            "a clean git working tree",
            field="git.status",
            value=status,
            suggestion="commit or stash first",
        )
    if version_tuple(target) < version_tuple(core):
        raise refuse(
            codes.UPGRADE_DOWNGRADE,
            "target is at least the current core",
            field="version",
            value=target,
            suggestion="revert the upgrade's pull request",
        )
    if target != installed:
        raise refuse(
            codes.UPGRADE_MB_VERSION_MISMATCH,
            "installed mb equals the target",
            field="mb.version",
            value=installed,
            suggestion=f"uv tool install metrics-book=={target} --force",
        )
    if found > current_format:
        raise refuse(
            codes.UPGRADE_FORMAT_AHEAD,
            f"format at most {current_format}",
            field="format",
            value=found,
            suggestion=f"install mb {core}, the core version this project pins",
        )
    steps = tuple(range(found, current_format))
    available = {migration.from_format for migration in migrations}
    for number in steps:
        if number not in available:
            raise refuse(
                codes.UPGRADE_NO_MIGRATION,
                "a complete migration chain",
                field="from_format",
                value=number,
                suggestion=(
                    f"install the release with migration from_format {number} "
                    f"to {number + 1}"
                ),
            )
    text = (
        public_document(CHANGELOG).read_text()
        if changelog_text is None
        else changelog_text
    )
    entries = entries_between(text, core, target)
    if target != core and not any(entry.version == target for entry in entries):
        raise refuse(
            codes.UPGRADE_CHANGELOG_MISSING,
            "a changelog entry for the target",
            field="version",
            value=target,
            suggestion="this mb build has no changelog for the version; replace it",
        )
    tracked = _git(
        root,
        "ls-files",
        "-z",
        ".metrics_book/standards",
        ".metrics_book/agents",
        ".metrics_book/stack",
    )
    shallow = _git(root, "rev-parse", "--is-shallow-repository").strip() != "false"
    # --full-history: without it git skips a merged side that added and deleted one.
    had_secret_policy = shallow or bool(
        _git(
            root, "rev-list", "-1", "--full-history", "HEAD", "--", *SECRET_POLICIES[:2]
        )
    )
    return UpgradePlan(
        core,
        target,
        found,
        current_format,
        steps,
        entries,
        tuple(filter(None, tracked.split("\0"))),
        Path(_git(root, "rev-parse", "--absolute-git-dir").strip()),
        had_secret_policy,
    )


def _git(root: Path, *arguments: str, accepted: tuple[int, ...] = (0,)) -> str:
    completed = subprocess.run(
        ["git", *arguments],
        cwd=root,
        capture_output=True,
        text=True,
        check=False,
        stdin=subprocess.DEVNULL,
    )
    if completed.returncode not in accepted:
        raise project_unusable(
            ProjectError(f"git {arguments[0]}: {completed.stderr.strip()}"),
            field="git",
            suggestion="run git init in the project and commit its files",
        )
    return completed.stdout


# What mb init wrote before dbt's output folders were anchored: these matched a
# model folder of the same name too, which hid its files from mb check.
LEGACY_DBT_IGNORES = {
    b"target/": b"/transform/target/",
    b"dbt_packages/": b"/transform/dbt_packages/",
    b"logs/": b"/transform/logs/",
}


def anchor_dbt_ignores(ignore: Path) -> None:
    """Anchors an edited .gitignore's unanchored dbt lines; other lines stay.

    Git ends a line at a newline only, so the file is split on b"\n" as bytes.
    """
    data = ignore.read_bytes()
    anchored = []
    for line in data.split(b"\n"):
        text = line.rstrip(b"\r")
        anchored.append(LEGACY_DBT_IGNORES.get(text, text) + line[len(text) :])
    result = b"\n".join(anchored)
    if result != data:
        ignore.write_bytes(result)


def apply_upgrade(
    root: Path, plan: UpgradePlan, *, migrations: tuple[Migration, ...] = MIGRATIONS
) -> UpgradeOutcome:
    refuse_macro_conflicts(root)
    # The core reads conventions.yml in its own format, before any write and after
    # the migrations that move it there.
    with format_6.readable_conventions(root):
        load_conventions(root)
    generated_conventions = root / ".metrics_book/conventions.md"
    ensure_inside(root, generated_conventions)
    for relative in (
        "stack.yml",
        "AGENTS.md",
        LOCK_PATH,
        ".github/CODEOWNERS",
        # The one upgrade writes to; no link is written through.
        *codeowners_files(root)[:1],
        *locked_targets(),
    ):
        ensure_inside(root, root / relative)
    chain = {migration.from_format: migration for migration in migrations}
    migrated: list[dict[str, object]] = []
    for number in plan.migrations:
        try:
            report = chain[number].apply(root)
            if report is not None:
                migrated.append({"from_format": number, **report})
        except RefusalError:
            raise
        except ProjectError as error:
            # The project, not the migration, is what cannot be read: a palette
            # error is a RefusalError of its own and passes above.
            raise project_unusable(
                error,
                field=error.field or "project",
                suggestion=error.suggestion
                or "fix the named project file and run mb upgrade again",
            ) from error
        except Exception as error:
            raise refuse(
                codes.UPGRADE_MIGRATION_FAILED,
                str(error),
                field="from_format",
                value=number,
                suggestion="fix the migration before upgrading",
            ) from error
    stack = root / "stack.yml"
    text = stack.read_text(newline="")
    replacements = {"core": plan.target_core}
    if plan.current_format != plan.target_format:
        replacements["format"] = str(plan.target_format)
    for key, value in replacements.items():
        rewritten = set_top_level(text, key, value)
        if rewritten is not None:
            text = rewritten
        else:
            raise project_unusable(
                ProjectError(f"stack.yml: cannot rewrite the {key} line"),
                field=f"stack.yml.{key}",
                suggestion=f"write {key} as a top-level YAML line and retry",
            )
    stack.write_text(text, newline="")
    name = parse_yaml("stack.yml", text)["name"]
    managed = managed_files(name)
    for relative, content in managed.items():
        ensure_inside(root, root / relative)
        write_file(root / relative, content)
    for relative in set(plan.tracked_managed) - managed.keys():
        ensure_inside(root, root / relative)
        (root / relative).unlink(missing_ok=True)
    # Core macros: written where a project made by an earlier mb init lacks
    # them, so a template that calls them builds there too, and rewritten to
    # the core's version where the project has them.
    for relative in ADDED_MACROS:
        shipped = (ASSETS / "project" / COPIED[relative]).read_text()
        current = root / relative
        if current.is_symlink():
            # A link to the shipped text is not "unchanged": refuse it.
            ensure_inside(root, current)
        if current.is_file() and current.read_text() == shipped:
            continue
        ensure_inside(root, current)
        write_file(current, shipped)
    agents = root / "AGENTS.md"
    try:
        agents.write_text(with_managed_block(agents.read_text(newline="")), newline="")
    except (ManagedBlockError, UnicodeError) as error:
        raise project_unusable(
            error,
            field="AGENTS.md",
            suggestion="restore one ordered BEGIN/END block in UTF-8 AGENTS.md",
        ) from error
    ensure_inside(root, rules_path(root))
    format_rules(root, write=True)
    try:
        lock = read_lock(root)
    except ProjectError as error:
        raise project_unusable(
            error,
            field=LOCK_PATH,
            suggestion=f"restore {LOCK_PATH} from git, or remove it to keep configs",
        ) from error
    generated = agent_config_files(name, plan.target_core)
    generated.update(
        {
            target: (ASSETS / "project" / COPIED[target]).read_text()
            for target in locked_targets()
            if target in COPIED
        }
    )
    kept = []
    for target in locked_targets():
        path = root / target
        if lock is not None and (
            not path.exists()
            or lock.files.get(target) == f"sha256:{sha256(path.read_bytes())}"
        ):
            write_file(path, generated[target])
        else:
            kept.append(target)
    ignore = root / ".gitignore"
    if ".gitignore" in kept and ignore.is_file():
        anchor_dbt_ignores(ignore)
    monitoring = ".metrics_book/stack/monitoring/textfiles/"
    # The preview omits .git, so reuse the repository with the staged worktree.
    if not _git(
        root,
        f"--git-dir={plan.git_directory or root / '.git'}",
        f"--work-tree={root}",
        "check-ignore",
        "--no-index",
        "--",
        monitoring,
        accepted=(0, 1),
    ):
        contents = ignore.read_bytes() if ignore.exists() else b""
        separator = b"" if not contents or contents.endswith(b"\n") else b"\n"
        ignore.write_bytes(contents + separator + monitoring.encode() + b"\n")
    if (conventions := load_conventions(root)) is not None:
        write_file(generated_conventions, render(conventions))
    # A new .github/CODEOWNERS would hide one in the root or docs/ from GitHub.
    owner_files = codeowners_files(root)
    if not owner_files:
        write_file(
            root / CODEOWNERS_PATHS[0],
            (ASSETS / "project/codeowners")
            .read_text()
            .replace("{{owner}}", "@your-github-handle"),
        )
    else:
        add_missing_owners(root, owner_files[0])
    write_lock(root, plan.target_core)
    # Kept files must remain recognisable as edits on the next upgrade.
    path = root / LOCK_PATH
    document = parse_yaml(LOCK_PATH, path.read_text())
    for target in kept:
        document["files"][target] = f"sha256:{sha256(generated[target].encode())}"
    path.write_text(HEADER + yaml.safe_dump(document, sort_keys=False))
    present = has_secret_policy(root)
    added = () if present or plan.had_secret_policy else add_secret_policies(root)
    return UpgradeOutcome(
        tuple(kept),
        tuple(migrated),
        (*added, *add_assistant_policies(root)),
        () if present or added else SECRET_POLICIES[:2],
        owner_files if len(owner_files) > 1 else (),
    )
