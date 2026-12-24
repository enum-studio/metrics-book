"""The semantic rules check: names, descriptions and tags in a semantic root's AML,
its term files, the `_meta.yaml` files and reports of its apps, and the golden
queries that ask for its north star and driver metrics.

It runs when one of those changes: a metric's name can clash with one in a file no
one touched, a new dimension with a term file's name, a renamed report with a
`_meta.yaml` that lists it (metrics_book.semantic_rules).
"""

from pathlib import Path

from metrics_book.checks.anfra import AML_SUFFIX
from metrics_book.checks.registry import Check, register
from metrics_book.checks.tools import words
from metrics_book.project import STACK_FILE
from metrics_book.project.action_handlers import FOLDER as HANDLERS
from metrics_book.project.action_handlers import TESTS
from metrics_book.project.app_files import FOLDER as APP_FILES
from metrics_book.project.metric_values import FILE as METRIC_VALUES_FILE
from metrics_book.project.policy_tags import POLICY_TAGS_FILE
from metrics_book.project.slack_channels import an_alert_names_a_channel
from metrics_book.project.writes import WRITE_FOLDERS
from metrics_book.semantic_roots import (
    APPS_FOLDER,
    GOLDEN_FOLDER,
    META_FILE,
    REPORT_SUFFIX,
    TERM_SUFFIX,
    semantic_root_of,
    terms_folder_of,
)


def is_semantic_input(path: Path) -> bool:
    root = semantic_root_of(path)
    if root is not None and path.is_relative_to(root.parent / "goals"):
        return path.suffix == ".yml"
    if root is not None and any(
        path.is_relative_to(root.parent / folder)
        for folder in ("access/policies", "access/tests")
    ):
        return path.suffix in (".yaml", ".yml", ".json")
    if root is not None and path == root.parent / POLICY_TAGS_FILE:
        # An action's result names the tags its columns carry.
        return True
    if (
        root is not None
        and path.parent.parent == root.parent
        and path.parent.name in WRITE_FOLDERS
    ):
        return path.suffix == ".yml"
    if root is None:
        return False
    if path.parent == root.parent / APP_FILES:
        # An action names an app and one of its operations.
        return path.suffix == ".yml"
    if path.parent in (root.parent / HANDLERS, root.parent / TESTS):
        # An action names its handler, and needs a test.
        return path.suffix in (".py", ".yml")
    if path == root.parent / STACK_FILE:
        return an_alert_names_a_channel(root.parent)
    if path.is_relative_to(root.parent / "blocks"):
        return True
    if path.is_relative_to(root.parent / "shell"):
        return path.suffix == ".js"
    if path == root.parent / "shell.yml" or path.is_relative_to(root.parent / "pages"):
        return path.suffix == ".yml"
    if path == root.parent / "styles.css":
        return True
    if path.is_relative_to(root.parent / "layouts"):
        return path.suffix in (".yml", ".yaml")
    if path.is_relative_to(terms_folder_of(root)):
        return path.suffix == TERM_SUFFIX
    in_apps = path.is_relative_to(root / APPS_FOLDER)
    listed = path.suffix == REPORT_SUFFIX or path.name == META_FILE
    in_golden = path.is_relative_to(root / GOLDEN_FOLDER) and path.suffix == ".yml"
    return (
        path.suffix == AML_SUFFIX
        or in_golden
        or (in_apps and listed)
        or (path.suffix == ".yml" and path.is_relative_to(root / "areas"))
        or path == root / METRIC_VALUES_FILE
        or path.name == "metric_tree.yml"
    )


RULES = "{python} -m metrics_book.semantic_rules {files}"
register(Check("semantic_rules", "semantic", words(RULES), is_semantic_input))
