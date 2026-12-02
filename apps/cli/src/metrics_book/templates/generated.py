"""The names a build or a run leaves inside a template's folders; never part of it.

The installer skips them, and so does the build hook (apps/cli/hatch_build.py),
which loads this file by path before the package can be imported. So it imports
nothing.
"""

# Python, node, mb, the Mac and mb skills sync leave these at any depth.
ANYWHERE = frozenset(
    {
        "__pycache__",
        ".metrics_book",
        ".venv",
        "node_modules",
        ".DS_Store",
        # mb skills sync installs third-party skills into each area's .claude/skills
        # and .agents/skills, the template's folders among them; a template ships none.
        ".claude",
        ".agents",
    }
)
# A project's dbt writes these beside dbt_project.yml in transform/, and a dbt run
# against a template's transform/ leaves them there too. Deeper in transform/, a
# folder with one of these names is an author's, such as models/logs/ of event log
# models, and dbt reads it.
DBT_PROJECT = "transform"
DBT_OUTPUTS = frozenset({"dbt_packages", "target", "logs"})
# Every reader of semantic/ and terms/ skips the dbt names at any depth: anfra's
# image, the AML and term checks, the sync review and the definition digest
# (definition_paths.json). So the installer skips them there too, and installs
# nothing those readers would ignore. Other folders, such as a pipeline's, are
# read whole.
SKIPS_DBT_NAMES = frozenset({"semantic", "terms"})
GENERATED = ANYWHERE | DBT_OUTPUTS


def generated(parts: tuple[str, ...]) -> bool:
    """Whether the path with these parts, relative to a template's root, is one a
    build or a run left behind, or one a reader of its folder would skip."""
    if ANYWHERE.intersection(parts):
        return True
    if parts[:1] == (DBT_PROJECT,):
        return len(parts) > 1 and parts[1] in DBT_OUTPUTS
    if SKIPS_DBT_NAMES.intersection(parts[:1]):
        return bool(DBT_OUTPUTS.intersection(parts))
    return False
