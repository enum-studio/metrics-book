"""mb fmt: apply every formatter to the files it owns."""

import hashlib
import time
from pathlib import Path
from typing import Annotated, NoReturn

import typer

from metrics_book.checks.changes import ChangesError, all_files
from metrics_book.checks.registry import Invocation
from metrics_book.checks.report import enter_repository_root, report, run_planned
from metrics_book.checks.runner import (
    CheckResult,
    Runner,
    format_result,
    subprocess_runner,
    tail,
)
from metrics_book.commands import DryRunOption, JsonOption
from metrics_book.formatting import FORMATTERS as FORMATTERS
from metrics_book.formatting import format_plan
from metrics_book.monitoring_paths import RUNTIME, RUNTIME_FILES
from metrics_book.output import codes
from metrics_book.output.dry_run import preview
from metrics_book.output.refusal import refuse
from metrics_book.output.result import refusing
from metrics_book.perf.format import roots_for, rules_path

runner: Runner = subprocess_runner
PRETTIER_LISTING = "--list-different"


def digests(root: Path, files: list[Path]) -> dict[Path, str]:
    return {
        file: hashlib.sha256((root / file).read_bytes()).hexdigest()
        for file in files
        if (root / file).is_file()
    }


@refusing(
    "fmt",
    (
        codes.FORMAT_RUN,
        codes.FORMAT_PATH_OUTSIDE,
        codes.TEMPLATE_REFUSED,
        codes.USAGE_CONFLICT,
        codes.REPOSITORY_NOT_FOUND,
    ),
)
def command(
    paths: Annotated[
        list[Path] | None,
        typer.Argument(
            help="Files or directories to format. Default: the whole repository."
        ),
    ] = None,
    check: Annotated[
        bool,
        typer.Option(
            "--check", help="Write nothing; fail if any file needs formatting."
        ),
    ] = False,
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Format Python with ruff, dbt SQL with sqlfmt, shell with shfmt, and the rest
    with prettier. Move metric aliases from Definition into Also called.

    The palette block of every report under a semantic root's apps/ is written
    from the project's palette (docs/design/palettes.md); a palette that breaks
    the rules, or a colour outside the block, is reported and left alone.

    Budget alert rules are generated from perf/budgets.yml when limits are
    configured. Without limits, no rules file is required. Projects write
    .metrics_book/stack/monitoring/rules.yml; the core writes
    stack/monitoring/rules.yml from the example limits.

    The rest is TypeScript, JSON, YAML and CSS, formatted only in a repository
    with a package.json at its root. Ruff and sqlfmt run from mb's own
    environment with the configs mb ships, as mb check runs them. shfmt runs in
    its pinned image and needs docker.

    Files come from Git, so ignored files are left alone. With --check nothing
    is written and the exit code is 1 if any file needs formatting. With --dry-run
    the formatters run on a copy, and the result holds the diff of what they would
    change. Prettier has no diff mode: it runs on the real tree, listing the files it
    would change as findings and in `changed`, and writes nothing.

    Example: mb fmt --dry-run --json
    """
    if check and dry_run:
        raise refuse(
            codes.USAGE_CONFLICT,
            "--check and --dry-run cannot be combined",
            field="--check",
            suggestion="--check writes nothing already; --dry-run shows the diff",
            exit_code=2,
        )
    # Relative paths mean the directory the command ran in, so resolve them before
    # moving to the root.
    given = [path.resolve() for path in paths or []]
    root = enter_repository_root().resolve()
    try:
        within = tuple(path.relative_to(root) for path in given)
    except ValueError as error:
        raise refuse(
            codes.FORMAT_PATH_OUTSIDE,
            "A path is outside the repository.",
            field="paths",
            value=", ".join(str(path) for path in given),
        ) from error
    try:
        files = all_files(root, within)
    except ChangesError as error:
        raise refuse(codes.REPOSITORY_NOT_FOUND, str(error), exit_code=2) from error

    planned = format_plan(root, files, check=check)

    def finish(
        results: list[CheckResult],
        changed: tuple[str, ...],
        details: dict[str, object] | None = None,
    ) -> NoReturn:
        report(
            "fmt",
            results,
            json_output=json_output,
            results_key="formatters",
            code=codes.FORMAT_RUN,
            nothing_to_do="No files to format.",
            changed=changed,
            details=details,
        )

    if dry_run:
        # prettier runs through pnpm, which may reinstall node_modules in a copy, so
        # it only lists the files it would change, run on the real tree.
        listed = [each for each in planned if each.name == "prettier"]
        kept = [each for each in planned if each not in listed]
        results, changed, diff = preview(
            root, lambda copy: run_planned(kept, runner, copy, json_output=json_output)
        )
        would_change = [_list_different(each, root) for each in listed]
        if not json_output:
            for result in would_change:
                typer.echo(format_result(result))
        listed_files = tuple(
            str(found["file"]) for result in would_change for found in result.findings
        )
        finish(
            [*results, *would_change],
            (*changed, *listed_files),
            {
                "dry_run": True,
                "diff": diff,
                "listed_without_diff": [result.name for result in would_change],
            },
        )
    observed = list(
        dict.fromkeys(
            [
                *files,
                *(rules_path(project) for file in files for project in roots_for(file)),
                *(
                    (
                        project / "examples/ecommerce"
                        if rules_path(project) == project / "stack/monitoring/rules.yml"
                        else project
                    )
                    / RUNTIME
                    / name
                    for file in files
                    for project in roots_for(file)
                    for name in RUNTIME_FILES
                ),
            ]
        )
    )
    before = {} if check else digests(root, observed)
    results = run_planned(planned, runner, root, json_output=json_output)
    after = {} if check else digests(root, observed)
    finish(
        results,
        tuple(
            file.as_posix() for file in observed if before.get(file) != after.get(file)
        ),
    )


def _list_different(invocation: Invocation, root: Path) -> CheckResult:
    """Prettier in listing mode on the real tree: which files it would change.

    It has no diff mode, so the files are findings and the result has no diff.
    """
    position = invocation.argv.index("--write", 0, invocation.argv.index("--"))
    argv = (
        *invocation.argv[:position],
        PRETTIER_LISTING,
        *invocation.argv[position + 1 :],
    )
    started = time.perf_counter()
    outcome = runner(argv, root)
    named: tuple[dict[str, object], ...] = tuple(
        {"file": line.strip()}
        for line in outcome.output.splitlines()
        if line.strip() in argv
    )
    return CheckResult(
        name=invocation.name,
        area=invocation.area,
        passed=outcome.exit_code == 0 or bool(named),
        duration_ms=round((time.perf_counter() - started) * 1000),
        output_tail=tail(outcome.output),
        exit_code=outcome.exit_code if outcome.started else None,
        findings=named,
    )
