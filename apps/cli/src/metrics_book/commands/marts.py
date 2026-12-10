"""Build the project's marts on this machine, read their layout, compare two builds."""

import json
import time
from pathlib import Path
from typing import Annotated

import typer

from metrics_book import lake
from metrics_book.commands import JsonOption, project_unusable
from metrics_book.conventions.exceptions import Exceptions
from metrics_book.conventions.groups import default_style_paths
from metrics_book.conventions.load import load_conventions
from metrics_book.conventions.model import DEFAULTS, Conventions
from metrics_book.dbt_rules.evaluator import EVALUATOR_PACKAGE
from metrics_book.dbt_rules.harness import HarnessError, dev_harness
from metrics_book.dbt_rules.modes import has_seeds
from metrics_book.dbt_rules.rules import layout_failures
from metrics_book.marts import (
    MartDifference,
    MartUnreadableError,
    column_names,
    compare_marts,
    export,
    glob_free,
    mart_files,
    mart_layouts,
)
from metrics_book.output import codes
from metrics_book.output.refusal import Refusal, RefusalError, refuse
from metrics_book.output.result import Result, emit, refusing
from metrics_book.project import ProjectError, load_project

app = typer.Typer(
    help="Build the project's marts on sample data on this machine, read how "
    "each is laid out, and compare two builds row by row.",
    no_args_is_help=True,
)
# The dbt manifest of the build, beside its marts: which model wrote each mart.
MANIFEST = "manifest.json"

Folder = Annotated[
    Path,
    typer.Argument(
        help="A folder of marts as mb marts build wrote it: <mart>/<n>.parquet."
    ),
]


def _glob_free(path: Path, field: str) -> None:
    """DuckDB reads *, ? and [ in a file path as a glob, so such a path could
    read files it does not name."""
    if not glob_free(path):
        raise refuse(
            codes.MARTS_PATH_GLOB,
            "A marts path holds no *, ? or [: DuckDB reads them as a glob",
            field=field,
            value=str(path),
            suggestion="Use a folder and mart names without *, ? or [",
            exit_code=2,
        )


def _folder(path: Path, field: str) -> Path:
    _glob_free(path, field)
    marts = mart_files(path)
    if not marts:
        raise refuse(
            codes.MARTS_NOT_FOUND,
            "A marts folder holds one build's marts, each a folder of "
            "<n>.parquet files",
            field=field,
            value=str(path),
            suggestion=f"mb marts build --out {path} --json",
            exit_code=2,
        )
    for name, files in marts.items():
        _glob_free(path / name, field)
        for file in files:
            _glob_free(file, field)
    return path


def _unreadable(unreadable: MartUnreadableError) -> RefusalError:
    # The error's class only: its message can quote a row's value.
    return refuse(
        codes.MARTS_UNREADABLE,
        "Every mart's files are Parquet DuckDB reads",
        field=unreadable.name,
        value=unreadable.kind,
        suggestion="Build the folder again: mb marts build --out <empty folder> --json",
    )


def _known(
    a: Path, b: Path, regenerated: frozenset[str], differences: list[MartDifference]
) -> None:
    """A --regenerated name no mart has is a typo, never a column to ignore."""
    try:
        unknown = sorted(regenerated - (column_names(a) | column_names(b)))
    except MartUnreadableError as unreadable:
        raise _unreadable(unreadable) from None
    if not unknown:
        return
    changed = sorted(
        {
            column.column
            for each in differences
            if each.verdict == "differs"
            for column in each.columns
        }
    )
    raise refuse(
        codes.MARTS_UNKNOWN_COLUMN,
        "--regenerated names a column of the compared marts",
        field="--regenerated",
        value=", ".join(unknown),
        suggestion=(
            "Name one of the columns that changed: " + ", ".join(changed)
            if changed
            else "Leave out --regenerated: no mart differs"
        ),
        exit_code=2,
    )


def _style() -> tuple[Path, Conventions, frozenset[str], Exceptions]:
    """The transform folder and the project's style, as mb check reads them; the
    defaults outside a project or without a conventions.yml."""
    try:
        root = load_project().root
    except ProjectError:
        return Path.cwd() / "transform", DEFAULTS, frozenset(), Exceptions()
    loaded = load_conventions(root)
    if loaded is None:
        return root / "transform", DEFAULTS, frozenset(), Exceptions()
    return (
        root / "transform",
        loaded.conventions,
        default_style_paths(root),
        Exceptions(loaded.exceptions),
    )


@app.command("build")
@refusing(
    "marts build",
    (
        codes.MARTS_OUT_NOT_EMPTY,
        codes.MARTS_BUILD_FAILED,
        codes.MARTS_PATH_GLOB,
        codes.MARTS_UNREADABLE,
        *codes.SHARED,
    ),
)
def build(
    out: Annotated[
        Path,
        typer.Option(
            "--out",
            help="An empty or new folder for the marts and the build's manifest.",
            show_default=False,
        ),
    ],
    json_output: JsonOption = False,
) -> None:
    """Build every model on a throwaway DuckDB with the sample data, as mb check
    --all does, and keep the marts the build wrote in --out.

    The marts are built in a local DuckLake, as the runner builds them, and
    merged as the runner merges small files before it publishes. --out gets each
    mart's files as a published generation holds them: <mart>/<n>.parquet.

    The build runs on this machine and reaches no deployment. A project without a
    template's sample data builds on empty sources. Build once before a change and
    once after, then mb marts compare the two folders. The folder also gets the
    build's dbt manifest.json, which mb marts layout reads to tell which model
    wrote each mart.

    Example: mb marts build --out /tmp/marts-before --json
    """
    _glob_free(out, "--out")
    try:
        project = load_project().root
    except ProjectError as error:
        raise project_unusable(error) from error
    if out.exists() and (not out.is_dir() or any(out.iterdir())):
        raise refuse(
            codes.MARTS_OUT_NOT_EMPTY,
            "mb marts build writes only into an empty or new folder",
            field="--out",
            value=str(out),
            suggestion=f"mb marts build --out {out.parent / (out.name + '-2')} --json",
            exit_code=2,
        )
    started = time.monotonic()
    try:
        with dev_harness(project / "transform") as harness:
            harness.load_sample_rows()
            harness.dbt("parse")
            manifest = json.loads((harness.target / "manifest.json").read_text())
            harness.create_empty_sources(manifest)
            leave_out = ("--exclude", f"package:{EVALUATOR_PACKAGE}")
            # A model can read a seed, so the seeds load first, as in mb check.
            if has_seeds(manifest):
                harness.dbt("seed", *leave_out)
            harness.dbt("run", *leave_out)
            # The maintenance the runner does before publish, so the files are
            # the ones production would serve.
            lake.maintain(harness.lake)
            out.mkdir(parents=True, exist_ok=True)
            export(harness.lake, out)
            (out / MANIFEST).write_bytes((harness.target / MANIFEST).read_bytes())
    except HarnessError as error:
        raise refuse(
            codes.MARTS_BUILD_FAILED,
            str(error),
            field="transform",
            value=error.tool_exit_code,
            suggestion="Fix the model the output names, then mb check --json",
        ) from error
    try:
        layouts = mart_layouts(out)
    except MartUnreadableError as unreadable:
        raise _unreadable(unreadable) from None
    emit(
        "marts build",
        Result(
            changed=(str(out),),
            details={
                "out": str(out),
                "seconds": round(time.monotonic() - started, 1),
                "marts": [
                    {
                        "name": each.name,
                        "rows": each.rows,
                        "bytes": each.bytes,
                        "files": each.files,
                    }
                    for each in layouts
                ],
            },
        ),
        json_output=json_output,
        text=f"{len(layouts)} marts in {out}",
    )


@app.command("layout")
@refusing(
    "marts layout",
    (
        codes.MARTS_NOT_FOUND,
        codes.MARTS_DATE_UNORDERED,
        codes.MARTS_UNREADABLE,
        codes.MARTS_PATH_GLOB,
        *codes.SHARED,
    ),
)
def layout(folder: Folder, json_output: JsonOption = False) -> None:
    """Read each built mart's rows, row groups, bytes, files, median file size and
    which date column its row groups are in order of, and refuse a fact mart over
    one row group with none.

    A view reads every file's footer before it can skip the file, so a mart's
    file count is its read cost (docs/standards/performance.md).

    A date filter skips only the row groups whose dates miss it, so a fact read by
    date windows must be stored in date order. Which marts are held comes from the
    build's manifest.json and the project's conventions.yml, by the same rule
    mb check --all applies to the marts it builds: models.date_ordered_prefixes
    (fct_ by default), its off and exceptions, and template files kept to the
    default style. The files are read, never a row's values.

    Example: mb marts layout /tmp/marts-after --json
    """
    root, conventions, default_style, exceptions = _style()
    _folder(folder, "folder")
    try:
        layouts = mart_layouts(folder)
    except MartUnreadableError as unreadable:
        raise _unreadable(unreadable) from None
    manifest_file = folder / MANIFEST
    if not manifest_file.is_file():
        raise refuse(
            codes.MARTS_NOT_FOUND,
            "A marts folder from mb marts build holds the build's manifest.json",
            field="folder",
            value=str(folder),
            suggestion="mb marts build --out <empty folder> --json, then layout it",
            exit_code=2,
        )
    by_name = {each.name: each for each in layouts}
    failures = layout_failures(
        json.loads(manifest_file.read_text()),
        by_name,
        root,
        conventions=conventions,
        default_style=default_style,
        exceptions=exceptions,
    )
    refusals = tuple(
        Refusal(
            codes.MARTS_DATE_UNORDERED,
            each.subject,
            f"{by_name[each.subject].rows} rows in "
            f"{by_name[each.subject].row_groups} row groups; "
            + ", ".join(
                f"{date.column}: {date.overlapping_row_groups} overlapping"
                for date in by_name[each.subject].dates
            ),
            each.message,
            f"Set `sorted_by: <date>` in {each.subject}'s config, or end its final "
            "select with `order by <date>`, the date its dataset joins to the date "
            "dimension, then mb marts build again",
        )
        for each in failures
    )
    lines = [
        f"{each.name}: {each.rows} rows, {each.row_groups} row groups, "
        f"{each.bytes} bytes in {each.files} files "
        f"(median {each.median_file_bytes}), sorted by {each.sorted_by or '-'}"
        for each in layouts
    ]
    emit(
        "marts layout",
        Result(
            refusals=refusals,
            details={"folder": str(folder), "marts": [m.document() for m in layouts]},
        ),
        json_output=json_output,
        text="\n".join(lines),
    )


@app.command("compare")
@refusing(
    "marts compare",
    (
        codes.MARTS_NOT_FOUND,
        codes.MARTS_DIFFER,
        codes.MARTS_UNREADABLE,
        codes.MARTS_PATH_GLOB,
        codes.MARTS_UNKNOWN_COLUMN,
        *codes.SHARED,
    ),
)
def compare(
    a: Annotated[Path, typer.Argument(help="The marts folder of the build before.")],
    b: Annotated[Path, typer.Argument(help="The marts folder of the build after.")],
    regenerated: Annotated[
        list[str] | None,
        typer.Option(
            "--regenerated",
            help="A column made at load, new in every build, such as dlt's "
            "_dlt_id; repeat it for several.",
            show_default=False,
        ),
    ] = None,
    json_output: JsonOption = False,
) -> None:
    """Compare two builds' marts as sets of rows, whatever their order, and name
    each mart and column that differs, with counts and never a value.

    Each mart gets a verdict. same: the same rows. summation_noise: every row
    pairs with one in the other build by every column but its doubles, and each
    double is within 1e-12 of its pair: the order it was summed in.
    same_apart_from: only columns named with --regenerated changed, and nothing
    else moved beyond 1e-12. differs: anything else, an unnamed column that
    changed in every row included: the data cannot tell an id made at load from
    a real rewrite, so only you name it, such as a key built from dlt's
    _dlt_id, which is new on every load. A column whose type changed is
    listed under columns_retyped and compared as text. A numeric column gets the
    relative difference of its sums. Exits 1 when any mart differs, so a refactor
    that must keep every number can prove it. A file DuckDB cannot read is
    refused as marts.unreadable, and a --regenerated column no mart has as
    marts.unknown_column, so a misspelt name is never ignored.

    Example: mb marts compare /tmp/before /tmp/after --regenerated row_key
    """
    try:
        differences = compare_marts(
            _folder(a, "a"), _folder(b, "b"), frozenset(regenerated or ())
        )
    except MartUnreadableError as unreadable:
        raise _unreadable(unreadable) from None
    _known(a, b, frozenset(regenerated or ()), differences)
    refusals = tuple(
        Refusal(
            codes.MARTS_DIFFER,
            each.name,
            "missing in a"
            if each.rows_a is None
            else "missing in b"
            if each.rows_b is None
            else f"{each.only_in_a} rows only in a, {each.only_in_b} only in b; "
            + ", ".join(
                [column.column for column in each.columns]
                + [f"{name} retyped" for name, _, _ in each.columns_retyped]
                + [f"{name} only in a" for name in each.columns_only_in_a]
                + [f"{name} only in b" for name in each.columns_only_in_b]
            ),
            "A change that must keep every number keeps every mart's rows",
            "Find the change in the listed columns' models; if it is meant, "
            "say so in the pull request's expected_changes",
        )
        for each in differences
        if each.verdict == "differs"
    )
    emit(
        "marts compare",
        Result(
            refusals=refusals,
            details={
                "a": str(a),
                "b": str(b),
                "marts": [each.document() for each in differences],
            },
        ),
        json_output=json_output,
        text="\n".join(f"{each.name}: {each.verdict}" for each in differences),
    )
