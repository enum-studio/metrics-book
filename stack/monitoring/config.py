"""Render the core monitoring configuration with the installed CLI renderer."""

from collections.abc import Mapping
from pathlib import Path

from metrics_book.monitoring_config import main
from metrics_book.monitoring_config import render_monitoring as render

HERE = Path(__file__).resolve().parent


def render_monitoring(
    project_root: Path, destination: Path, environ: Mapping[str, str]
) -> tuple[Path, ...]:
    return render(project_root, destination, environ, templates=HERE)


if __name__ == "__main__":
    raise SystemExit(main(default_root=HERE.parents[1], templates=HERE))
