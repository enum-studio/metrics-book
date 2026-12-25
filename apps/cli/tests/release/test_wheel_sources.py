"""The images that build the CLI's wheel hold every file its build hook reads."""

from pathlib import Path

import pytest

from metrics_book.assets.public_documents import PUBLIC_DOCUMENTS
from metrics_book.dev.build_inputs import BuildContext

ROOT = Path(__file__).resolve().parents[4]
# Every Dockerfile that installs the metrics-book package from this repository.
BUILDERS = ("stack/runner/Dockerfile", "stack/agent_evals/Dockerfile")


def copied(stage: str) -> set[str]:
    """The files a stage copies by name, from the build context."""
    found: set[str] = set()
    for line in stage.replace("\\\n", " ").splitlines():
        if line.startswith("COPY ") and "--from=" not in line:
            *sources, target = line.split()[1:]
            assert target.endswith("/") or len(sources) == 1, line
            for source in sources:
                # A file lands under its own name, in the folder it came from.
                if target == f"{Path(source).parent.as_posix()}/":
                    found.add(source)
    return found


@pytest.mark.parametrize("dockerfile", BUILDERS)
def test_the_build_context_holds_every_public_document(dockerfile: str) -> None:
    ignore = (ROOT / f"{dockerfile}.dockerignore").read_text().splitlines()
    context = BuildContext(ignore)

    assert [path for path in PUBLIC_DOCUMENTS.values() if not context.holds(path)] == []


def test_the_context_takes_no_other_file_of_the_starter() -> None:
    # What a run leaves there: settings of a machine, a build, installed packages.
    for dockerfile in BUILDERS:
        ignore = (ROOT / f"{dockerfile}.dockerignore").read_text().splitlines()
        for left in (".env", "dist/page.js", "node_modules/jose/package.json"):
            assert not BuildContext(ignore).holds(f"examples/app-starter/{left}")


def test_the_jobs_image_copies_every_public_document_before_it_builds() -> None:
    dockerfile = (ROOT / "stack/runner/Dockerfile").read_text()
    build = dockerfile.split("\nFROM deps AS build\n", 1)[1].split("\nFROM ", 1)[0]
    before = build.split("--no-editable", 1)[0]

    assert set(PUBLIC_DOCUMENTS.values()) <= copied(before)
