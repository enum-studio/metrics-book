import argparse
import os
import subprocess
import sys
from collections.abc import Sequence
from pathlib import Path

from metrics_book.checks.registry import Invocation
from metrics_book.checks.tools import SQLFMT, words
from metrics_book.conventions.groups import default_style_paths
from metrics_book.conventions.load import Loaded, load_conventions
from metrics_book.conventions.model import DEFAULTS
from metrics_book.dbt_rules.projects import conventions_root, dbt_project_of
from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError, refuse
from metrics_book.templates import TemplateError


def format_invocations(
    root: Path,
    paths: Sequence[Path],
    flags: tuple[str, ...] = (),
    *,
    loaded: Loaded | None,
) -> list[Invocation]:
    """sqlfmt runs for paths under root; loaded is root's conventions, or None."""
    root = root.absolute()
    relative = {p: Path(os.path.abspath(root / p)) for p in paths}
    for path in relative.values():
        if not path.is_relative_to(root) or not path.resolve().is_relative_to(
            root.resolve()
        ):
            raise refuse(
                codes.FORMAT_PATH_OUTSIDE,
                "A path is outside the project.",
                field="paths",
                value=str(path),
                suggestion="Choose files inside the project",
            )
    if loaded is None:
        return [
            Invocation(
                "sqlfmt", "format", (*words(SQLFMT), *flags, "--", *map(str, paths))
            )
        ]
    try:
        defaults = default_style_paths(root)
    except TemplateError as error:
        raise refuse(
            codes.TEMPLATE_REFUSED,
            str(error),
            field="templates.lock.yml",
            suggestion="Restore templates.lock.yml from git or reinstall the template",
        ) from error
    return [
        Invocation(
            name,
            "format",
            (
                *words(SQLFMT),
                "--line-length",
                str(length),
                *flags,
                "--",
                *map(str, group),
            ),
        )
        for name, length, default in (
            ("sqlfmt", loaded.conventions.line_length, False),
            ("sqlfmt templates", DEFAULTS.line_length, True),
        )
        if (
            group := [
                p
                for p in paths
                if (relative[p].relative_to(root).as_posix() in defaults) == default
            ]
        )
    ]


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Format SQL by project conventions.")
    parser.add_argument("--check", action="store_true")
    parser.add_argument("paths", nargs="+", type=Path)
    arguments = parser.parse_args(argv)
    by_root: dict[Path, list[Path]] = {}
    # Formatters never write through a symlink, as in mb fmt; the file it names is
    # checked on its own path when it is ours.
    for path in (p for p in arguments.paths if not p.is_symlink()):
        project = dbt_project_of(path)
        root = conventions_root(project) if project else Path.cwd()
        by_root.setdefault(root, []).append(path.absolute())
    planned: list[tuple[Invocation, bool]] = []
    try:
        for root, paths in by_root.items():
            loaded = load_conventions(root)
            planned.extend(
                (invocation, loaded is not None)
                for invocation in format_invocations(
                    root,
                    paths,
                    ("--check",) if arguments.check else (),
                    loaded=loaded,
                )
            )
    except (RefusalError, TemplateError) as error:
        print(error, file=sys.stderr)
        return 1
    if len(planned) == 1 and not planned[0][1]:
        # Replacing this process preserves the legacy streams and exit status.
        os.execv(planned[0][0].argv[0], planned[0][0].argv)
    exit_code = 0
    for invocation, house_style in planned:
        completed = subprocess.run(
            invocation.argv, stdin=subprocess.DEVNULL, capture_output=True, check=False
        )
        prefix = f"{invocation.name}: ".encode() if house_style else b""
        for stream, output in (
            (sys.stdout.buffer, completed.stdout),
            (sys.stderr.buffer, completed.stderr),
        ):
            stream.write(
                b"".join(prefix + line for line in output.splitlines(keepends=True))
            )
        if completed.returncode:
            exit_code = max(exit_code, completed.returncode, 1)
    return exit_code


if __name__ == "__main__":
    raise SystemExit(main())
