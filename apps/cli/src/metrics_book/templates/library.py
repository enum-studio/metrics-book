"""Where the templates are, and what a template.yml says."""

from collections.abc import Iterator, Mapping
from dataclasses import dataclass, field, fields
from pathlib import Path, PurePosixPath
from typing import Literal

from metrics_book.output import codes
from metrics_book.output.refusal import refuse
from metrics_book.project import ProjectError, parse_yaml
from metrics_book.templates import TemplateError
from metrics_book.templates.generated import generated
from metrics_book.templates.paths import check_relative, project_path

MANIFEST = "template.yml"
# Filled with the core's templates/ by the build hook (apps/cli/hatch_build.py) when
# the wheel is built. A checkout has no copy of its own to go stale.
PACKAGED = Path(__file__).parent / "library"
EDIT_PREFIX = "hub_package:"


@dataclass(frozen=True)
class Part:
    name: str
    source: str | None = None
    destination: str | None = None
    kind: Literal[
        "copy",
        "service_accounts",
        "policy_tags",
        "shell",
        "labels",
        "domains",
        "evaluator_exceptions",
    ] = "copy"
    phase: int = 2
    """The phase that adds the part's files: 2 for a part that has them today."""
    sample: bool = False


@dataclass(frozen=True)
class HubPackage:
    """A package from the dbt hub that the template's models call."""

    package: str
    version: str

    @property
    def edit(self) -> str:
        """How templates.lock.yml names the entry when install added it."""
        return f"{EDIT_PREFIX}{self.package}@{self.version}"

    @classmethod
    def from_edit(cls, edit: str) -> "HubPackage | None":
        """The entry an edit name stands for, or None for any other edit."""
        package, at, version = edit.removeprefix(EDIT_PREFIX).rpartition("@")
        return cls(package, version) if edit.startswith(EDIT_PREFIX) and at else None


@dataclass(frozen=True)
class Template:
    id: str
    version: int
    description: str
    parts: tuple[Part, ...]
    root: Path
    hub_packages: tuple[HubPackage, ...] = ()
    sample: bool = False

    fills: Mapping[str, str] = field(default_factory=dict)
    sample_fills: Mapping[str, str] = field(default_factory=dict)

    def files(self, *, sample: bool = True) -> dict[str, Path]:
        """Each file the template installs, by where it goes in a project.

        Raises when a destination leaves the project, or when the template holds a
        symlink: a link would be copied as a file with its target's content.
        """
        found: dict[str, Path] = {}
        owners: dict[str, Part] = {}
        for part in self.parts:
            if (
                part.kind
                in {
                    "service_accounts",
                    "policy_tags",
                    "shell",
                    "labels",
                    "domains",
                    "evaluator_exceptions",
                }
                or part.source is None
                or part.destination is None
            ):
                continue
            whose = f"{MANIFEST} part {part.name} destination "
            check_relative(part.destination, whose)
            source = project_path(self.root, part.source)
            destination = PurePosixPath(part.destination)
            # A part names a folder, or one file that lands in destination by name.
            if source.is_file():
                paths, base = [source], source.parent
            else:
                paths, base = sorted(_files_under(source, self.root.resolve())), source
            for path in paths:
                relative = path.relative_to(base).as_posix()
                if path.is_symlink():
                    raise TemplateError(
                        f"template {self.id} holds a symlink, {part.source}/"
                        f"{relative}. A template holds files and folders only."
                    )
                target = (destination / relative).as_posix()
                owner = owners.get(target)
                if owner is not None and owner.sample != part.sample:
                    raise TemplateError(
                        f"{target} is claimed by parts {owner.name} and {part.name}"
                    )
                owners[target] = part
                if sample or not part.sample:
                    found[target] = path
        return found

    def sample_files(self) -> dict[str, Path]:
        core = self.files(sample=False)
        return {
            path: source for path, source in self.files().items() if path not in core
        }


def library_root() -> Path:
    """The library installed with this mb, or its own checkout's during development.

    Never a folder around the working directory or the project: an mb that is
    neither a wheel with its library nor a source checkout refuses.
    """
    if PACKAGED.is_dir():
        return PACKAGED
    source = Path(__file__).resolve()
    # mb run from a core checkout reads that checkout's templates wherever the
    # project is, beside the core or inside it.
    if source.as_posix().endswith("/apps/cli/src/metrics_book/templates/library.py"):
        return source.parents[5] / "templates"
    raise TemplateError(
        "this mb carries no template library; install the metrics-book wheel, "
        "which ships it"
    )


def installed_templates() -> list[Template]:
    """The library installed with this mb, independent of the project or its parents."""
    root = library_root()
    return [load_template(path.parent) for path in sorted(root.glob(f"*/{MANIFEST}"))]


def find_template(template_id: str) -> Template:
    templates = {template.id: template for template in installed_templates()}
    if template_id not in templates:
        known = ", ".join(sorted(templates)) or "none"
        raise TemplateError(f"no template called {template_id}; this mb has: {known}")
    return templates[template_id]


def load_template(folder: Path) -> Template:
    """Reads folder/template.yml, a file of the core's own that a test loads."""
    try:
        document = parse_yaml(
            f"{folder.name}/{MANIFEST}", (folder / MANIFEST).read_text(newline="")
        )
    except ProjectError as error:
        raise TemplateError(str(error)) from None
    for entry in document["parts"]:
        for key in sorted(entry.keys() - {item.name for item in fields(Part)}):
            raise refuse(
                codes.TEMPLATE_REFUSED,
                f"{MANIFEST}: unknown part key {key}",
                field=f"{MANIFEST}.parts",
                value=key,
                suggestion="Use only the declared fields of a template part.",
            )
    try:
        parts = tuple(Part(**entry) for entry in document["parts"])
    except TypeError as error:
        raise refuse(
            codes.TEMPLATE_REFUSED,
            f"{MANIFEST}: invalid part: {error}",
            field=f"{MANIFEST}.parts",
            suggestion="Use the declared fields and types of a template part.",
        ) from error
    return Template(
        id=document["id"],
        version=document["version"],
        description=" ".join(document["description"].split()),
        parts=parts,
        root=folder,
        sample=document.get("sample") is True,
        fills=document.get("fills", {}),
        sample_fills=document.get("sample_fills", {}),
        hub_packages=tuple(
            HubPackage(**entry) for entry in document.get("hub_packages", [])
        ),
    )


def _files_under(folder: Path, root: Path) -> Iterator[Path]:
    for path in folder.rglob("*"):
        if not generated(path.relative_to(root).parts) and (
            path.is_file() or path.is_symlink()
        ):
            yield path
