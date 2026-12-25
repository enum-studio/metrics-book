import uuid
from dataclasses import dataclass

from metrics_book_runner.records import Connection
from metrics_book_runner.warehouses import (
    RUN_ID,
    WarehouseError,
    refuse_unless_run_id,
)

RUN_SCHEMA_PREFIX = "marts__"
RUN_SCHEMA = r"^marts__[0-9a-f]{12}\Z"


def run_schema(run_id: str) -> str:
    refuse_unless_run_id(run_id)
    return f"{RUN_SCHEMA_PREFIX}{uuid.UUID(run_id).hex[:12]}"


@dataclass(frozen=True)
class ServedRun:
    run_id: str
    empty: bool
    marts: tuple[str, ...]


def replay_publications(connection: Connection) -> list[ServedRun]:
    history: list[ServedRun] = []
    for step_id, kind, detail in connection.execute(
        "select s.id,s.kind,s.detail from run_step s join run r on r.id=s.run_id "
        "where s.status='passed' and r.trigger <> 'bench' "
        "and s.kind in ('publish','rollback') order by s.id"
    ):
        if not isinstance(detail, dict):
            raise WarehouseError(f"publish_history_invalid: step {step_id}: detail")
        run_id = detail.get("run_id")
        marts, empty = detail.get("marts", []), detail.get("empty", False)
        if (
            not isinstance(run_id, str)
            or not RUN_ID.fullmatch(run_id)
            or not isinstance(marts, list)
            or not all(isinstance(name, str) for name in marts)
            or not isinstance(empty, bool)
        ):
            raise WarehouseError(
                f"publish_history_invalid: step {step_id}: detail fields"
            )
        if kind == "rollback":
            position = next(
                (i for i, run in enumerate(history) if run.run_id == run_id), None
            )
            if position is not None:
                history = history[position:]
        else:
            history = [
                ServedRun(run_id, empty, tuple(marts)),
                *(run for run in history if run.run_id != run_id),
            ]
    return history
