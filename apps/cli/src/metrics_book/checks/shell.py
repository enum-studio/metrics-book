"""Lint Dockerfiles and shell scripts with the pinned tools."""

from metrics_book.checks.files import is_dockerfile, is_shell
from metrics_book.checks.registry import Check, register
from metrics_book.checks.tools import SHFMT, words

for name, area, command, owns in (
    ("shellcheck", "shell", "shellcheck --norc {files}", is_shell),
    ("shfmt_check", "shell", f"{SHFMT} -d {{files}}", is_shell),
    (
        "hadolint",
        "docker",
        "hadolint --config {config}/hadolint.yml {files}",
        is_dockerfile,
    ),
):
    register(
        Check(
            name,
            area,
            words(command),
            owns,
            needs_docker=True,
            # A file that was moved or deleted is there for no tool to read.
            existing_files_only=True,
        )
    )
