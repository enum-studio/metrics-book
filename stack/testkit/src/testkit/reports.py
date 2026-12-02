"""Legacy reports exercise the retained report frame without shipping template apps."""

import shutil
from pathlib import Path

from testkit import cache


def install_reports(root: Path) -> None:
    shutil.copytree(
        cache.CHECKOUT / "stack/testkit/fixtures/reports/ecommerce",
        root / "semantic/apps/fixtures/ecommerce",
        dirs_exist_ok=True,
    )


def report_only(root: Path) -> None:
    """Keep the historical eight-report workload for report preview proofs.

    Goals go with the pages and the shell: a team plan names a team that
    shell.yml declares, so a project without the shell has no goals either.
    """
    install_reports(root)
    for name in ("pages", "blocks", "goals"):
        if (root / name).is_dir():
            shutil.rmtree(root / name)
    (root / "shell.yml").unlink(missing_ok=True)
