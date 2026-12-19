"""Named Dockerfile contexts must resolve to local folders in every builder."""

import ast
import re
import shlex
import subprocess
from collections import Counter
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

# A build whose --file does not spell out its Dockerfile cannot be matched to a
# recipe, so its contexts go unchecked. Each such build is reviewed here, by
# file and expression, once per build; none of these builds a recipe with named
# contexts. A build with no --file takes its folder's Dockerfile and is not
# listed, and neither is a --file that arrives through a name (`[*base, ...]`).
REVIEWED_COMPUTED_FILES = Counter(
    [
        # stack/agent_evals/Dockerfile.
        ("apps/cli/src/metrics_book/agent_evals/docker.py", "str(file)"),
        # The test images' own recipes (DOCKERFILES in that module).
        ("apps/cli/src/metrics_book/checks/test_images.py", "dockerfile"),
        # One-line recipes written into tmp_path to read what a context holds.
        ("apps/cli/tests/checks/anonymous_image_security_test.py", "str(dockerfile)"),
        ("apps/cli/tests/checks/test_test_images.py", "str(audit)"),
        ("apps/cli/tests/anfra_check/test_anfra_contract.py", "str(dockerfile)"),
        ("stack/tests/jobs_packages_security_test.py", "str(extra)"),
        # The release's own two images: apps/api and stack/runner (IMAGES).
        ("apps/cli/scripts/release_dry_run.py", "IMAGES[name]"),
        # A command for a fake docker, which never builds it.
        ("apps/cli/tests/dev/test_images.py", "recipe"),
        # jobs.Dockerfile or a copy altered in tmp_path: its dbt_packages stage,
        # then the whole image.
        *2
        * [
            (
                "stack/runner/tests/jobs/sync_packaging_security_test.py",
                "'--file=' + str(dockerfile)",
            )
        ],
    ]
)
# A Dockerfile's name written out: no variable or f-string stands for any of it.
NAMED_DOCKERFILE = re.compile(r"(?:(?<![$\w{-])[\w-]+\.|[/'\"])Dockerfile\b")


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


def command_parts(node: ast.expr, used: set[ast.AST]) -> list[ast.expr]:
    """The arguments `node` spells out: a list or tuple, its starred literals
    and the lists added to it. A part held in a name is left out."""
    used.add(node)
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add):
        return command_parts(node.left, used) + command_parts(node.right, used)
    parts = []
    if isinstance(node, (ast.List, ast.Tuple)):
        for element in node.elts:
            if isinstance(element, ast.Starred):
                parts += command_parts(element.value, used)
            else:
                parts.append(element)
    return parts


def python_builders(text: str, recipes: set[str]) -> list[list[ast.expr]]:
    found = []
    used: set[ast.AST] = set()
    # ast.walk yields a command before its parts, so each command counts once.
    for node in ast.walk(ast.parse(text)):
        if isinstance(node, (ast.List, ast.BinOp)) and node not in used:
            parts = command_parts(node, set())
            if [ast.unparse(e) for e in parts[:2]] in (
                ["'docker'", "'build'"],
                ["'docker'", "'buildx'"],
            ):
                command_parts(node, used)
                found.append(parts)
        elif (
            isinstance(node, ast.Call)
            and node.args
            and isinstance(node.args[0], ast.Constant)
            and node.args[0].value == "build"
        ):
            source = ast.unparse(node)
            if any(recipe in source for recipe in recipes) or computed_files(node.args):
                found.append(node.args)
    return found


def computed_files(argv: list[ast.expr]) -> list[str]:
    """The --file values of a Python build that do not spell out a Dockerfile."""
    found = []
    for index, arg in enumerate(argv):
        text = ast.unparse(arg)
        if isinstance(arg, ast.Constant) and arg.value in ("-f", "--file"):
            text = ast.unparse(argv[index + 1]) if index + 1 < len(argv) else text
        elif not re.match(r"f?['\"](?:--file|-f)=", text):
            continue
        if not NAMED_DOCKERFILE.search(text):
            found.append(text)
    return found


def computed_shell_files(argv: list[str]) -> list[str]:
    """The --file values of a shell build that do not spell out a Dockerfile."""
    values = [
        argv[index + 1]
        for index, arg in enumerate(argv[:-1])
        if arg in ("-f", "--file")
    ]
    values += [
        arg.split("=", 1)[1] for arg in argv if arg.startswith(("--file=", "-f="))
    ]
    # shlex has taken the quotes, so a bare "Dockerfile" gets its folder back.
    return [value for value in values if not NAMED_DOCKERFILE.search(f"./{value}")]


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
    computed: Counter[tuple[str, str]] = Counter()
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
                # The computed builder's commands are exercised below.
                if path == COMPUTED:
                    continue
                if not matches:
                    computed.update((path, value) for value in computed_files(argv))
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
                    if not matches:
                        computed.update(
                            (path, value) for value in computed_shell_files(argv)
                        )
                    else:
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
                if "$" in recipe:
                    computed[path, recipe] += 1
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
    assert computed == REVIEWED_COMPUTED_FILES, (
        "unreviewed",
        computed - REVIEWED_COMPUTED_FILES,
        "no longer there",
        REVIEWED_COMPUTED_FILES - computed,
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


@pytest.mark.parametrize(
    "build",
    [
        'argv = ["docker", "build", "--file", recipe, "."]',
        'argv = ["docker", "build", "-f", str(file), "."]',
        'argv = ["docker", "build", "--file", f"stack/{name}.Dockerfile", "."]',
        'argv = ["docker", "buildx", "build", "--file=" + str(file), "."]',
        'argv = ["docker", "build", f"--file={file}", "."]',
        'docker("build", "--file", recipe, ".")',
    ],
)
def test_a_computed_dockerfile_is_reported(build: str) -> None:
    (argv,) = python_builders(build, set())
    assert computed_files(argv)


@pytest.mark.parametrize(
    "file",
    ['"stack/api.Dockerfile"', 'str(root / "stack/api.Dockerfile")', '"Dockerfile"'],
)
def test_a_written_out_dockerfile_is_not_computed(file: str) -> None:
    (argv,) = python_builders(f'["docker", "build", "--file", {file}, "."]', set())
    assert not computed_files(argv)


@pytest.mark.parametrize(
    ("line", "computed"),
    [
        ('docker build --file "$recipe" .', True),
        ("docker build -f ${kind}.Dockerfile .", True),
        ("docker build --file=stack/$kind.Dockerfile .", True),
        ('docker build --file "$tools/stack/dev/test.Dockerfile" .', False),
        ("docker build -f Dockerfile .", False),
    ],
)
def test_a_shell_dockerfile_from_a_variable_is_reported(
    line: str, computed: bool
) -> None:
    assert bool(computed_shell_files(shlex.split(line))) is computed


@pytest.mark.parametrize(
    "build",
    [
        'argv = [*("docker", "build", "-f", str(file)), "."]',
        'argv = ["docker", "buildx", "build"] + ["--file", IMAGES[name]] + rest',
        'argv = ["docker", "build"] + ["-f", file, "."]',
    ],
)
def test_a_command_built_from_parts_is_read_once(build: str) -> None:
    (argv,) = python_builders(build, set())
    assert len(computed_files(argv)) == 1
