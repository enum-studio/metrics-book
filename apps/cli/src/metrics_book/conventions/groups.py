from pathlib import Path

from metrics_book.templates.lock import bundled_lock_paths


def default_style_paths(root: Path) -> frozenset[str]:
    return frozenset(
        {
            "transform/macros/generate_schema_name.sql",
            "transform/macros/profiling.sql",
            "transform/macros/json_values.sql",
            *bundled_lock_paths(root),
        }
    )
