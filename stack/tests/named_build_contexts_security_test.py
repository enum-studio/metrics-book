"""Named Dockerfile contexts must resolve to local folders in every builder."""

import ast
import re
import shlex
import subprocess
from pathlib import Path

import pytest
import testkit
import yaml
from image_pins_security_test import (
    FROM_FIELD,
    NAMED_BUILD_CONTEXTS,
    ROOT,
    instructions,
    unquote,
)

from metrics_book.dev.brand_image import stage_brand
from metrics_book.dev.images import (
    base_images,
    core_images,
    project_build_commands,
)
from metrics_book.dev.workspace import locate

# Computed commands are exercised below; explicit fixture argv is read from its AST.
COMPUTED = "apps/cli/src/metrics_book/dev/images.py"


def required_contexts() -> dict[str, set[str]]:
    tracked = subprocess.check_output(
        ["git", "ls-files", "-z", "*Dockerfile"], cwd=ROOT, text=True
    ).split("\0")
    required = {}
    for path in tracked:
        if not path:
            continue
        lines, problems = instructions((ROOT / path).read_text())
        assert not problems, (path, problems)
        names = {
            unquote(match[1]) for line in lines for match in FROM_FIELD.finditer(line)
        } & NAMED_BUILD_CONTEXTS.keys()
        if names:
            required[path] = names
    return required


def contexts(argv: list[str], required: set[str]) -> None:
    offered = {}
    for index, arg in enumerate(argv):
        if arg == "--build-context":
            name, value = argv[index + 1].split("=", 1)
            offered[name] = value
        elif arg.startswith("--build-context="):
            name, value = arg.removeprefix("--build-context=").split("=", 1)
            offered[name] = value
    assert required <= offered.keys(), f"missing contexts: {required - offered.keys()}"
    for name in required:
        value = offered[name]
        assert Path(value).is_absolute() and Path(value).is_dir(), (name, value)


def python_builders(text: str, recipes: set[str]) -> list[list[ast.expr]]:
    found = []
    for node in ast.walk(ast.parse(text)):
        if isinstance(node, ast.List) and len(node.elts) >= 2:
            if [ast.unparse(e) for e in node.elts[:2]] in (
                ["'docker'", "'build'"],
                ["'docker'", "'buildx'"],
            ):
                found.append(node.elts)
        elif (
            isinstance(node, ast.Call)
            and node.args
            and isinstance(node.args[0], ast.Constant)
            and node.args[0].value == "build"
        ):
            source = ast.unparse(node)
            if any(recipe in source for recipe in recipes):
                found.append(node.args)
    return found


def local_expression(node: ast.expr, root: Path) -> str | Path:
    """Only the path expressions our explicit fixture commands use, never eval."""
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return node.value
    if isinstance(node, ast.Name) and node.id == "root":
        return root
    if isinstance(node, ast.JoinedStr):
        return "".join(
            str(
                local_expression(
                    part.value if isinstance(part, ast.FormattedValue) else part, root
                )
            )
            for part in node.values
        )
    if isinstance(node, ast.BinOp):
        left, right = (
            local_expression(node.left, root),
            local_expression(node.right, root),
        )
        if isinstance(node.op, ast.Div) and isinstance(left, Path):
            return left / right
        if (
            isinstance(node.op, ast.Add)
            and isinstance(left, str)
            and isinstance(right, str)
        ):
            return left + right
    if (
        isinstance(node, ast.Call)
        and isinstance(node.func, ast.Name)
        and len(node.args) == 1
    ):
        if node.func.id == "str":
            return str(local_expression(node.args[0], root))
        if (
            node.func.id == "stage_brand"
            and local_expression(node.args[0], root) == root
        ):
            return stage_brand(root)
    raise AssertionError(f"Unreviewed build context expression: {ast.unparse(node)}")


def test_every_tracked_builder_supplies_local_named_contexts(tmp_path: Path) -> None:
    root = testkit.project(tmp_path / "project", "build_contexts")
    # The fixture builders stage an empty folder beside their project.
    (root / ".metrics_book/state/empty-blocks").mkdir(parents=True)
    (root / ".metrics_book/state/dataset-catalog").mkdir()
    required = required_contexts()
    recipes = {Path(path).name for path in required}
    seen = set()
    tracked = subprocess.check_output(
        ["git", "ls-files", "-z"], cwd=ROOT, text=True
    ).split("\0")
    for path in tracked:
        source = ROOT / path
        if source.suffix not in {".py", ".sh", ".zsh", ".yml", ".yaml"}:
            continue
        if source.resolve() == Path(__file__).resolve():
            continue
        text = source.read_text()
        if source.suffix == ".py":
            if "Dockerfile" not in text or "build" not in text:
                continue
            builds = python_builders(text, recipes)
            for argv in builds:
                command = " ".join(ast.unparse(arg) for arg in argv)
                matches = {name for name in recipes if name in command}
                if not matches:
                    # A computed Dockerfile path needs the real command generator.
                    if (
                        "Dockerfile" in command
                        and "--file" in command
                        and not re.search(r"[a-z_]+\.Dockerfile", command)
                    ):
                        assert path == COMPUTED, (path, command)
                    continue
                if path == COMPUTED:
                    continue
                seen.add(path)
                names = set().union(
                    *(
                        names
                        for recipe, names in required.items()
                        if Path(recipe).name in matches
                    )
                )
                flags = [
                    str(local_expression(arg, root))
                    for arg in argv
                    if "--build-context" in ast.unparse(arg)
                ]
                contexts(flags, names)
        elif source.suffix in {".sh", ".zsh"}:
            for line in text.replace("\\\n", " ").splitlines():
                if re.search(r"\bdocker\s+(?:build|buildx\s+build)\b", line):
                    argv = shlex.split(line, comments=True)
                    matches = {name for name in recipes if name in line}
                    if matches:
                        seen.add(path)
                        contexts(
                            argv,
                            set().union(
                                *(
                                    names
                                    for recipe, names in required.items()
                                    if Path(recipe).name in matches
                                )
                            ),
                        )
        elif "build:" in text:
            document = yaml.safe_load(text)
            if not isinstance(document, dict):
                continue
            for service in document.get("services", {}).values():
                build = service.get("build")
                if not isinstance(build, dict):
                    continue
                recipe = build.get("dockerfile", "Dockerfile")
                if Path(recipe).name in recipes:
                    seen.add(path)
                    supplied = build.get("additional_contexts", {})
                    flags = [
                        f"--build-context={name}={value}"
                        for name, value in supplied.items()
                    ]
                    contexts(
                        flags,
                        set().union(
                            *(
                                names
                                for file, names in required.items()
                                if Path(file).name == Path(recipe).name
                            )
                        ),
                    )
    assert seen == {"stack/tests/api_image_files_security_test.py"}
    # The sync packaging fixture builds images that need named contexts only
    # through the computed builder the loop below exercises; it hand-writes no
    # such build and no context flag.
    packaging = (
        ROOT / "stack/runner/tests/jobs/sync_packaging_security_test.py"
    ).read_text()
    assert any(
        isinstance(node, ast.Call)
        and isinstance(node.func, ast.Name)
        and node.func.id == "_project_layer_commands"
        for node in ast.walk(ast.parse(packaging))
    )
    assert "--build-context" not in packaging
    for argv in python_builders(packaging, recipes):
        command = " ".join(ast.unparse(part) for part in argv)
        assert not {name for name in recipes if name in command}, command
    workspace = locate(root)
    for argv in project_build_commands(
        workspace, "a" * 40, core_images(workspace), base_images(root / "compose.yml")
    ):
        recipe = Path(argv[argv.index("--file") + 1]).name
        names = set().union(
            *(names for file, names in required.items() if Path(file).name == recipe)
        )
        contexts(argv, names)


@pytest.mark.parametrize(
    "value",
    [
        "blocks",
        "../blocks",
        "https://example.test/blocks",
        "docker-image://blocks:latest",
    ],
)
def test_nonlocal_contexts_are_refused(value: str) -> None:
    with pytest.raises(AssertionError):
        contexts([f"--build-context=blocks={value}"], {"blocks"})


def test_dropping_a_required_context_is_refused(tmp_path: Path) -> None:
    with pytest.raises(AssertionError, match="missing contexts"):
        contexts([f"--build-context=brand={tmp_path}"], {"brand", "blocks"})
