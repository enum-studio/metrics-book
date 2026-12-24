"""Check the types of project inputs before opening them."""

import errno
import stat
from collections.abc import Iterator
from os.path import lexists
from pathlib import Path

from metrics_book.definition_digest import DefinitionError, definition_files
from metrics_book.output import codes
from metrics_book.output.refusal import Refusal, RefusalError
from metrics_book.project import ProjectError


class ProjectInputError(ProjectError, RefusalError):
    def __init__(self, path: Path, refusal: Refusal) -> None:
        self.path = path
        RefusalError.__init__(self, [refusal], refusal.rule)
        self.field, self.value, self.suggestion = (
            refusal.field,
            refusal.value,
            refusal.suggestion,
        )


def definition_inputs(root: Path, folder: str) -> Iterator[Path]:
    """The digest's selected files with the project reader's refusal contract."""
    try:
        if lexists(root / folder):
            yield from definition_files(root, folder)
    except DefinitionError as error:
        raise ProjectInputError(
            root / error.path,
            Refusal(
                codes.PROJECT_INPUT_TYPE,
                error.path,
                str(root / error.path),
                "Use regular definition files and directories without links",
                f"Replace {error.path} itself without following links, "
                "then restore regular project files.",
            ),
        ) from error


PROJECT_FILES = (
    "stack.yml",
    "shell.yml",
    "styles.css",
    "secrets.yml",
    "warehouse_drops.yml",
    "access/assignments.yml",
    "access/service_accounts.yml",
    "access/apps.yml",
)


PAGE_DIRECTORIES = (
    "goals",
    "pages",
    "layouts",
    "blocks",
    "shell",
    "actions",
    "records",
    "connections",
    "apps",
    "handlers",
    "alerts",
    "palettes",
    "brand",
    "semantic/areas",
)


def project_file_findings(root: Path) -> list[dict[str, object]]:
    findings: list[dict[str, object]] = []
    refused: set[Path] = set()
    # mb check runs in the core's repository too, whose apps/ is source code.
    folders = [
        folder
        for folder in PAGE_DIRECTORIES
        if folder not in ("apps", "handlers") or lexists(root / "stack.yml")
    ]
    directories = set(folders)
    names = list(PROJECT_FILES)
    for relative in folders:
        base = root / relative
        names.append(relative)
        if base.is_dir() and not base.is_symlink():
            for folder, children, files in base.walk(on_error=_unreadable_path):
                directories.update(
                    (folder / child).relative_to(root).as_posix() for child in children
                )
                names.extend(
                    (folder / name).relative_to(root).as_posix()
                    for name in [*children, *files]
                )
    for name in names:
        parts = Path(name).parts
        for depth in range(1, len(parts) + 1):
            path = root.joinpath(*parts[:depth])
            if path in refused:
                break
            parent = depth < len(parts) or name in directories
            try:
                mode = path.stat().st_mode
                if path.is_symlink() and name not in PROJECT_FILES:
                    value = "symlink in project definitions"
                elif not path.resolve().is_relative_to(root.resolve()):
                    value = "symlink outside the project"
                elif (parent and stat.S_ISDIR(mode)) or (
                    not parent and stat.S_ISREG(mode)
                ):
                    continue
                elif parent:
                    value = "parent is not a directory"
                elif stat.S_ISDIR(mode):
                    value = "symlink to directory" if path.is_symlink() else "directory"
                else:
                    value = "fifo" if stat.S_ISFIFO(mode) else "special file"
            except FileNotFoundError:
                if not lexists(path):
                    continue
                value = "dangling symlink"
            except OSError as error:
                value = {
                    errno.ELOOP: "link loop",
                    errno.ENOTDIR: "parent is not a directory",
                }.get(error.errno or 0, "unreadable path")
            field = path.relative_to(root).as_posix()
            affected = [
                name
                for name in PROJECT_FILES
                if name == field or name.startswith(field + "/")
            ]
            rule = (
                "Use a directory inside the project"
                if parent
                else "Use a regular file inside the project"
            )
            findings.append(
                dict(
                    file=str(path),
                    line=0,
                    what=rule,
                    code=codes.PROJECT_INPUT_TYPE,
                    field=field,
                    value=value,
                    rule=rule,
                    suggestion=(
                        f"Move {field} itself aside without following links. "
                        "Do not recreate it. Use mb access for people's access."
                        if affected == ["access/assignments.yml"]
                        else f"Move {field} itself aside without following links, "
                        f"then restore {field} "
                        "as a directory with regular project files."
                        if parent
                        else "Move the blocking file, directory or link aside, "
                        "then create "
                        "regular project files at the affected paths."
                    ),
                )
            )
            refused.add(path)
            break
    return findings


def require_project_files(root: Path) -> None:
    walk = (
        root.walk(on_error=_unreadable_path) if (root / "stack.yml").is_file() else ()
    )
    for folder, directories, names in walk:
        for name in [*directories, *names]:
            relative = (folder / name).relative_to(root).as_posix()
            control = next(
                (
                    char
                    for char in relative
                    if ord(char) < 32 or 127 <= ord(char) <= 159
                ),
                None,
            )
            if control is not None:
                raise RefusalError(
                    [
                        Refusal(
                            codes.PROJECT_UNUSABLE,
                            ascii(relative)[1:-1],
                            f"U+{ord(control):04X}",
                            "Project paths cannot contain control characters.",
                            "Rename the path without control characters.",
                        )
                    ],
                    message=f"{ascii(relative)[1:-1]}: project paths cannot contain "
                    f"control characters (U+{ord(control):04X})",
                    exit_code=1,
                )
        directories[:] = [
            name
            for name in directories
            if name not in {".git", "__pycache__"}
            and not (folder == root and name in {".venv", "node_modules"})
            and not (folder == root / ".metrics_book" and name == "state")
        ]
    findings = project_file_findings(root)
    if findings:
        raise RefusalError(
            [
                Refusal(
                    str(f["code"]),
                    str(f["field"]),
                    str(f["value"]),
                    str(f["rule"]),
                    str(f["suggestion"]),
                )
                for f in findings
            ]
        )


def _unreadable_path(error: OSError) -> None:
    raise error
