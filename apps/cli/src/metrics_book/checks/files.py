"""Which tool a file belongs to, and which package or dbt project holds it.

Every path here is relative to the repository root, and the functions look at
the current directory, which the commands set to that root before they ask.
"""

from collections.abc import Callable, Iterable
from pathlib import Path

from metrics_book.checks.planning import holds_file, remembered
from metrics_book.dbt_packages import PACKAGE_FILES

PYTHON_SUFFIXES = frozenset({".py", ".pyi"})
# These suffix filters also keep file operands out of prettier's and ESLint's
# whole-argv flag scans (--experimental-cli, --debug, --init, --mcp, --stdin):
# no selected file name can equal one of those flags.
SCRIPT_SUFFIXES = frozenset({".ts", ".tsx", ".js", ".mjs"})
PRETTIER_SUFFIXES = SCRIPT_SUFFIXES | {".json", ".yaml", ".yml", ".css"}
YAML_SUFFIXES = frozenset({".yaml", ".yml"})
NODE_PACKAGE_FILES = frozenset({"package.json", "tsconfig.json"})
NODE_ROOT_FILE = Path("package.json")
WORKFLOWS = Path(".github/workflows")

# Written by a tool, not a person; reformatting one is a change the tool would undo.
GENERATED_FILES = frozenset({"pnpm-lock.yaml", "templates.lock.yml"})


def is_python(path: Path) -> bool:
    return path.suffix in PYTHON_SUFFIXES


def is_python_package_input(path: Path) -> bool:
    return is_python(path) or path.name == "pyproject.toml"


def is_script(path: Path) -> bool:
    return path.suffix in SCRIPT_SUFFIXES


def is_node_package_input(path: Path) -> bool:
    return is_script(path) or path.name in NODE_PACKAGE_FILES


def is_dbt_package_file(path: Path) -> bool:
    return path.name.casefold() in PACKAGE_FILES and path.parent.name == "transform"


def is_prettier_file(path: Path) -> bool:
    # Prettier refuses a link named on its command line; the file it points
    # to is checked where it lives.
    return (
        path.suffix.casefold() in PRETTIER_SUFFIXES
        and path.name.casefold() not in GENERATED_FILES
        and not is_dbt_package_file(path)
        and not path.is_symlink()
    )


def in_node_repository(
    applies_to: Callable[[Path], bool], *, root: Path = Path(".")
) -> Callable[[Path], bool]:
    """applies_to, but only in a repository with a package.json at its root."""

    def applies(path: Path) -> bool:
        return (root / NODE_ROOT_FILE).is_file() and applies_to(path)

    return applies


def is_yaml(path: Path) -> bool:
    return (
        path.suffix.casefold() in YAML_SUFFIXES
        and path.name.casefold() not in GENERATED_FILES
        and not is_dbt_package_file(path)
    )


def is_shell(path: Path) -> bool:
    return path.suffix == ".sh"


def is_dockerfile(path: Path) -> bool:
    return path.suffix.casefold() not in {".md", ".dockerignore"} and (
        path.name in {"Dockerfile", "Containerfile"}
        or path.suffix == ".Dockerfile"
        or path.name.startswith(("Dockerfile.", "Containerfile."))
    )


def is_workflow(path: Path) -> bool:
    """A GitHub Actions workflow, which sits directly in `.github/workflows`."""
    return path.parent == WORKFLOWS and path.suffix in YAML_SUFFIXES


def is_dbt_sql(path: Path) -> bool:
    """SQL inside a dbt project, or in a template's dbt files, which are no project
    of their own until installed; other SQL, like the api's migrations, is not ours."""
    return path.suffix.casefold() == ".sql" and (
        package_of(path, "dbt_project.yml", root_counts=True) is not None
        or is_template_dbt_file(path)
    )


def is_template_dbt_file(path: Path) -> bool:
    """A file of templates/<id>/transform/, the dbt files a template copies into a
    project's own dbt project."""
    parts = path.parts
    return len(parts) > 3 and parts[0] == "templates" and parts[2] == "transform"


# The compose stack's own tests: the security tests of compose, postgres's
# roles, the secrets entrypoint and the project images. stack/ is no Python
# package, so the pytest check, which runs once per package, never reaches them.
STACK_TESTS = Path("stack/tests")
# The stack's folders with tests of their own: the runner's package, and the
# end-to-end suite, which only --e2e runs.
STACK_FOLDERS_TESTED_ELSEWHERE = frozenset({"runner", "e2e"})


def is_stack_input(path: Path) -> bool:
    """A file of the compose stack, in the core, where stack/tests guards it."""
    parts = path.parts
    return (
        STACK_TESTS.is_dir()
        and len(parts) > 1
        and parts[0] == "stack"
        and (
            parts[1] not in STACK_FOLDERS_TESTED_ELSEWHERE
            or path == Path("stack/runner/src/metrics_book_runner/warehouse_gateway.py")
        )
    )


# Folders whose fixtures folder holds a test's data: a tests folder, and
# stack/testkit, the shared test setup layer, whose fixtures many tests copy.
TEST_FOLDERS = ("tests", "testkit")


def is_test_fixture(path: Path) -> bool:
    """Data a test reads, like the minimal dbt project the runner's tests build,
    which may break a rule on purpose: formatted, but not linted as shipped code."""
    folders = path.parent.parts
    return any(
        name in folders and "fixtures" in folders[folders.index(name) + 1 :]
        for name in TEST_FOLDERS
    )


def within(path: Path, folders: Iterable[Path]) -> bool:
    """Whether path is one of folders or below one: `Path.is_relative_to`,
    compared part by part, which planning asks of every file."""
    parts = path.parts
    return any(parts[: len(each.parts)] == each.parts for each in folders)


@remembered
def project_root(path: Path) -> Path | None:
    if is_test_fixture(path):
        return None
    return next(
        (home for home in (path, *path.parents) if holds_file(home, "stack.yml")),
        None,
    )


@remembered
def package_of(path: Path, marker: str, *, root_counts: bool = False) -> Path | None:
    """The nearest directory above path that holds marker.

    The repository root holds a pyproject.toml and a package.json of its own
    for the workspaces, so it only counts when the caller says so.
    """
    for parent in path.parents:
        if parent == Path(".") and not root_counts:
            return None
        if holds_file(parent, marker):
            return parent
    return None
