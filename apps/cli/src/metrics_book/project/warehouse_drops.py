"""The reviewed, optional list of warehouse objects a project allows to drop."""

import math
import os
import re
import stat
from dataclasses import asdict, dataclass
from pathlib import Path

import yaml

from metrics_book.output import codes
from metrics_book.output.refusal import Refusal
from metrics_book.project import ProjectError, parse_yaml, schema_errors
from metrics_book.project.writes import read_writes
from metrics_book.templates import TemplateError
from metrics_book.templates.paths import project_path

FILE = "warehouse_drops.yml"
MAX_BYTES = 256 * 1024
NAME = re.compile(r"[a-z][a-z0-9_]{0,62}\Z")
RAW = re.compile(r"raw_(?=.{1,59}\Z)[a-z][a-z0-9]*(?:_[a-z0-9]+)*\Z")
HEADER = (
    "# Written by mb templates remove. Reviewing this list in a pull request is what\n"
    "# allows prune to drop these warehouse objects. Delete an entry to keep them.\n"
    "# Applying is one shot by id. Changing an id or losing history means the entry\n"
    "# runs again.\n"
    "# A listed raw schema also drops tables named by its dlt _dlt_version metadata;\n"
    "# other tables block the entry. Raw pipelines are listed by schema to reload.\n"
    "# Published record types may be listed as raw_records relations.\n"
    "# Prune cannot see run-time names or every dynamic reader. Review those uses.\n"
    "# There is no warehouse backup. Reload recovers only rows still in the source;\n"
    "# source-deleted rows and rows a person added are lost for good.\n"
)


class DropsError(ProjectError):
    def __init__(
        self,
        field: str,
        value: object,
        rule: str,
        *,
        file: str = FILE,
        suggestion: str | None = None,
    ) -> None:
        self.refusal = Refusal(
            codes.WAREHOUSE_DROPS_INVALID,
            field,
            value
            if isinstance(value, (str, int, float))
            and (not isinstance(value, float) or math.isfinite(value))
            else type(value).__name__,
            rule,
            suggestion or f"Correct {file}: {field}: {rule}",
        )
        super().__init__(f"{file}: {field}: {rule}")


@dataclass(frozen=True)
class DropEntry:
    id: str
    reason: str
    schemas: tuple[str, ...]
    relations: tuple[tuple[str, str], ...]


def validate_names(entry: DropEntry) -> None:
    if not entry.schemas and not entry.relations:
        raise DropsError("drops", entry.id, "List at least one schema or relation.")
    for schema in entry.schemas:
        if not isinstance(schema, str) or not RAW.fullmatch(schema):
            raise DropsError(
                "schemas", schema, "Only raw_<pipeline> schemas may be dropped."
            )
    for schema, name in entry.relations:
        if not isinstance(schema, str) or schema not in (
            "staging",
            "intermediate",
            "raw_records",
        ):
            raise DropsError(
                "relations.schema",
                schema,
                "Only staging, intermediate and raw_records relations may be dropped.",
                suggestion=f"Correct {FILE}: list raw_<pipeline> under schemas "
                "instead, so dlt metadata is removed with its tables.",
            )
        if not isinstance(name, str) or not NAME.fullmatch(name):
            raise DropsError(
                "relations.name",
                name,
                "Use one lowercase SQL identifier of at most 63 characters.",
            )


def load_drops(root: Path, *, check_live: bool = False) -> tuple[DropEntry, ...]:
    path = root / FILE
    try:
        descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return ()
    except OSError as error:
        raise DropsError(
            FILE, "unsafe file", "Use a regular file, never a symlink."
        ) from error
    info = os.fstat(descriptor)
    if not stat.S_ISREG(info.st_mode):
        os.close(descriptor)
        raise DropsError(
            FILE,
            "non-file",
            "Use a regular warehouse_drops.yml file.",
            suggestion="mkdir -p .metrics_book/state && mv warehouse_drops.yml "
            ".metrics_book/state/warehouse_drops_$(date +%s)",
        )
    with os.fdopen(descriptor, "rb") as stream:
        if not stat.S_ISREG(info.st_mode) or info.st_size > MAX_BYTES:
            raise DropsError(
                FILE, info.st_size, "Use a regular file bounded to 256 KiB."
            )
        data = stream.read(MAX_BYTES + 1)
    if len(data) > MAX_BYTES:
        raise DropsError(FILE, len(data), "The limit is 256 KiB.")
    try:
        document = parse_yaml(FILE, data.decode("utf-8"))
    except (ProjectError, UnicodeError) as error:
        raise DropsError(
            FILE, "invalid YAML", "Use UTF-8 YAML following the warehouse_drops schema."
        ) from error
    errors = schema_errors(document, "warehouse_drops")
    if errors:
        problem = errors[0]
        raise DropsError(
            ".".join(str(p) for p in problem.absolute_path) or FILE,
            problem.instance,
            "Use version: 1 and a drops list with id, reason, schemas and relations.",
        )
    entries: list[DropEntry] = []
    for index, item in enumerate(document["drops"]):
        entry = DropEntry(
            item["id"],
            item["reason"],
            tuple(item["schemas"]),
            tuple((r["schema"], r["name"]) for r in item["relations"]),
        )
        validate_names(entry)
        if any(old.id == entry.id for old in entries):
            raise DropsError(f"drops[{index}].id", entry.id, "Each id must be unique.")
        if check_live:
            installed = (
                {
                    p.name.casefold()
                    for p in (root / "pipelines").iterdir()
                    if (p / "__init__.py").is_file()
                }
                if (root / "pipelines").is_dir()
                else set()
            )
            if any(
                s[4:].casefold() in installed
                for s in (
                    *entry.schemas,
                    *(
                        schema
                        for schema, _ in entry.relations
                        if schema.startswith("raw_")
                    ),
                )
            ):
                raise DropsError(
                    f"drops[{index}].schemas",
                    entry.id,
                    "A listed pipeline is still under pipelines/.",
                )
            current = current_relations(root)
            current |= {
                ("raw_records", definition.name)
                for definition in read_writes(root, "records")
                if definition.document.get("publish") is True
            }
            if current & set(entry.relations) or any(
                s in entry.schemas for s, _ in current
            ):
                raise DropsError(
                    f"drops[{index}].relations",
                    entry.id,
                    "A current model file still builds a listed relation.",
                )
        entries.append(entry)
    return tuple(entries)


def current_relations(root: Path) -> set[tuple[str, str]]:
    return set(model_files(root))


def model_path(root: Path, relative: str, *, file: str | None = None) -> Path:
    try:
        return project_path(root, relative)
    except TemplateError as error:
        raise DropsError(
            "relations",
            relative,
            "Model files must stay inside the project without symlinks.",
            file=file or relative,
        ) from error


def model_files(
    root: Path, *, excluded: set[str] | None = None
) -> dict[tuple[str, str], set[str]]:
    result: dict[tuple[str, str], set[str]] = {}
    root = root.resolve()
    excluded = excluded or set()
    project_file = model_path(root, "transform/dbt_project.yml")
    config = (
        parse_yaml("transform/dbt_project.yml", project_file.read_text())
        if project_file.is_file()
        else {}
    )
    if not isinstance(config, dict):
        raise DropsError(
            "models",
            config,
            "Use a dbt project mapping.",
            file="transform/dbt_project.yml",
        )
    paths = config.get("model-paths", ["models"])
    if not isinstance(paths, list) or not all(isinstance(p, str) for p in paths):
        raise DropsError(
            "relations",
            "model-paths",
            "Model paths must be a list of relative paths.",
            file="transform/dbt_project.yml",
        )
    package = config.get("name")
    project_models = config.get("models", {})
    if not isinstance(project_models, dict):
        raise DropsError(
            "models",
            project_models,
            "Use a mapping of project model configurations.",
            file="transform/dbt_project.yml",
        )
    project_models = project_models.get(package, {})
    if not isinstance(project_models, dict):
        raise DropsError(
            "models",
            project_models,
            "Use a mapping of project model configurations.",
            file="transform/dbt_project.yml",
        )
    for model_directory in paths:
        folder = model_path(
            root, "transform/" + model_directory, file="transform/dbt_project.yml"
        )
        properties_config: dict[str, dict[str, object]] = {}
        properties_files: dict[str, str] = {}
        for properties_source in sorted(
            p for p in folder.rglob("*") if p.suffix in (".yml", ".yaml")
        ):
            properties_relative = properties_source.relative_to(root).as_posix()
            if properties_relative in excluded:
                continue
            properties = model_path(root, properties_relative)
            try:
                document = yaml.safe_load(properties.read_text())
            except yaml.YAMLError as error:
                raise DropsError(
                    "relations",
                    properties.name,
                    "Repair the model properties YAML before listing drops.",
                    file=properties_relative,
                ) from error
            if document is None:
                continue
            if not isinstance(document, dict) or not isinstance(
                document.get("models", []), list
            ):
                raise DropsError(
                    "models",
                    properties_relative,
                    "Use a properties mapping with a models list.",
                    file=properties_relative,
                )
            for model in document.get("models", []):
                if (
                    not isinstance(model, dict)
                    or not isinstance(model.get("name"), str)
                    or not isinstance(model.get("config", {}), dict)
                ):
                    raise DropsError(
                        "models",
                        properties_relative,
                        "Each model needs a name and a config mapping.",
                        file=properties_relative,
                    )
                properties_config[model["name"]] = model.get("config", {})
                properties_files[model["name"]] = properties_relative
        for candidate in folder.rglob("*.sql"):
            source_path = candidate.relative_to(root).as_posix()
            if source_path in excluded:
                continue
            path = model_path(root, source_path)
            relative = path.relative_to(folder)
            layer = next(
                (
                    part
                    for part in relative.parts
                    if part in ("staging", "intermediate", "marts")
                ),
                None,
            )
            selected: dict[str, object] = {}
            node: object = project_models
            for part in (*relative.parts[:-1], path.stem):
                if not isinstance(node, dict):
                    break
                selected.update(
                    {
                        k.lstrip("+"): v
                        for k, v in node.items()
                        if isinstance(k, str) and k.lstrip("+") in ("alias", "schema")
                    }
                )
                node = node.get(part, {})
            if isinstance(node, dict):
                selected.update(
                    {
                        k.lstrip("+"): v
                        for k, v in node.items()
                        if isinstance(k, str) and k.lstrip("+") in ("alias", "schema")
                    }
                )
            origins = {key: "transform/dbt_project.yml" for key in selected}
            properties_values = properties_config.get(path.stem, {})
            selected.update(properties_values)
            origins.update(
                {key: properties_files[path.stem] for key in properties_values}
            )
            text = path.read_text()
            for key in ("alias", "schema"):
                literal = re.search(rf"\b{key}\s*=\s*['\"]([a-z][a-z0-9_]*)['\"]", text)
                if literal:
                    selected[key] = literal[1]
                    origins[key] = source_path
                elif re.search(rf"\b{key}\s*=", text):
                    raise DropsError(
                        "relations",
                        key,
                        "Resolve dynamic model names before listing drops.",
                        file=source_path,
                    )
            alias = selected.get("alias", path.stem)
            schema = layer or selected.get("schema")
            if schema is None:
                continue
            if (
                not isinstance(alias, str)
                or not NAME.fullmatch(alias)
                or not isinstance(schema, str)
                or not NAME.fullmatch(schema)
            ):
                raise DropsError(
                    "relations",
                    path.name,
                    "Resolve model schema and alias before listing drops.",
                    file=origins.get(
                        "alias"
                        if not isinstance(alias, str) or not NAME.fullmatch(alias)
                        else "schema",
                        source_path,
                    ),
                )
            result.setdefault((schema, alias), set()).add(
                path.relative_to(root).as_posix()
            )
    return result


def write_drops(root: Path, entries: tuple[DropEntry, ...]) -> None:
    import yaml

    for entry in entries:
        validate_names(entry)
    document = {
        "version": 1,
        "drops": [
            {
                **asdict(entry),
                "schemas": list(entry.schemas),
                "relations": [{"schema": s, "name": n} for s, n in entry.relations],
            }
            for entry in entries
        ],
    }
    (root / FILE).write_text(HEADER + yaml.safe_dump(document, sort_keys=False))
