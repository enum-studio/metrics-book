"""copy_raw: what only the cloud warehouse holds into the build file on this server,
before a project moves to `type: duckdb` (D16 of
docs/specs/2026-12-23-build-in-cloud-serve-duckdb.md).

That is dlt's raw tables, each pipeline's position with them, and dbt's snapshots. A
person runs it on the host while the type is still the cloud's: it bills what it reads.

    mbr run copy_raw --args '{"plan": true}'    lists the tables and copies nothing
    mbr run copy_raw                            copies what is new or changed since
    mbr run copy_raw --args '{"again": true}'   copies every table again
"""

from metrics_book.output import codes
from metrics_book.output.refusal import Refusal, RefusalError
from metrics_book_runner.context import JobContext

ARGUMENTS = ("plan", "again")


def run(context: JobContext) -> None:
    for name, value in context.args.items():
        if name not in ARGUMENTS or not isinstance(value, bool):
            raise RefusalError(
                [
                    Refusal(
                        codes.COPY_RAW_ARGUMENT,
                        f"args.{name}",
                        repr(value)[:256],
                        "copy_raw takes plan and again, each true or false.",
                        "Use --args '{\"plan\": true}' to see what it would copy, "
                        "'{\"again\": true}' to start over, or no --args.",
                    )
                ],
                f"{codes.COPY_RAW_ARGUMENT}: args.{name}: copy_raw takes plan and "
                "again, each true or false",
                exit_code=2,
            )
    row = context.connection.execute(
        "select trigger from run where id = %s", (context.run_id,)
    ).fetchone()
    trigger = None if row is None else str(row[0])
    if trigger != "manual":
        raise RefusalError(
            [
                Refusal(
                    codes.COPY_RAW_STARTED_BY_HAND,
                    "trigger",
                    trigger,
                    "copy_raw bills the reading of every raw row, so only a person "
                    "starts it.",
                    "Run mbr run copy_raw in jobs, without --trigger.",
                )
            ],
            f"{codes.COPY_RAW_STARTED_BY_HAND}: only a person starts copy_raw",
        )
    context.warehouse.copy_raw(
        context,
        plan=context.args.get("plan") is True,
        again=context.args.get("again") is True,
    )
