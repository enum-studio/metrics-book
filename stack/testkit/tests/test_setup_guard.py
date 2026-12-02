import ast
import json
import re
import subprocess
from collections.abc import Iterator
from pathlib import Path

import pytest

from metrics_book.checks.light import is_test_code

SUGGESTIONS = {
    "setup.project": "Use testkit.project(...) or testkit.example(...)",
    "setup.image_build": "Use testkit.image(...) or testkit.core_image(kind)",
    "setup.wheel_build": "Use testkit.wheel()",
    "setup.service": "Use testkit_postgres or testkit_cerbos from testkit.fixtures, "
    "or testkit.anfra.server() / testkit.anfra.tool()",
}
HEADING = "## Setup outside the shared layer\n"
SERVICE = re.compile(
    r"(?:^|/)(?:postgres|pgvector|cerbos|anfra|victoriametrics)(?:[:/@-]|$)"
    r"|(?:^|/)metrics.book[-/]api(?:[:@-]|$)"
)
TS_TOKEN = re.compile(r"(['\"`])(?:\\.|(?!\1)[^\\])*?\1|//[^\n]*|/\*.*?\*/", re.S)
SERVICE_IMAGE_NAME = re.compile(
    r"(postgres|pgvector|cerbos|anfra|victoriametrics).*image|image.*"
    r"(postgres|pgvector|cerbos|anfra|victoriametrics)",
    re.I,
)
TS_CALL = re.compile(
    r"\b(startAnfraFixture|spawn(?:Sync)?|exec(?:File)?(?:Sync)?|\w*[dD]ocker\w*"
    r"|\w*[cC]ompose\w*)"
    r"\s*\(([^;]*?)\)",
    re.S,
)


def refusal(code: str, field: str, value: str, suggestion: str) -> dict[str, str]:
    return dict(
        code=code,
        field=field,
        value=value[:80],
        rule="Setup comes from stack/testkit or apps/api/test",
        suggestion=suggestion,
    )


def command_kind(strings: list[str], helper: str) -> str | None:
    commands = strings
    if "docker" in strings:
        commands = strings[strings.index("docker") + 1 :]
    elif "compose" in helper.lower():
        commands = ["compose", *strings]
    elif not ("docker" in helper.lower() or helper == "successful"):
        commands = []
    if commands[:1] == ["build"] or commands[:2] == ["buildx", "build"]:
        return "setup.image_build"
    if (
        commands
        and (
            commands[0] in {"run", "create"}
            or (commands[0] == "compose" and "up" in commands)
        )
        and any(SERVICE.search(value) for value in strings)
    ):
        return "setup.service"
    if any(strings[i : i + 2] == ["uv", "build"] for i in range(len(strings))):
        return "setup.wheel_build"
    return None


def argument_strings(
    node: ast.AST, names: dict[str, ast.AST], depth: int = 0
) -> Iterator[str]:
    """The strings a call argument holds, following names assigned in the file."""
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        yield node.value
    elif isinstance(node, (ast.List, ast.Tuple)):
        for element in node.elts:
            yield from argument_strings(element, names, depth)
    elif isinstance(node, ast.Starred):
        yield from argument_strings(node.value, names, depth)
    elif isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add):
        yield from argument_strings(node.left, names, depth)
        yield from argument_strings(node.right, names, depth)
    elif isinstance(node, ast.JoinedStr):
        yield "".join(
            part.value
            for part in node.values
            if isinstance(part, ast.Constant) and isinstance(part.value, str)
        )
    elif isinstance(node, ast.Subscript):
        yield from argument_strings(node.value, names, depth)
        yield from argument_strings(node.slice, names, depth)
    elif isinstance(node, ast.Name) and node.id in names and depth < 3:
        yield from argument_strings(names[node.id], names, depth + 1)
    if isinstance(node, (ast.Name, ast.Attribute)):
        name = node.id if isinstance(node, ast.Name) else node.attr
        if match := SERVICE_IMAGE_NAME.search(name):
            yield (match[1] or match[2]).lower() + ":"


def assigned_names(body: list[ast.stmt]) -> dict[str, ast.AST]:
    """Names assigned at this level, not inside nested functions; the last wins."""
    names: dict[str, ast.AST] = {}
    pending: list[ast.AST] = list(reversed(body))
    while pending:
        node = pending.pop()
        if isinstance(
            node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda, ast.ClassDef)
        ):
            continue
        if isinstance(node, ast.Assign) and len(node.targets) == 1:
            target, value = node.targets[0], node.value
        elif isinstance(node, ast.AnnAssign) and node.value:
            target, value = node.target, node.value
        else:
            target = value = None
        if isinstance(target, ast.Name) and value is not None:
            names[target.id] = value
        pending.extend(reversed(list(ast.iter_child_nodes(node))))
    return names


def scan(path: Path, source: str) -> list[dict[str, str]]:
    findings = []
    if path.suffix == ".py":
        tree = ast.parse(source, filename=str(path))
        module = assigned_names(tree.body)

        def visit(
            node: ast.AST, function: str = "", names: dict[str, ast.AST] = module
        ) -> None:
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                function = node.name
                names = {**names, **assigned_names(node.body)}
            if isinstance(node, ast.Call):
                name = (
                    node.func.id
                    if isinstance(node.func, ast.Name)
                    else node.func.attr
                    if isinstance(node.func, ast.Attribute)
                    else ""
                )
                strings = [
                    value
                    for arg in (
                        *node.args,
                        *(keyword.value for keyword in node.keywords),
                    )
                    for value in argument_strings(arg, names)
                ]
                code = (
                    "setup.project"
                    if name in {"init_project", "make_project"}
                    else None
                    if name == "CompletedProcess"
                    else command_kind(strings, name)
                )
                if code:
                    finding = refusal(
                        code,
                        f"{path}:{node.lineno}",
                        ast.get_source_segment(source, node) or "",
                        SUGGESTIONS[code],
                    )
                    finding["function"] = function
                    findings.append(finding)
            for child in ast.iter_child_nodes(node):
                visit(child, function, names)

        visit(tree)
    else:
        code_source = TS_TOKEN.sub(
            lambda m: m[0] if m[1] else re.sub(r"[^\n]", " ", m[0]), source
        )
        for match in TS_CALL.finditer(code_source):
            strings = [m[0][1:-1] for m in TS_TOKEN.finditer(match[2]) if m[1]]
            if strings and match[1] in {"exec", "execSync"}:
                strings = strings[0].split()
            elif "ompose" in match[1]:
                strings = ["docker", "compose", *strings]
            elif "ocker" in match[1] and strings[:1] != ["docker"]:
                strings = ["docker", *strings]
            code = (
                "setup.service"
                if match[1] == "startAnfraFixture"
                else "setup.image_build"
                if strings[:2] == ["docker", "build"]
                else "setup.service"
                if strings[:2] == ["docker", "run"]
                or (strings[:2] == ["docker", "compose"] and "up" in strings)
                else None
            )
            if code:
                line = code_source.count("\n", 0, match.start()) + 1
                findings.append(
                    refusal(
                        code,
                        f"{path}:{line}",
                        source[match.start() : match.end()],
                        "Use apps/api/test/anfra-fixture.ts or database.ts helpers",
                    )
                )
    return findings


def exceptions(findings: list[dict[str, str]], table: str) -> list[dict[str, str]]:
    heading = "## Setup outside the shared layer"
    if not re.search(f"^{heading}$", table, re.M):
        return [
            refusal(
                "setup.exception",
                "docs/build/test-cuts.md",
                heading,
                f"Keep the exceptions under the heading {heading!r}",
            )
        ]
    table = table.split(heading, 1)[1].split("\n## ", 1)[0]
    remaining = findings.copy()
    errors = []
    for row in table.splitlines():
        line = row.strip()
        if not line.startswith("|"):
            continue
        cells = [cell.strip().strip("`") for cell in line.strip("|").split("|")]
        if cells[0] == "File" or cells[0].startswith("---"):
            continue
        if len(cells) != 3 or cells[1] not in SUGGESTIONS:
            errors.append(
                refusal(
                    "setup.exception",
                    cells[0],
                    line,
                    "Write | File | Kind | Reason | with a kind from "
                    + ", ".join(SUGGESTIONS),
                )
            )
            continue
        file, kind, reason = cells
        path, _, function = file.partition("::")
        matches = [
            f
            for f in findings
            if f["field"].rsplit(":", 1)[0] == path
            and f["code"] == kind
            and (not function or f.get("function") == function)
        ]
        if not reason or not matches:
            errors.append(
                refusal(
                    "setup.exception",
                    file,
                    line,
                    "Give a matching setup kind and a non-empty reason",
                )
            )
        else:
            remaining = [f for f in remaining if f not in matches]
    return remaining + errors


@pytest.mark.parametrize(
    ("code", "source"),
    [
        ("setup.project", "init_project(root)"),
        ("setup.project", "helpers.make_project(root)"),
        ("setup.image_build", "subprocess.run(['docker', 'build', '.'])"),
        ("setup.image_build", "docker_output('buildx', 'build', '.')"),
        ("setup.image_build", "successful('build', '-t', 'x', '.')"),
        ("setup.wheel_build", "subprocess.run(['uv', 'build'])"),
        ("setup.service", "run('docker', 'run', 'pgvector/pgvector:pg18')"),
        ("setup.service", "docker('create', 'cerbos/cerbos:1')"),
        ("setup.service", "docker('compose', '-f', 'x', 'up', 'anfra')"),
        ("setup.service", "runtime.compose('up', '--wait', 'anfra')"),
        ("setup.service", "docker(*('run', '-d'), POSTGRES_IMAGE)"),
        ("setup.service", "docker('run', compose['services']['postgres']['image'])"),
        ("setup.image_build", "docker(*('docker', 'build', '.'))"),
        ("setup.image_build", "subprocess.run(['docker'] + ['build', '.'])"),
        ("setup.service", "docker('run', f'{registry}/postgres:18')"),
    ],
)
def test_python_setup_is_found(tmp_path: Path, code: str, source: str) -> None:
    path = tmp_path / "test_plant.py"
    path.write_text(source)
    found = scan(Path("tests/test_plant.py"), path.read_text())
    assert [finding["code"] for finding in found] == [code]
    assert found[0]["field"] == "tests/test_plant.py:1"
    assert found[0]["value"] == source[:80]
    assert found[0]["suggestion"]


def test_commands_built_in_a_name_are_found(tmp_path: Path) -> None:
    path = tmp_path / "test_plant.py"
    path.write_text(
        "IMAGE = 'cerbos/cerbos:0.40'\n"
        "def start():\n"
        "    command = ['uv', 'build', '--wheel']\n"
        "    subprocess.run(command)\n"
        "    docker('run', '-d', IMAGE)\n"
    )
    found = scan(Path("tests/test_plant.py"), path.read_text())
    assert [(f["code"], f["function"]) for f in found] == [
        ("setup.wheel_build", "start"),
        ("setup.service", "start"),
    ]


@pytest.mark.parametrize(
    "source",
    [
        '# init_project(root)\n"""docker("build"); make_project(root)"""\n'
        'text = "uv build; docker run postgres"\n',
        "subprocess.run([str(mb), 'build', '--json'])",
        "expected.append(('docker', 'buildx', 'imagetools', 'inspect', image))",
        "subprocess.CompletedProcess(['docker', 'build', '.'], 0)",
        "def a():\n    cmd = ['docker', 'run', 'postgres:18']\n"
        "def b(cmd):\n    subprocess.run(cmd)\n",
    ],
)
def test_text_and_other_commands_are_not_setup(tmp_path: Path, source: str) -> None:
    path = tmp_path / "test_plant.py"
    path.write_text(source)
    assert scan(Path("tests/test_plant.py"), path.read_text()) == []


@pytest.mark.parametrize(
    ("code", "source"),
    [
        ("setup.service", "startAnfraFixture(repo);"),
        ("setup.service", "spawn('docker', ['run', 'postgres']);"),
        ("setup.image_build", "execFileSync('docker', ['build', '.']);"),
        ("setup.service", "exec('docker run postgres');"),
        ("setup.service", "spawnSync('docker', ['compose', '-f', 'x', 'up']);"),
        ("setup.service", "docker(['run', '--rm', 'cerbos/cerbos']);"),
        ("setup.service", "dockerCompose(['up', 'anfra']);"),
        ("setup.service", "dockerExec('docker', ['run', 'postgres']);"),
    ],
)
def test_typescript_setup_is_found(tmp_path: Path, code: str, source: str) -> None:
    path = tmp_path / "plant.test.ts"
    path.write_text(source)
    assert [f["code"] for f in scan(Path("test/plant.test.ts"), path.read_text())] == [
        code
    ]
    path.write_text(f"// {source}\n/* {source} */")
    assert scan(Path("test/plant.test.ts"), path.read_text()) == []


def test_exception_matches_only_its_function_and_kind(tmp_path: Path) -> None:
    path = tmp_path / "test_plant.py"
    path.write_text(
        'def allowed():\n    init_project(root)\n    docker("build")\n'
        "init_project(root)\n"
    )
    found = scan(Path("tests/test_plant.py"), path.read_text())
    assert len(found) == 3
    table = HEADING + "| tests/test_plant.py::allowed | setup.project | Tests init |"
    assert exceptions(found, table) == found[1:]
    assert exceptions(
        found, HEADING + "| tests/test_plant.py | setup.project | Tests init |"
    ) == [found[1]]


@pytest.mark.parametrize(
    "row",
    [
        "| tests/missing.py | setup.project | Tests init |",
        "| tests/test_plant.py | setup.project |  |",
        "| tests/test_plant.py | setup.projects | Tests init |",
        "| tests/test_plant.py | setup.project | Tests | init |",
        "| tests/test_plant.py | setup.project |",
    ],
)
def test_invalid_exception_is_refused(tmp_path: Path, row: str) -> None:
    path = tmp_path / "test_plant.py"
    path.write_text("init_project(root)")
    found = scan(Path("tests/test_plant.py"), path.read_text())
    errors = exceptions(found, HEADING + row + " ")
    assert any(error["code"] == "setup.exception" for error in errors)


@pytest.mark.parametrize("heading", ["", "See ## Setup outside the shared layer\n"])
def test_exceptions_need_their_heading(tmp_path: Path, heading: str) -> None:
    path = tmp_path / "test_plant.py"
    path.write_text("init_project(root)")
    found = scan(Path("tests/test_plant.py"), path.read_text())
    row = "| tests/test_plant.py | setup.project | Tests init |"
    assert exceptions(found, HEADING + row) == []
    assert [e["code"] for e in exceptions(found, heading + row)] == ["setup.exception"]


def test_tracked_tests_use_shared_setup() -> None:
    root = Path(__file__).resolve().parents[3]
    paths = subprocess.check_output(["git", "ls-files", "-z"], cwd=root).decode()
    findings = [
        finding
        for name in paths.split("\0")
        if name and is_test_code(Path(name))
        for finding in scan(Path(name), (root / name).read_text())
    ]
    failures = exceptions(findings, (root / "docs/build/test-cuts.md").read_text())
    assert not failures, "\n".join(
        json.dumps({k: v for k, v in finding.items() if k != "function"})
        for finding in failures
    )
