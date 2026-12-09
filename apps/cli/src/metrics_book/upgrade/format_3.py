"""Format 2 to 3: a model has one name (docs/standards/sql.md, File names).

At format 3 `mb check` refuses a project model whose `alias:` is not its name
(`models.one_name`). An alias gives a model a second name: the warehouse, AML
`table_name` and every query use the alias, while the catalog, lineage and
`mb check` use the name. The migration gives each of the project's own aliased
models its alias as its name, so every relation in the warehouse keeps the name
it has and nothing is built under another:

- `<name>.sql` moves to `<alias>.sql` in the same folder;
- the model's yml entry loses its `alias:` line, and an emptied `config:` goes;
- every whole-word mention of the old name in the project's own dbt files
  (models, tests, macros and seeds, with their yml and READMEs),
  `conventions.yml` and the template lock's `fill:` edits becomes the new name,
  which covers the yml entry, every `ref()`, unit test `model:` and staging
  adapter.

It changes no file a template copied, and lists for the agent:

- a template's model with an alias: `mb templates install <id>` replaces an
  unedited copy with the release's renamed one;
- an alias it does not apply: one set in a model's SQL or in
  `dbt_project.yml`, or in a yml `config:` it cannot rewrite line by line; one
  that is not a plain model name or is over 51 characters; one another model
  already has as its name or file; or a model whose SQL is not exactly one
  `<name>.sql`.
"""

import re
from collections.abc import Iterator, Mapping
from dataclasses import dataclass, replace
from pathlib import Path

import yaml

from metrics_book.brand.assets import ensure_inside
from metrics_book.dbt_rules.rules import ALIAS_RULE, MAX_RELATION_NAME
from metrics_book.templates.lock import read_lock, write_lock
from metrics_book.upgrade.stack_file import write_core_format

TRANSFORM = "transform"
DBT_PROJECT = "transform/dbt_project.yml"
CONVENTIONS = "conventions.yml"
MODEL_NAME = re.compile(r"[a-z][a-z0-9_]*")
YAML_SUFFIXES = (".yml", ".yaml")
# The project's own dbt text: what can name a model.
TEXT_SUFFIXES = (".sql", *YAML_SUFFIXES, ".md", ".csv")
# What dbt writes and installs under transform/: never the project's own.
GENERATED = frozenset({"target", "dbt_packages", "dbt_modules", "logs"})
SQL_ALIAS = re.compile(r"config\s*\([^)]*\balias\s*=")
PROJECT_ALIAS = re.compile(r"^[ \t]*\+?alias[ \t]*:", re.MULTILINE)
CONFIG_LINE = re.compile(r"^([ \t]*)config:[ \t]*(?:#.*)?\s*$")


@dataclass(frozen=True)
class Aliased:
    yml: Path
    name: str
    alias: str


def migrate(root: Path) -> dict[str, object] | None:
    """Moves the project at root to format 3 and says what it did and left;
    None when no model had an alias."""
    write_core_format(root)
    locked = {
        path: template_id
        for template_id, entry in read_lock(root).items()
        for path in entry.files
    }
    folders = _model_folders(root)
    sql = _model_sql(root, folders)
    renamed: list[dict[str, object]] = []
    left: list[dict[str, object]] = []
    templates: dict[str, list[str]] = {}
    taken = set(sql)
    for found in _aliased(root, folders):
        file = found.yml.relative_to(root).as_posix()
        if file in locked:
            templates.setdefault(locked[file], []).append(found.name)
            continue
        files = sql.get(found.name, [])
        reason = _cannot_rename(found, files, taken)
        if reason is None and not _drop_alias(found):
            reason = "its yml sets the alias in a form the migration does not rewrite"
        if reason is not None:
            left.append(_left(file, found, reason))
            continue
        (source,) = files
        target = source.with_name(f"{found.alias}.sql")
        ensure_inside(root, target)
        source.rename(target)
        taken.add(found.alias)
        renamed.append(
            {
                "file": target.relative_to(root).as_posix(),
                "old": found.name,
                "new": found.alias,
            }
        )
    names = {str(done["old"]): str(done["new"]) for done in renamed}
    if names:
        _rewrite_mentions(root, names, frozenset(locked))
        _rewrite_fills(root, names)
    left.extend(_aliases_elsewhere(root, folders, frozenset(locked)))
    if not (renamed or left or templates):
        return None
    return {
        "models_renamed": renamed,
        "aliases_left": left,
        "templates_to_install": [
            {"template": template_id, "models": sorted(models)}
            for template_id, models in sorted(templates.items())
        ],
    }


def describe(report: Mapping[str, object]) -> list[str]:
    """The migration's report as lines for a person or an agent reading text."""
    lines = [
        f"renamed {done['old']} to {done['new']}, its alias: {done['file']}"
        for done in _list(report, "models_renamed")
    ]
    for left in _list(report, "aliases_left"):
        lines.append(
            f"left for you: {left['file']} {left['code']} {left['field']} "
            f"{left['value']}: {left['reason']}; {left['suggestion']}"
        )
    for template in _list(report, "templates_to_install"):
        models = ", ".join(str(model) for model in _strings(template["models"]))
        lines.append(
            f"left for you: run mb templates install {template['template']}; "
            f"its release renames {models}, each to its alias"
        )
    return lines


def _list(report: Mapping[str, object], key: str) -> list[dict[str, object]]:
    found = report.get(key)
    return found if isinstance(found, list) else []


def _strings(value: object) -> list[object]:
    return value if isinstance(value, list) else []


def _model_folders(root: Path) -> list[Path]:
    """The project's model-paths from transform/dbt_project.yml; models when it
    names none."""
    folders = ["models"]
    config = root / DBT_PROJECT
    if config.is_file():
        try:
            declared = (yaml.safe_load(config.read_text()) or {}).get("model-paths")
        except (yaml.YAMLError, UnicodeError, AttributeError):
            declared = None
        if isinstance(declared, list) and all(isinstance(f, str) for f in declared):
            folders = declared
    found = []
    for folder in folders:
        if not folder or Path(folder).is_absolute() or ".." in Path(folder).parts:
            continue
        path = root / TRANSFORM / folder
        ensure_inside(root, path)
        if path.is_dir():
            found.append(path)
    return found


def _files(folder: Path, suffixes: tuple[str, ...]) -> Iterator[Path]:
    for path in sorted(folder.rglob("*")):
        if (
            path.suffix in suffixes
            and path.is_file()
            and not path.is_symlink()
            and not GENERATED & set(path.relative_to(folder).parts)
        ):
            yield path


def _model_sql(root: Path, folders: list[Path]) -> dict[str, list[Path]]:
    """Every model SQL file by the model name it gives, a template's included."""
    found: dict[str, list[Path]] = {}
    for folder in folders:
        for path in _files(folder, (".sql",)):
            found.setdefault(path.stem, []).append(path)
    return found


def _aliased(root: Path, folders: list[Path]) -> Iterator[Aliased]:
    for folder in folders:
        for path in _files(folder, YAML_SUFFIXES):
            try:
                document = yaml.safe_load(path.read_text())
            except (yaml.YAMLError, UnicodeError):
                continue
            models = document.get("models") if isinstance(document, dict) else None
            for model in models if isinstance(models, list) else []:
                if not isinstance(model, dict):
                    continue
                name, config = model.get("name"), model.get("config")
                alias = config.get("alias") if isinstance(config, dict) else None
                if isinstance(name, str) and alias is not None and alias != name:
                    yield Aliased(path, name, str(alias))


def _cannot_rename(found: Aliased, files: list[Path], taken: set[str]) -> str | None:
    if not MODEL_NAME.fullmatch(found.alias):
        return "the alias is not a plain model name"
    if len(found.alias) > MAX_RELATION_NAME:
        return f"the alias is over {MAX_RELATION_NAME} characters"
    if found.alias in taken:
        return "another model already has the alias as its name"
    if len(files) != 1:
        return f"the model has {len(files)} SQL files named {found.name}.sql"
    return None


def _left(file: str, found: Aliased, reason: str) -> dict[str, object]:
    return {
        "file": file,
        "code": ALIAS_RULE,
        "field": f"{found.name}.config.alias",
        "value": found.alias,
        "reason": reason,
        "suggestion": (
            "give the model one short, precise name: rename its file, its yml "
            "entry and every ref() to it, then delete the alias"
        ),
    }


def _drop_alias(found: Aliased) -> bool:
    """Deletes the model's one `alias:` line from its yml with the comment lines
    right above it, and its `config:` line when nothing is left under it; False,
    changing nothing, when the yml does not hold exactly one such line."""
    lines = found.yml.read_text().splitlines(keepends=True)
    quoted = re.escape(found.alias)
    pattern = re.compile(
        rf"""^[ \t]*alias:[ \t]*(?:{quoted}|"{quoted}"|'{quoted}')[ \t]*(?:#.*)?\s*$"""
    )
    matches = [index for index, line in enumerate(lines) if pattern.match(line)]
    if len(matches) != 1:
        return False
    (index,) = matches
    indent = _indent(lines[index])
    start, end = index, index + 1
    while (
        start > 0
        and lines[start - 1].lstrip().startswith("#")
        and _indent(lines[start - 1]) == indent
    ):
        start -= 1
    config = CONFIG_LINE.match(lines[start - 1]) if start > 0 else None
    if config and len(config.group(1)) < indent:
        following = next(
            (
                line
                for line in lines[end:]
                if line.strip() and not line.lstrip().startswith("#")
            ),
            "",
        )
        if _indent(following) <= len(config.group(1)):
            start -= 1
    del lines[start:end]
    found.yml.write_text("".join(lines))
    return True


def _indent(line: str) -> int:
    return len(line) - len(line.lstrip(" \t"))


def _own_text(root: Path, locked: frozenset[str]) -> Iterator[Path]:
    transform = root / TRANSFORM
    if transform.is_dir():
        for path in _files(transform, TEXT_SUFFIXES):
            if path.relative_to(root).as_posix() not in locked:
                yield path
    conventions = root / CONVENTIONS
    if conventions.is_file() and not conventions.is_symlink():
        yield conventions


def _rewrite_mentions(
    root: Path, names: Mapping[str, str], locked: frozenset[str]
) -> None:
    mention = re.compile(r"\b(" + "|".join(map(re.escape, names)) + r")\b")
    for path in _own_text(root, locked):
        ensure_inside(root, path)
        try:
            text = path.read_text()
        except UnicodeError:
            continue
        rewritten = mention.sub(lambda match: names[match.group(1)], text)
        if rewritten != text:
            path.write_text(rewritten)


def _rewrite_fills(root: Path, names: Mapping[str, str]) -> None:
    """A project's own filler a template's contract reads, renamed in the lock's
    fill:<contract>=<filler> edit as in the staging adapters."""
    installed = read_lock(root)
    fill = re.compile(r"^(fill:[a-z0-9_]+=)([a-z0-9_]+)$")

    def renamed(edit: str) -> str:
        match = fill.match(edit)
        if match and match.group(2) in names:
            return match.group(1) + names[match.group(2)]
        return edit

    changed = {
        template_id: replace(entry, edits=tuple(renamed(e) for e in entry.edits))
        for template_id, entry in installed.items()
    }
    if changed != installed:
        write_lock(root, changed)


def _aliases_elsewhere(
    root: Path, folders: list[Path], locked: frozenset[str]
) -> Iterator[dict[str, object]]:
    """An alias set where the migration does not rewrite it: a model's SQL or
    dbt_project.yml."""
    for folder in folders:
        for path in _files(folder, (".sql",)):
            file = path.relative_to(root).as_posix()
            if file in locked:
                continue
            try:
                text = path.read_text()
            except UnicodeError:
                continue
            if SQL_ALIAS.search(text):
                yield _left(
                    file,
                    Aliased(path, path.stem, "config(alias=...)"),
                    "the model's SQL sets the alias",
                )
    project = root / DBT_PROJECT
    if project.is_file() and PROJECT_ALIAS.search(project.read_text()):
        yield _left(
            DBT_PROJECT,
            Aliased(project, "models", "+alias"),
            "dbt_project.yml sets an alias",
        )
