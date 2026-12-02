import time
from datetime import UTC, datetime

from metrics_book.project.writes import read_writes
from metrics_book.semantic_rules.aml import read_repo
from metrics_book_runner.catalog.semantic import MART, SOURCE
from metrics_book_runner.context import JobContext


def run(context: JobContext) -> None:
    started, tick = datetime.now(UTC), time.monotonic()
    types: dict[str, object] = {}
    status = "passed"
    failure: dict[str, str] | None = None
    try:
        declarations = tuple(read_writes(context.project.root, "records"))
        if not declarations:
            return
        blocks = read_repo(context.project.root / "semantic")
        models = {block.name: block for block in blocks if block.kind == "model"}
        dimensions = {
            f"{field.model or block.name}.{field.name}": field
            for block in blocks
            for field in block.fields
            if field.kind == "dimension"
        }
        for declaration in declarations:
            doc = declaration.document
            if not doc.get("publish", False):
                types[declaration.name] = {"not_checked": "publish is off"}
                continue
            if "entity" not in doc:
                types[declaration.name] = {"not_checked": "type has no entity"}
                continue
            try:
                field = dimensions[doc["key"]]
                model = models[field.model or field.owner]
                table = MART.fullmatch(model.table_name or "")
                column = SOURCE.fullmatch((field.definition or "").strip())
                if table is None or column is None:
                    raise ValueError("record entity must identify a mart key column")
                answer = context.warehouse.orphaned_keys(
                    declaration.name, table[1] or table[2], column[1], 100
                )
                types[declaration.name] = {
                    "entity": doc["entity"],
                    "count": answer.count,
                    "keys": list(answer.keys),
                }
            except Exception as error:
                status = "failed"
                types[declaration.name] = {
                    "entity": doc["entity"],
                    "code": getattr(error, "code", "records.orphans_failed"),
                }
    except Exception as error:
        status = "failed"
        failure = {"code": getattr(error, "code", "records.orphans_failed")}
    context.record_step(
        "records_orphans",
        "ops",
        started_at=started,
        wall_ms=round((time.monotonic() - tick) * 1000),
        status=status,
        detail={"types": types, **({"error": failure} if failure is not None else {})},
    )
