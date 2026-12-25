from metrics_book.output import codes
from metrics_book.output.refusal import Refusal, RefusalError
from metrics_book.project.warehouse_traits import warehouse_traits


def build_not_ready(warehouse_type: str) -> Refusal | None:
    """Why a project of this warehouse type cannot build yet, or None."""
    builds = [name for name, traits in warehouse_traits().items() if traits.builds]
    if warehouse_type in builds:
        return None
    return Refusal(
        codes.WAREHOUSE_BUILD_NOT_READY,
        "warehouse.type",
        warehouse_type,
        f"Building in {warehouse_type} and serving from DuckDB is not ready in "
        "this version.",
        f"Use warehouse.type: {' or '.join(builds)}.",
    )


def require_build_ready(warehouse_type: str) -> None:
    """Refuses a warehouse type that cannot build yet, before an image is built or
    a container is touched."""
    if refusal := build_not_ready(warehouse_type):
        raise RefusalError((refusal,))
