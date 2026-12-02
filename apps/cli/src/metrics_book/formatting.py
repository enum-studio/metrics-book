"""The formatter definitions and planning shared by mb fmt and project edits."""

from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

from metrics_book.checks.brand import is_brand_svg
from metrics_book.checks.files import (
    in_node_repository,
    is_dbt_sql,
    is_prettier_file,
    is_python,
    is_shell,
)
from metrics_book.checks.palette import PALETTES, is_report
from metrics_book.checks.perf import PERF_RULES, is_rules_file
from metrics_book.checks.registry import Invocation
from metrics_book.checks.tools import (
    BRAND_FONTS,
    BRAND_FORMAT,
    PRETTIER,
    RUFF_FORMAT,
    SHFMT,
    SQLFMT,
    words,
)
from metrics_book.conventions.load import load_conventions
from metrics_book.dbt_rules.format import format_invocations
from metrics_book.perf.format import needs_rules


@dataclass(frozen=True)
class Formatter:
    name: str
    argv: tuple[str, ...]
    write_flags: tuple[str, ...]
    check_flags: tuple[str, ...]
    owns: Callable[[Path], bool]


# The same commands as the checks of the same names, so mb fmt works in a project
# with no uv workspace and no Node, and prettier only where a package.json is.
FORMATTERS = (
    Formatter(
        "metric_descriptions",
        words("{python} -m metrics_book.semantic_rules.format"),
        (),
        ("--check",),
        lambda path: path.suffix == ".aml",
    ),
    Formatter("ruff", words(RUFF_FORMAT), (), ("--check",), is_python),
    Formatter("sqlfmt", words(SQLFMT), (), ("--check",), is_dbt_sql),
    Formatter("brand_svg", words(BRAND_FORMAT), (), ("--check",), is_brand_svg),
    Formatter("shfmt", words(SHFMT), ("-w",), ("-d",), is_shell),
    Formatter("fonts", words(BRAND_FONTS), ("--write",), (), is_report),
    Formatter(
        "prettier",
        words(PRETTIER),
        ("--write",),
        ("--check",),
        lambda path: is_prettier_file(path) and not is_rules_file(path),
    ),
    Formatter(
        "palettes", words(PALETTES), ("--write", "--json"), ("--json",), is_report
    ),
    Formatter(
        "perf_rules",
        words(PERF_RULES),
        ("--write", "--json"),
        ("--json",),
        needs_rules,
    ),
)


def format_plan(
    root: Path,
    files: list[Path],
    *,
    check: bool = False,
    context: Path | None = None,
) -> list[Invocation]:
    """Plan the same formatters and settings as mb fmt for explicit files."""
    return [
        invocation
        for formatter in FORMATTERS
        if (
            owned := [
                file
                for file in files
                if (
                    in_node_repository(formatter.owns, root=context or root)(file)
                    if formatter.name == "prettier"
                    else formatter.owns(file)
                )
                and not (root / file).is_symlink()
                and ((root / file).is_file() or formatter.name == "perf_rules")
            ]
        )
        for invocation in (
            format_invocations(
                root,
                owned,
                ("--check",) if check else (),
                loaded=load_conventions(context or root),
            )
            if formatter.name == "sqlfmt"
            else [
                Invocation(
                    formatter.name,
                    "format",
                    (
                        *formatter.argv,
                        *(formatter.check_flags if check else formatter.write_flags),
                        "--",
                        *(file.as_posix() for file in owned),
                    ),
                )
            ]
        )
    ]
