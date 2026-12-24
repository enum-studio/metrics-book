"""Keeps the copies the core holds of its own files equal to their sources.

The CLI ships the docs' app guides compiled into guide pages,
stack/compose.yml, the files it binds, docs/standards/*.md,
.semgrep/rules/*.yml, the design kit's stylesheet and manifest (packages/kit),
the formatter and linter configs and the core's agent
tool configs and devcontainer in metrics_book/assets, and the Dockerfiles and dev
overlay in metrics_book/dev/shipped; examples/ecommerce holds the files mb
manages in a project, the Claude Code settings a project gets (the core's
deny list, a project's allow list), and the default access policies and tests
mb init writes. The api validates a project's access files against copies of
the CLI's schemas for them. This script writes all of them again from their
sources;
with --check it changes nothing, lists what differs, and exits 1 if anything
does.

    uv run python apps/cli/scripts/sync_assets.py [--check]
"""

import argparse
import json
import re
import sys
import tomllib
from collections.abc import Iterable, Mapping
from pathlib import Path
from posixpath import normpath

from packaging.markers import Marker

from metrics_book.app_guides import SOURCE as APP_GUIDE_SOURCE
from metrics_book.app_guides import compile_folder
from metrics_book.assets import ASSETS
from metrics_book.checks.tools import ASSETS_MOUNT, GITLEAKS_HISTORY_RULES
from metrics_book.definition_digest import PATHS
from metrics_book.dev.workspace import SHIPPED
from metrics_book.init import (
    AGENT_TOPICS,
    STANDARDS,
    access_files,
    managed_files,
    write_file,
)
from metrics_book.init.agents import with_managed_block
from metrics_book.init.compose import STACK
from metrics_book.layouts import NAMES, resolve_document
from metrics_book.monitoring_assets import MONITORING_FILES
from metrics_book.monitoring_config import monitoring_content
from metrics_book.monitoring_paths import validate_path
from metrics_book.output.codes import SYNC_DELIVERY_REFUSALS
from metrics_book.perf.budgets import load_budgets
from metrics_book.perf.format import PROJECT_RULES
from metrics_book.perf.rules import render_rules
from metrics_book.project import API_SCHEMA_BY_FILE, load_project, parse_yaml
from metrics_book.semantic_roots import ANFRA_EXCLUDES
from metrics_book.templates.library import installed_templates

GO_SPACE = (
    " \t\n\v\f\r\u0085\u00a0\u1680\u2000\u2001\u2002\u2003\u2004"
    "\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000"
)
REPOSITORY = Path(__file__).resolve().parents[3]
EXAMPLE = REPOSITORY / "examples" / "ecommerce"
SERVICES = ("api", "jobs", "anfra", "cerbos")

AGENT_CONFIGS = ASSETS / "agent_configs"
DEVCONTAINER = ".devcontainer/devcontainer.json"
CURSOR_ENVIRONMENT = ".cursor/environment.json"
SCHEMAS = "apps/cli/src/metrics_book/schemas"
# The api reads the access files mb validates, against the same schemas.
API_SCHEMAS = REPOSITORY / "apps/api/src/access/schemas"
# The core installs Node for its pnpm workspace; a project has none.
NODE_FEATURE = "ghcr.io/devcontainers/features/node@"
CLAUDE_SETTINGS = ".claude/settings.json"
PROJECT_CLAUDE_SETTINGS = ASSETS / "project/claude_settings.json"
CLAUDE_LAUNCH = ".claude/launch.json"
PROJECT_CLAUDE_LAUNCH = ASSETS / "project/claude_launch.json"
# The core guards mb forms, mb secrets remove in every form included; projects
# also guard Python module invocation.
PROJECT_WIDE_ASK = [
    "Bash(python* -m metrics_book *secrets *)",
    "Bash(uv run python* -m metrics_book *secrets *)",
    # It runs a project's handler on this computer, without a server's wall.
    "Bash(*mb *actions test*)",
    "Bash(*metrics_book *actions test*)",
]
PROJECT_ALLOW = ["Bash(mb *)"]


# Each file copied on its own, and where its copy goes. A config is copied under
# a name its tool does not look for: run without `--config`, ruff reads a nested
# ruff.toml for the files beside it. The agent tool configs are what mb init
# writes into a project.
COPIED_FILES = (
    ("examples/ecommerce/demo/syncs.example.yml", ASSETS / "demo_sync_examples.yml"),
    (
        "stack/runner/src/metrics_book_runner/warehouses/publish_materialization.json",
        ASSETS / "publish_materialization.json",
    ),
    # The ducklake build the jobs image pins, which a local lake must load too.
    ("stack/runner/ducklake_extension.json", ASSETS / "ducklake_extension.json"),
    (
        "apps/cli/src/metrics_book/assets/definition_paths.json",
        REPOSITORY / "apps/api/src/services/definition-paths.json",
    ),
    (".semgrep/upstream.json", ASSETS / "semgrep_rules.json"),
    # The design kit's stylesheet and manifest, which mb fmt writes into reports.
    ("packages/kit/kit.css", ASSETS / "kit/kit.css"),
    ("packages/kit/components.yml", ASSETS / "kit/components.yml"),
    # What mb apps preview holds an app's page to: the classes /brand/app.css
    # promises, and the render's measuring script.
    ("packages/kit/promise.yml", ASSETS / "kit/promise.yml"),
    (
        "stack/runner/src/metrics_book_runner/kit_measure.js",
        ASSETS / "kit/kit_measure.js",
    ),
    # The navigation's settings and rules, which mb check and mb help parts read.
    ("packages/parts/nav.yml", ASSETS / "parts/nav.yml"),
    ("packages/parts/nav.schema.json", ASSETS / "parts/nav.schema.json"),
    # The core's page layouts, which mb build resolves into the page catalog.
    ("packages/layouts/standard.yml", ASSETS / "layouts/standard.yml"),
    ("packages/layouts/fill.yml", ASSETS / "layouts/fill.yml"),
    ("stack/compose.yml", ASSETS / "compose.yml"),
    ("stack/compose.warehouse_gateway.yml", ASSETS / "compose.warehouse_gateway.yml"),
    (
        "stack/runner/src/metrics_book_runner/warehouse_gateway.py",
        ASSETS / "stack/runner/src/metrics_book_runner/warehouse_gateway.py",
    ),
    ("stack/monitoring/prepare_store.py", ASSETS / "stack/monitoring/prepare_store.py"),
    *(
        (
            f"stack/monitoring/{name}",
            destination / name,
        )
        for name in MONITORING_FILES
        for destination in (ASSETS / "stack/monitoring", SHIPPED / "monitoring")
    ),
    (
        f"{SCHEMAS}/budgets.schema.json",
        REPOSITORY / "apps/api/src/ops/budgets.schema.json",
    ),
    ("stack/cerbos/config.yaml", ASSETS / "stack/cerbos/config.yaml"),
    ("ruff.toml", ASSETS / "config/ruff_config.toml"),
    (".sqlfluff", ASSETS / "config/sqlfluff.cfg"),
    (".yamllint.yml", ASSETS / "config/yamllint.yml"),
    (".hadolint.yaml", ASSETS / "config/hadolint.yml"),
    ("trivy.yaml", ASSETS / "config/trivy_config.yaml"),
    (".gitleaks.toml", ASSETS / "config/gitleaks_config.toml"),
    ("osv-scanner.toml", ASSETS / "config/osv_scanner.toml"),
    ("zizmor.yml", ASSETS / "config/zizmor.yml"),
    (".mcp.json", AGENT_CONFIGS / "mcp.json"),
    (".cursor/mcp.json", AGENT_CONFIGS / "cursor_mcp.json"),
    (".cursor/cli.json", AGENT_CONFIGS / "cursor_cli.json"),
    (".cursorignore", AGENT_CONFIGS / "cursor_ignore"),
    (".codex/config.toml", AGENT_CONFIGS / "codex_config.toml"),
    (".codex/rules/default.rules", AGENT_CONFIGS / "codex_rules.rules"),
    ("stack/dev/compose.dev.yml", SHIPPED / "dev/compose.dev.yml"),
    *(
        (f"{SCHEMAS}/{schema}.schema.json", API_SCHEMAS / f"{schema}.schema.json")
        # Retained parser assertions and access-preview request schemas still use it.
        for schema in (*API_SCHEMA_BY_FILE.values(), "assignments")
    ),
)
SQLFMT_CONFIG = ASSETS / "config/sqlfmt.toml"
# Each folder of sources, the files in it that are copied, and the folder that
# holds exactly those copies.
COPIED_FOLDERS = (
    ("docs/standards", "*.md", ASSETS / "standards"),
    (".semgrep/rules", "*.yml", ASSETS / "semgrep"),
    ("stack/postgres/init", "*", ASSETS / "stack/postgres/init"),
    ("stack/postgres/sandbox", "*", ASSETS / "stack/postgres/sandbox"),
    ("stack/project", "*", SHIPPED / "project"),
)

# Folders whose every file, at any depth, is a copy, so a file there without a
# source is stale. All of stack/ ships into each project, not only the folders
# copied whole.
APP_GUIDES = ASSETS / "app_guides"
ASSET_FOLDERS = (
    APP_GUIDES,
    ASSETS / "standards",
    ASSETS / "semgrep",
    ASSETS / "stack",
    ASSETS / "config",
    AGENT_CONFIGS,
    SHIPPED,
    API_SCHEMAS,
)
# The example's access policies and tests are what mb init writes, so a change
# to the defaults is compiled and tested there by mb check.
EXAMPLE_FOLDERS = (
    EXAMPLE / STANDARDS,
    EXAMPLE / AGENT_TOPICS,
    EXAMPLE / STACK,
    EXAMPLE / "access/policies",
    EXAMPLE / "access/tests",
)


def sqlfmt_config() -> str:
    """The root pyproject.toml's sqlfmt line length, as a config file of its own.

    Only the line length is copied. sqlfmt reads `exclude` from the folder of the
    config file it is given, so the root's patterns would match nothing there.
    """
    pyproject = tomllib.loads((REPOSITORY / "pyproject.toml").read_text())
    line_length = pyproject["tool"]["sqlfmt"]["line_length"]
    return (
        "# Written by sync_assets.py from [tool.sqlfmt] in the core's pyproject.toml;\n"
        "# edit it there.\n"
        f"[tool.sqlfmt]\nline_length = {line_length}\n"
    )


def devcontainer_template(core: str) -> str:
    """The core's devcontainer.json as the template mb init fills in for a project.

    The image and the Docker-in-Docker feature stay the core's, digests and all,
    so a bump in the core reaches projects. The name and the command that
    installs mb are the project's.
    """
    config = json.loads(core)
    config["name"] = "$name"
    config["features"] = {
        feature: options
        for feature, options in config["features"].items()
        if not feature.startswith(NODE_FEATURE)
    }
    config["postCreateCommand"] = "$install_mb"
    return json.dumps(config, indent=2) + "\n"


def project_claude_settings(core: str) -> str:
    """The core's .claude/settings.json with a project's allow and ask lists.

    The deny list is the core's, rule for rule. The ask list is the core's plus the
    wide globs: a project's agent holds real secrets and `Bash(mb *)` must not make
    `mb secrets run` a command it may run unasked, however it is wrapped.
    """
    permissions = json.loads(core)["permissions"]
    settings = {
        "permissions": {
            "allow": PROJECT_ALLOW,
            "ask": [*permissions["ask"], *PROJECT_WIDE_ASK],
            "deny": permissions["deny"],
        }
    }
    return json.dumps(settings, indent=2) + "\n"


def cursor_environment_template(core: str) -> str:
    """The core's .cursor/environment.json, installing a project's mb."""
    config = json.loads(core)
    config["install"] = "$install_mb"
    return json.dumps(config, indent=2) + "\n"


def resolved_layouts() -> str:
    """The core's layouts as mb build resolves them, which the TypeScript tests
    read. Prettier lays the file out, so only what it says is compared."""
    folder = REPOSITORY / "packages/layouts"
    resolved = {
        name: resolve_document(
            name, parse_yaml(f"{name}.yml", (folder / f"{name}.yml").read_text())
        )
        for name in NAMES
    }
    written = folder / "resolved.json"
    if written.is_file() and json.loads(written.read_text()) == resolved:
        return written.read_text()
    return json.dumps(resolved, indent=2) + "\n"


def expected_assets() -> dict[Path, str]:
    from metrics_book.templates.drops import OBJECTS, checked_objects
    from metrics_book.templates.library import load_template

    folder = REPOSITORY / "stack/project"
    paths = list(folder.glob("*.dockerignore"))
    names = {
        f"{service}.Dockerfile.dockerignore" for service in (*SERVICES, "postgres")
    }
    if {path.name for path in paths} != names:
        raise ValueError(f"{folder}: require exactly {', '.join(sorted(names))}")
    for path in paths:
        read_dockerignore(path)
    for label, components in (
        ("semantic_excluded_components", PATHS["semantic_excluded_components"]),
        ("ANFRA_EXCLUDES", ANFRA_EXCLUDES),
    ):
        for component in components:
            if not re.fullmatch(r"(?=.*[A-Za-z0-9])[A-Za-z0-9_.*-]+", component):
                raise ValueError(f"{label}: unsupported component {component!r}")
    for pattern in (
        *PATHS["semantic_files"],
        *(
            pattern
            for patterns in PATHS["jobs_definition_files"].values()
            for pattern in patterns
        ),
    ):
        if any(
            part in ("", ".", "..") for part in pattern.split("/")
        ) or not re.fullmatch(r"(?:[\w./-]|\*\*/|\*(?!\*))+", pattern, re.ASCII):
            raise ValueError(
                f"semantic_files/jobs_definition_files: unsupported glob {pattern!r}"
            )
    for root in PATHS["jobs_definition_files"]:
        if root not in PATHS["directories"] or not re.fullmatch(r"[a-z]+", root):
            raise ValueError(f"jobs_definition_files: unsupported root {root!r}")
    for source, copy in COPIED_FILES:
        validate_path(REPOSITORY, REPOSITORY / source, directory=False)
        validate_path(REPOSITORY, copy, directory=False)
    for folder in ASSET_FOLDERS:
        validate_path(REPOSITORY, folder, directory=True)
    expected = {
        copy: (REPOSITORY / source).read_text() for source, copy in COPIED_FILES
    }
    expected[REPOSITORY / "packages/layouts/resolved.json"] = resolved_layouts()
    expected[REPOSITORY / "apps/api/src/access/sample-templates.json"] = (
        json.dumps(
            sorted(
                f"{template.id}@{template.version}"
                for template in installed_templates()
                if template.sample
            )
        )
        + "\n"
    )
    for manifest in (REPOSITORY / "templates").glob("*/template.yml"):
        template = load_template(manifest.parent)
        rendered = json.dumps(checked_objects(template), indent=2) + "\n"
        expected[template.root / OBJECTS] = re.sub(
            r'\[\n\s+"([^"\n]*)"\n\s+\]', r'["\1"]', rendered
        )
    expected[REPOSITORY / "apps/api/src/services/sync-codes.ts"] = (
        "// Generated from SYNC_DELIVERY_REFUSALS by sync_assets.py.\n"
        "export const SYNC_CODES = [\n"
        + "".join(f'  "{code}",\n' for code in sorted(SYNC_DELIVERY_REFUSALS))
        + "] as const;\n"
    )
    expected[SQLFMT_CONFIG] = sqlfmt_config()
    # Exceptions are canonical reviewed assets, never regenerated from project files.
    image_ignore = ASSETS / "config/trivyignore.yaml"
    expected[image_ignore] = image_ignore.read_text()
    expected[ASSETS / "jobs_constraints.txt"] = jobs_constraints()
    # The docs' "Using Metrics Book" pages as the guide pages mb build lists.
    for name, text in compile_folder(REPOSITORY / APP_GUIDE_SOURCE).items():
        expected[APP_GUIDES / name] = text
    images = re.findall(
        r"^FROM (?:--platform=\S+ )?python:([0-9]+\.[0-9]+)-slim@sha256:",
        (REPOSITORY / "stack/runner/Dockerfile").read_text(),
        re.MULTILINE,
    )
    if len(set(images)) != 1:
        raise ValueError("The runner build and runtime must pin one Python minor")
    expected[ASSETS / "jobs_python_version.txt"] = images[0] + "\n"
    expected[ASSETS / "config/scanner_ignore"] = ""
    # History must inspect committed paths even when tree scans exclude builds.
    history = "".join(
        section
        for section in re.split(
            r"(?m)(?=^\[\[)", (REPOSITORY / ".gitleaks.toml").read_text()
        )
        if not any(
            "paths" in item for item in tomllib.loads(section).get("allowlists", [])
        )
    )
    expected[ASSETS / "config/gitleaks_history.toml"] = history.replace(
        "useDefault = true",
        f'path = "{ASSETS_MOUNT}/{GITLEAKS_HISTORY_RULES.name}"',
    )
    expected[AGENT_CONFIGS / "devcontainer.json"] = devcontainer_template(
        (REPOSITORY / DEVCONTAINER).read_text()
    )
    expected[AGENT_CONFIGS / "cursor_environment.json"] = cursor_environment_template(
        (REPOSITORY / CURSOR_ENVIRONMENT).read_text()
    )
    expected[PROJECT_CLAUDE_SETTINGS] = project_claude_settings(
        (REPOSITORY / CLAUDE_SETTINGS).read_text()
    )
    for source_folder, pattern, folder in COPIED_FOLDERS:
        for source_file in sorted((REPOSITORY / source_folder).glob(pattern)):
            expected[folder / source_file.name] = source_file.read_text()
    ignore = (
        "# Generated by sync_assets.py from semantic_roots.ANFRA_EXCLUDES.\n"
        "*\n!semantic\nsemantic/**\n!stack.yml\n"
        + "!semantic/**/*.[aA][mM][lL]\n!semantic/metric_tree.schema.json\n"
        + "semantic/**/*.[aA][mM][lL]/*\nsemantic/metric_tree.schema.json/*\n"
        + "semantic/**/.*\nsemantic/**/.*/**/*\n"
        + "".join(
            f"semantic/**/{name}\n"
            + (f"semantic/**/{name}/**/*\n" if not name.startswith(".") else "")
            for name in ANFRA_EXCLUDES
        )
        + "!secrets\nsecrets/*\n!secrets/anfra.enc.yaml\n**/.git\n**/.env*\n**/*.key\n"
        + "\n# The optional gateway is deployed beside the images.\n"
        + "compose.warehouse_gateway.yml\n"
    )
    for folder in (REPOSITORY / "stack/project", SHIPPED / "project"):
        expected[folder / "anfra.Dockerfile.dockerignore"] = ignore
    semantic_patterns = [f"semantic/{pattern}" for pattern in PATHS["semantic_files"]]
    semantic_ignore = (
        "!semantic\nsemantic/**\n"
        + "".join(f"!{pattern}\n" for pattern in semantic_patterns)
        + "".join(f"{pattern}/*\n" for pattern in semantic_patterns)
        + "semantic/**/.*\nsemantic/**/.*/**/*\n"
        + "".join(
            f"semantic/**/{name}\nsemantic/**/{name}/**/*\n"
            for name in PATHS["semantic_excluded_components"]
        )
        + "semantic/.anfra\nsemantic/**/.anfra\nsemantic/**/.env*\n"
        "semantic/**/*.key\nsemantic/**/*.key/**/*\n"
    )
    jobs_path = REPOSITORY / "stack/project/jobs.Dockerfile.dockerignore"
    jobs_ignore = jobs_semantic_section(
        read_dockerignore(jobs_path),
        semantic_ignore,
    )
    validate_dockerignore(jobs_path, jobs_ignore)
    # The kit preview judges what it draws in the project's own colours. They define
    # nothing a reviewer approves, so definition_paths.json leaves them out.
    definitions_ignore = (
        "!shell.yml\nshell.yml/*\n!styles.css\nstyles.css/*\n"
        "!palettes\npalettes/**\n!palettes/*.yml\npalettes/*.yml/*\n"
    )
    for root, patterns in PATHS["jobs_definition_files"].items():
        definitions_ignore += (
            f"!{root}\n{root}/**\n"
            + "".join(f"!{root}/{pattern}\n" for pattern in patterns)
            + "".join(f"{root}/{pattern}/*\n" for pattern in patterns)
        )
    parts = re.split(r"(?ms)^!shell\.yml\n.*?(?=^!access\n)", jobs_ignore)
    if len(parts) != 2 or any(
        jobs_ignore.split("\n").count(anchor) != 1
        for anchor in ("!shell.yml", "!access")
    ):
        raise ValueError(
            "jobs definition section: require shell.yml and access anchors"
        )
    jobs_ignore = definitions_ignore.join(parts)
    for folder in (REPOSITORY / "stack/project", SHIPPED / "project"):
        expected[folder / "jobs.Dockerfile.dockerignore"] = jobs_ignore
    for path, text in expected.items():
        if path.suffix == ".dockerignore":
            validate_dockerignore(path, text)
    return expected


def read_dockerignore(path: Path) -> str:
    text = path.read_bytes().decode("utf-8")
    validate_dockerignore(path, text)
    return text


def validate_dockerignore(path: Path, text: str) -> None:
    for char in text:
        if char != "\n" and (not " " <= char <= "~" or char == "\\"):
            raise ValueError(
                f"{path}: U+{ord(char):04X}; use printable ASCII plus LF, no backslash"
            )


def jobs_semantic_section(text: str, section: str) -> str:
    text = "\n".join(
        line.removesuffix("\r") for line in text.removeprefix("\ufeff").split("\n")
    )
    parts = re.split(r"(?ms)^!semantic\n.*?(?=^!terms\n)", text)
    global_excludes = {
        "*",
        "**/.env*",
        "**/*.key",
        *(f"**/{name}" for name in PATHS["excluded_components"]),
    }
    outside = [
        normpath(line.removeprefix("!").strip(GO_SPACE).strip("/")).split("/")[0]
        for raw_line in "".join(parts).split("\n")
        if not raw_line.startswith("#")
        for line in [raw_line.strip(GO_SPACE)]
        if line and line not in global_excludes
    ]
    if (
        len(parts) != 2
        or any(
            text.split("\n").count(anchor) != 1 for anchor in ("!semantic", "!terms")
        )
        or any(
            root in ("semantic", ".", "..") or re.search(r"[*?[\\]", root)
            for root in outside
        )
    ):
        raise ValueError("jobs semantic section: require anchors and no outside rules")
    return section.join(parts)


def jobs_constraints() -> str:
    packages = {
        package["name"]: package
        for package in tomllib.loads((REPOSITORY / "uv.lock").read_text())["package"]
    }
    visited: set[tuple[str, tuple[str, ...]]] = set()

    def visit(name: str, extras: tuple[str, ...] = ()) -> None:
        if (name, extras) in visited:
            return
        visited.add((name, extras))
        package = packages[name]
        dependencies = list(package.get("dependencies", []))
        for extra in extras:
            dependencies.extend(package["optional-dependencies"][extra])
        for dependency in dependencies:
            if "marker" in dependency and not any(
                Marker(dependency["marker"]).evaluate(
                    {
                        "sys_platform": "linux",
                        "platform_system": "Linux",
                        "platform_machine": machine,
                    }
                )
                for machine in ("aarch64", "x86_64")
            ):
                continue
            visit(dependency["name"], tuple(dependency.get("extra", [])))

    visit("metrics-book-runner")
    return "".join(
        f"{name}=={packages[name]['version']}\n"
        for name in sorted({name for name, _ in visited})
    )


def expected_example() -> dict[Path, str]:
    """examples/ecommerce's managed files, AGENTS.md block and default access
    policies and tests, from the assets."""
    name = load_project(EXAMPLE).stack.name
    expected = {
        EXAMPLE / path: text
        for path, text in {**managed_files(name), **access_files()}.items()
        if not path.startswith(f"{STACK}/monitoring/textfiles/")
    }
    expected[EXAMPLE / CLAUDE_SETTINGS] = PROJECT_CLAUDE_SETTINGS.read_text()
    expected[EXAMPLE / CLAUDE_LAUNCH] = PROJECT_CLAUDE_LAUNCH.read_text()
    agents = EXAMPLE / "AGENTS.md"
    expected[agents] = with_managed_block(agents.read_text())
    expected[EXAMPLE / PROJECT_RULES] = render_rules(load_budgets(EXAMPLE))
    expected.update(
        {
            EXAMPLE / STACK / "monitoring/runtime" / name: text
            for name, text in monitoring_content(EXAMPLE, verify_rules=False).items()
        }
    )
    return expected


def differences(
    expected: Mapping[Path, str],
    folders: Iterable[Path],
    *,
    ignored: tuple[Path, ...] = (),
) -> list[Path]:
    """Files missing, unlike what is expected, or in folders without being expected."""
    stale = [
        path
        for folder in folders
        for path in folder.rglob("*")
        if (path.is_file() or path.is_symlink())
        and path not in expected
        and not any(path.is_relative_to(root) for root in ignored)
    ]
    differing = [
        path
        for path, text in expected.items()
        if path.is_symlink()
        or not path.is_file()
        or (
            path.read_bytes() != text.encode("utf-8")
            if path.suffix == ".dockerignore"
            else path.read_text() != text
        )
        or (path.suffix == ".sh" and path.stat().st_mode & 0o111 != 0o111)
    ]
    return sorted(stale + differing)


def write(
    expected: Mapping[Path, str],
    folders: Iterable[Path],
    *,
    ignored: tuple[Path, ...] = (),
) -> None:
    for path in differences(expected, folders, ignored=ignored):
        if path in expected:
            write_file(path, expected[path])
        else:
            path.unlink()


def main() -> int:
    parser = argparse.ArgumentParser(description="Copy the files mb ships again.")
    parser.add_argument("--check", action="store_true", help="change nothing")
    if parser.parse_args().check:
        found = differences(expected_assets(), ASSET_FOLDERS) + differences(
            expected_example(), EXAMPLE_FOLDERS
        )
        for path in found:
            print(f"differs from its source: {path.relative_to(REPOSITORY)}")
        return 1 if found else 0
    # The example is made from the assets, so they are written first.
    write(expected_assets(), ASSET_FOLDERS)
    write(expected_example(), EXAMPLE_FOLDERS)
    return 0


if __name__ == "__main__":
    sys.exit(main())
