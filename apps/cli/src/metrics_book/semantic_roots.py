"""Which semantic folder a path is in: the repo anfra reads.

A project keeps its semantic layer in `semantic/`, beside its stack.yml; the
core keeps a template's in `templates/<id>/semantic/`, beside its template.yml.
Any other folder called semantic is just a folder. A term file is in the root
beside its `terms/` folder, which is where the same two keep it. The paths are
relative to the repository root or absolute, and the current directory is where
relative ones are looked up.
"""

from pathlib import Path

from metrics_book.checks.planning import holds_file
from metrics_book.project import STACK_FILE
from metrics_book.project.writes import WRITE_FOLDERS
from metrics_book.templates.generated import GENERATED
from metrics_book.templates.library import MANIFEST

# sync_assets.py writes these exclusions into the production Docker ignore file.
ANFRA_EXCLUDES = (*sorted(GENERATED), ".anfra", ".env*", "*.key")

SEMANTIC_FOLDER = "semantic"
TERMS_FOLDER = "terms"
APPS_FOLDER = "apps"
GOLDEN_FOLDER = "golden_queries"
TERM_SUFFIX = ".md"
REPORT_SUFFIX = ".html"
META_FILE = "_meta.yaml"
ROOT_MARKERS = (STACK_FILE, MANIFEST)


def _read_by_rules(access: Path, path: Path) -> bool:
    """Whether a semantic rule reads this file of access/: a policy for goals, the
    tags an action's result names, or what holds an action's own policy, its tests
    and what it imports included."""
    if path == access / "policy_tags.yml":
        return (access.parent / "actions").is_dir()
    policies = access / "policies"
    own = policies / "actions"
    if path.is_relative_to(own):
        return True
    if path.is_relative_to(policies) and (access.parent / "goals").is_dir():
        return True
    return own.is_dir() and any(
        path.is_relative_to(access / folder) for folder in ("policies", "tests")
    )


def semantic_root_of(path: Path) -> Path | None:
    """The nearest semantic root at or above path, or beside the terms folder path
    is in, or None outside every one."""
    if path.name in ("shell.yml", "styles.css", STACK_FILE) and any(
        holds_file(path.parent, marker) for marker in ROOT_MARKERS
    ):
        return path.parent / SEMANTIC_FOLDER
    for directory in (path, *path.parents):
        if (
            directory.name == "access"
            and _read_by_rules(directory, path)
            and any(holds_file(directory.parent, marker) for marker in ROOT_MARKERS)
        ):
            return directory.parent / SEMANTIC_FOLDER
        # An action with a handler needs a test, so the check asks for that too.
        if (
            directory.name == "tests"
            and path.is_relative_to(directory / "actions")
            and any(holds_file(directory.parent, marker) for marker in ROOT_MARKERS)
        ):
            return directory.parent / SEMANTIC_FOLDER
        if directory.name in (
            SEMANTIC_FOLDER,
            TERMS_FOLDER,
            "pages",
            "layouts",
            "blocks",
            "shell",
            "goals",
            "handlers",
            *WRITE_FOLDERS,
        ) and any(holds_file(directory.parent, marker) for marker in ROOT_MARKERS):
            return directory.parent / SEMANTIC_FOLDER
    return None


def terms_folder_of(root: Path) -> Path:
    return root.parent / TERMS_FOLDER
