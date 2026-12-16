import ast
import importlib.util
import os
import signal
import subprocess
import sys
from contextlib import closing
from pathlib import Path
from uuid import UUID, uuid4

import pytest
from anfra_render_support import build_anfra_image, run_anfra
from apps.cli.tests.cli_support import resource_prefix
from docker_test_support import recorded_resources, run_directory


@pytest.mark.parametrize(
    "failure",
    [
        "none",
        "exit",
        "hang",
        "absent",
        "cleanup",
        "build_hang",
        "build_interrupt",
        "build_error",
        "build_exit",
    ],
)
@pytest.mark.parametrize("kill_error", [None, ProcessLookupError, PermissionError])
def test_runs_own_unique_resources_and_clean_up_after_failure(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    failure: str,
    kill_error: type[OSError] | None,
) -> None:
    monkeypatch.setenv("MB_TEST_DOCKER_RUN_ID", uuid4().hex)
    repository_run = run_directory()
    monkeypatch.setattr("docker_test_support.ROOT", tmp_path)
    assert run_directory().is_relative_to(tmp_path)
    calls: list[list[str]] = []
    names: list[str] = []
    killed: list[tuple[int, int]] = []
    reaped: list[int] = []

    class BuildProcess:
        pid = 12345
        returncode: int | None = None
        stdout = stderr = None

        def __init__(self, arguments: list[str], **options: object) -> None:
            assert options["start_new_session"] is True
            self.arguments = arguments
            self.args = arguments

        def communicate(self, timeout: int | None = None) -> tuple[bytes, bytes]:
            assert timeout is not None
            execute(self.arguments, timeout=timeout)
            self.returncode = 17 if failure == "build_exit" else 0
            return b"build output", b"build error"

        def wait(self, timeout: int) -> int:
            assert timeout == 30
            assert killed == [(self.pid, signal.SIGKILL)]
            reaped.append(self.pid)
            self.returncode = -signal.SIGKILL
            return self.returncode

    # Exercise orchestration without Docker; real cleanup needs heavy-track proof.
    def execute(
        arguments: list[str], **options: object
    ) -> subprocess.CompletedProcess[str]:
        calls.append(arguments)
        recorded = recorded_resources(run_directory())
        if arguments[1] == "build":
            assert arguments[arguments.index("-t") + 1] in recorded["image"]
            assert options["timeout"] == 900
            if failure == "build_hang":
                raise subprocess.TimeoutExpired(arguments, 900)
            if failure == "build_interrupt":
                raise KeyboardInterrupt
            if failure == "build_error":
                raise ValueError("build failed")
        if arguments[1:3] == ["image", "rm"]:
            assert options["timeout"] == 90
        if arguments[1] == "rm" and len(names) == 1:
            if failure == "absent":
                return subprocess.CompletedProcess(
                    arguments, 1, "", "No such container"
                )
            if failure == "cleanup":
                return subprocess.CompletedProcess(arguments, 1, "", "cleanup denied")
        if arguments[1] == "run":
            names.append(arguments[arguments.index("--name") + 1])
            assert names[-1] in recorded["container"]
            assert options["timeout"] == 300
            if len(names) == 1:
                if failure == "hang":
                    raise subprocess.TimeoutExpired(arguments, 300)
                if failure == "exit":
                    return subprocess.CompletedProcess(arguments, 1, "", "")
        return subprocess.CompletedProcess(arguments, 0, "", "")

    monkeypatch.setattr(subprocess, "run", execute)
    monkeypatch.setattr(subprocess, "Popen", BuildProcess)

    def kill_group(pid: int, sig: int) -> None:
        killed.append((pid, sig))
        if kill_error is not None:
            raise kill_error

    monkeypatch.setattr("os.killpg", kill_group)
    images = []
    for index in range(2):
        context = tmp_path / str(index)
        context.mkdir()
        with closing(
            build_anfra_image(context, Path(__file__).resolve().parents[2])
        ) as build:
            if failure in {
                "build_hang",
                "build_interrupt",
                "build_error",
                "build_exit",
            }:
                error = {
                    "build_hang": subprocess.TimeoutExpired,
                    "build_interrupt": KeyboardInterrupt,
                    "build_error": ValueError,
                    "build_exit": subprocess.CalledProcessError,
                }[failure]
                with pytest.raises(error) as raised:
                    next(build)
                if failure == "build_exit":
                    assert isinstance(raised.value, subprocess.CalledProcessError)
                    assert raised.value.returncode == 17
                    assert raised.value.cmd == calls[-1]
                    assert raised.value.stdout == b"build output"
                    assert raised.value.stderr == b"build error"
                    assert killed == []
                    assert reaped == []
                    return
                assert killed == [(BuildProcess.pid, signal.SIGKILL)]
                assert reaped == [BuildProcess.pid]
                assert recorded_resources(run_directory())["image"]
                assert not repository_run.exists()
                return
            image = next(build)
            images.append(image)
            if index == 0 and failure in {"hang", "cleanup"}:
                error = subprocess.TimeoutExpired if failure == "hang" else RuntimeError
                with pytest.raises(error):
                    run_anfra(image, tmp_path, tmp_path, {}, ["validate"])
            else:
                result = run_anfra(image, tmp_path, tmp_path, {}, ["validate"])
                assert result.returncode == (
                    1 if index == 0 and failure == "exit" else 0
                )
            assert calls[-1] == ["docker", "rm", "--force", names[-1]]
        assert calls[-1] == ["docker", "image", "rm", image]
    assert len(set(names)) == len(set(images)) == 2
    prefix = f"{resource_prefix()}-anfra-render"
    for name in names:
        assert name.startswith(prefix + "-")
        assert UUID(name.removeprefix(prefix + "-")).version == 4
    for image in images:
        assert image.startswith(prefix + ":")
        assert UUID(image.split(":")[1]).version == 4
    assert not repository_run.exists()
    assert killed == []
    assert reaped == []


def test_render_process_preserves_command_result(tmp_path: Path) -> None:
    from anfra_render_security_test import render_process

    script = tmp_path / "exec.sh"
    script.write_text('#!/bin/bash\nexec "$@"\n')
    script.chmod(0o755)
    command = [sys.executable, "-c", "import sys; print('done'); sys.exit(7)"]
    result = render_process(script, {}, command)
    assert result.args == [str(script), *command]
    assert result.returncode == 7
    assert result.stdout == "done\n"
    assert result.stderr == ""


def test_renderer_subprocess_calls_have_timeouts() -> None:
    # anfra_render_security_test delegates every subprocess to this helper.
    assert_bounded_subprocesses(
        Path(__file__).with_name("anfra_render_support.py").read_text()
    )
    assert_bounded_subprocesses(
        Path(__file__).with_name("anfra_render_security_test.py").read_text(),
        allow_calls=False,
    )


def assert_bounded_subprocesses(source: str, *, allow_calls: bool = True) -> None:
    tree = ast.parse(source)
    parents = {}
    for parent in ast.walk(tree):
        parents.update(dict.fromkeys(ast.iter_child_nodes(parent), parent))

    def in_annotation(node: ast.Name) -> bool:
        # A bare imported name may be a whole decorator, or sit in an annotation
        # reached only through subscripts, tuples, attributes and `|`.
        functions = (ast.FunctionDef, ast.AsyncFunctionDef)
        parent = parents[node]
        if isinstance(parent, functions) and node in parent.decorator_list:
            return True
        child: ast.AST = node
        while child in parents:
            parent = parents[child]
            if (isinstance(parent, ast.arg) and parent.annotation is child) or (
                isinstance(parent, functions) and parent.returns is child
            ):
                return True
            if not (
                isinstance(parent, (ast.Subscript, ast.Tuple, ast.Attribute))
                or (isinstance(parent, ast.BinOp) and isinstance(parent.op, ast.BitOr))
            ):
                return False
            child = parent
        return False

    names = {"run", "call", "check_call", "check_output", "Popen", "getoutput"}
    names.add("getstatusoutput")
    modules = {
        "subprocess": names,
        "os": {"system", "popen"}
        | {
            name
            for name in dir(os)
            if name.startswith(("spawn", "posix_spawn", "exec", "fork"))
        },
        "asyncio": {"create_subprocess_exec", "create_subprocess_shell"},
    }
    aliases = {f"{key}.{name}": name for key in modules for name in modules[key]}
    module_aliases = set(modules)
    unbounded = modules["os"] | modules["asyncio"] | {"getoutput", "getstatusoutput"}
    loop_spawns = {
        "subprocess_exec",
        "subprocess_shell",
        "create_subprocess_exec",
        "create_subprocess_shell",
    }
    allowed_modules = {
        "os",
        "stat",
        "subprocess",
        "sys",
        "time",
        "collections.abc",
        "pathlib",
        "secrets",
        "pytest",
        "yaml",
        "json",
        "jsonschema",
    } | {
        "shutil",
        "signal",
        "uuid",
        "typing",
        "cryptography.hazmat.primitives.serialization",
        "cryptography.hazmat.primitives.asymmetric.rsa",
    }
    allowed_from = {
        "collections.abc": {"Generator", "Iterator"},
        "pathlib": {"Path"},
        "secrets": {"token_hex"},
        "contextlib": {"suppress"},
        "typing": {"Literal", "overload"},
        "uuid": {"uuid4"},
        "apps.cli.tests.cli_support": {"resource_prefix"},
        "docker_test_support": {"record_resource"},
        # Builds the label arguments of a docker run; it starts no process.
        "metrics_book.dev.test_resources": {"owned_arguments"},
        "anfra_render_support": {
            "run_process_group",
            "run_anfra",
            "build_anfra_image",
        },
        "metrics_book.project": {"WarehouseConfig"},
        "metrics_book_runner.warehouses": {"load_warehouse"},
        "metrics_book_runner.warehouses.run_schemas": {
            "write_credentialed_data_source"
        },
    }
    reviewed_attributes = {
        "subprocess": names
        | {"CompletedProcess", "CalledProcessError", "TimeoutExpired"}
        | {"PIPE", "STDOUT", "DEVNULL"},
        "os": modules["os"]
        | {"defpath", "mkfifo", "open", "write", "close", "environ", "killpg"}
        | {"O_RDONLY", "O_WRONLY", "O_NONBLOCK"},
        "sys": {"executable"},
        "time": {"monotonic", "sleep"},
        "yaml": {"safe_load", "safe_dump"},
        "pytest": {"mark", "fixture", "TempPathFactory", "MonkeyPatch"},
        "stat": {"S_IMODE"},
        "json": {"loads", "dumps"},
        "jsonschema": {"validate"},
        "secrets": {"token_hex"},
        "shutil": {"copyfile"},
        "signal": {"SIGKILL"},
        "uuid": {"uuid4"},
        "contextlib": {"suppress"},
        "typing": {"Literal", "overload"},
        "collections": {"abc"},
        "cryptography.hazmat.primitives.serialization": {
            "Encoding",
            "NoEncryption",
            "PrivateFormat",
        },
        "cryptography.hazmat.primitives.asymmetric.rsa": {"generate_private_key"},
        "pathlib.Path": {
            "resolve",
            "parents",
            "read_text",
            "write_text",
            "mkdir",
            "chmod",
            "is_relative_to",
            "exists",
            "iterdir",
            "with_name",
            "rename",
            "symlink_to",
            "stat",
        },
    }
    for module in allowed_modules:
        reviewed_attributes.setdefault(module.split(".")[0], set())
    module_aliases.update(reviewed_attributes)
    # Annotations run when a function is defined, so a module never gets the
    # annotation exception; only from-imported names such as Path or Literal do.
    module_names = set(module_aliases) | {
        alias.asname or alias.name.split(".")[0]
        for node in ast.walk(tree)
        if isinstance(node, ast.Import)
        for alias in node.names
    }
    sys_aliases = {"sys"}
    none_names = {"None"}

    # Conservative across scopes: a timeout name ever bound to None needs review.
    # Limits: dynamic timeouts, indirect __subclasses__,
    # pytest.MonkeyPatch()._setattr, and frame objects.
    def bind_none(target: ast.expr, value: ast.expr) -> bool:
        if isinstance(target, (ast.Name, ast.Attribute)):
            name = ast.unparse(target)
            if ast.unparse(value) in none_names:
                if name in none_names:
                    return False
                none_names.add(name)
                return True
            return False
        if isinstance(target, (ast.Tuple, ast.List)) and isinstance(
            value, (ast.Tuple, ast.List)
        ):
            changed = False
            for item_target, item_value in zip(target.elts, value.elts, strict=False):
                changed = bind_none(item_target, item_value) or changed
            return changed
        return False

    while True:
        changed = False
        for node in ast.walk(tree):
            if isinstance(node, ast.Assign):
                for target in node.targets:
                    changed = bind_none(target, node.value) or changed
            elif (
                isinstance(node, ast.AnnAssign) and node.value is not None
            ) or isinstance(node, ast.NamedExpr):
                assert node.value is not None
                changed = bind_none(node.target, node.value) or changed
            elif isinstance(node, ast.For) and isinstance(
                node.iter, (ast.List, ast.Tuple, ast.Set)
            ):
                for value in node.iter.elts:
                    changed = bind_none(node.target, value) or changed
            elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)):
                positional = [*node.args.posonlyargs, *node.args.args]
                for positional_argument, positional_default in (
                    zip(
                        positional[-len(node.args.defaults) :],
                        node.args.defaults,
                        strict=False,
                    )
                    if node.args.defaults
                    else ()
                ):
                    if ast.unparse(positional_default) in none_names:
                        changed = positional_argument.arg not in none_names or changed
                        none_names.add(positional_argument.arg)
                for keyword_argument, keyword_default in zip(
                    node.args.kwonlyargs, node.args.kw_defaults, strict=False
                ):
                    if (
                        keyword_default is not None
                        and ast.unparse(keyword_default) in none_names
                    ):
                        changed = keyword_argument.arg not in none_names or changed
                        none_names.add(keyword_argument.arg)
        if not changed:
            break

    def has_timeout(call: ast.Call) -> bool:
        return any(
            option.arg == "timeout"
            and all(
                not isinstance(value, ast.Constant) or value.value is not None
                for value in ast.walk(option.value)
            )
            and all(
                not isinstance(value, (ast.Name, ast.Attribute))
                or ast.unparse(value) not in none_names
                for value in ast.walk(option.value)
            )
            for option in call.keywords
        )

    for node in ast.walk(tree):
        if isinstance(node, (ast.Import, ast.ImportFrom)):
            if isinstance(node, ast.ImportFrom):
                assert node.level == 0 and node.module in allowed_from
                assert all(
                    alias.name in allowed_from[node.module] for alias in node.names
                )
            else:
                assert all(alias.name in allowed_modules for alias in node.names)
        if isinstance(node, ast.Import):
            for alias in node.names:
                bound = alias.asname or alias.name
                reviewed_attributes.setdefault(
                    bound, reviewed_attributes.get(alias.name, set())
                )
                module_aliases.add(bound)
                if alias.name == "sys":
                    sys_aliases.add(bound)
                if alias.name in modules:
                    aliases.update(
                        (f"{bound}.{name}", name) for name in modules[alias.name]
                    )
        if isinstance(node, ast.ImportFrom):
            assert node.module is not None
            for alias in node.names:
                bound = alias.asname or alias.name
                try:
                    is_module = (
                        importlib.util.find_spec(f"{node.module}.{alias.name}")
                        is not None
                    )
                except (ImportError, ValueError):
                    is_module = False
                assert not is_module
                reviewed_attributes.setdefault(
                    bound, reviewed_attributes.get(f"{node.module}.{alias.name}", set())
                )
                module_aliases.add(bound)
            if node.module in modules:
                aliases.update(
                    (alias.asname or alias.name, alias.name)
                    for alias in node.names
                    if alias.name in modules[node.module]
                )
            if node.module == "asyncio.subprocess":
                aliases.update(
                    (alias.asname or alias.name, alias.name)
                    for alias in node.names
                    if alias.name in modules["asyncio"]
                )
            if node.module in {"os", "subprocess"}:
                assert all(alias.name not in {"os", "sys"} for alias in node.names)
            if node.module == "sys":
                assert all(alias.name != "modules" for alias in node.names)
    found_call = False
    for node in ast.walk(tree):
        if isinstance(node, ast.Name):
            assert node.id not in {
                "builtins",
                "eval",
                "exec",
                "__import__",
                "vars",
                "globals",
                "locals",
                "__builtins__",
                "getattr",
                "setattr",
                "hasattr",
            }
        if isinstance(node, ast.Attribute):
            if ast.unparse(node.value) in reviewed_attributes:
                assert node.attr in reviewed_attributes[ast.unparse(node.value)]
            assert not node.attr.startswith("__")
            # Objects that hand back a module or a frame's globals.
            assert node.attr not in {
                "parser",
                "module",
                "_flavour",
                "gi_frame",
                "cr_frame",
                "ag_frame",
                "tb_frame",
                "f_globals",
                "f_locals",
                "f_builtins",
                "f_back",
            }
            assert node.attr not in loop_spawns
            assert not (
                node.attr == "modules" and ast.unparse(node.value) in sys_aliases
            )
        if isinstance(node, ast.Name) and node.id in module_aliases:
            parent = parents[node]
            assert (
                (isinstance(parent, ast.Attribute) and parent.value is node)
                or (isinstance(parent, ast.Call) and parent.func is node)
                or (node.id not in module_names and in_annotation(node))
            )
        if isinstance(node, (ast.Name, ast.Attribute)) and ast.unparse(node) in aliases:
            parent = parents[node]
            assert isinstance(parent, ast.Call) and parent.func is node
        if isinstance(node, ast.Call) and ast.unparse(node.func) in aliases:
            assert allow_calls
            found_call = True
            assert aliases[ast.unparse(node.func)] not in unbounded
            if aliases[ast.unparse(node.func)] == "Popen":
                popen_assignment = parents[node]
                assert isinstance(popen_assignment, ast.Assign)
                assert len(popen_assignment.targets) == 1
                receiver = ast.unparse(popen_assignment.targets[0])
                # Popen has no timeout argument; require bounded communication and reap.
                function = next(
                    (
                        function
                        for function in ast.walk(tree)
                        if isinstance(function, ast.FunctionDef)
                        and node in ast.walk(function)
                    ),
                    None,
                )
                assert function is not None
                for method in ("communicate", "wait"):
                    calls = [
                        call
                        for call in ast.walk(function)
                        if isinstance(call, ast.Call)
                        and isinstance(call.func, ast.Attribute)
                        and ast.unparse(call.func.value) == receiver
                        and call.func.attr == method
                    ]
                    assert calls
                    assert all(has_timeout(call) for call in calls)
            else:
                assert has_timeout(node), node.lineno
    assert found_call == allow_calls


@pytest.mark.parametrize("module", ["subprocess.", "sp.", ""])
@pytest.mark.parametrize("name", ["run", "check_output", "Popen", "call", "check_call"])
def test_timeout_guard_refuses_unbounded_calls(module: str, name: str) -> None:
    with pytest.raises(AssertionError):
        assert_bounded_subprocesses(
            "import subprocess as sp\n"
            "from subprocess import run, check_output, Popen, call, check_call\n"
            "def execute():\n    subprocess.run(['command'], timeout=1)\n"
            f"    {module}{name}(['command'])"
        )


def test_timeout_guard_requires_a_subprocess_call() -> None:
    with pytest.raises(AssertionError):
        assert_bounded_subprocesses("import subprocess")


@pytest.mark.parametrize("method", ["communicate", "wait"])
@pytest.mark.parametrize("timeout", ["", "timeout=None"])
def test_timeout_guard_requires_bounded_popen_methods(
    method: str, timeout: str
) -> None:
    with pytest.raises(AssertionError):
        assert_bounded_subprocesses(
            "import subprocess\ndef execute():\n    p = subprocess.Popen(['command'])\n"
            f"    p.{method}({timeout})\n"
            f"    p.{'wait' if method == 'communicate' else 'communicate'}(timeout=1)"
        )


@pytest.mark.parametrize(
    "call",
    [
        "getattr(subprocess, 'run')(['command'])",
        "os.system('command')",
        "asyncio.create_subprocess_exec('command')",
        "asyncio.create_subprocess_shell('command')",
        "os.fork()",
        "os.forkpty()",
        "subprocess.getoutput('command')",
        "subprocess.Popen(['command'])",
        "sp.Popen(['command'])",
        "Popen(['command'])",
    ],
)
def test_timeout_guard_refuses_bypasses(call: str) -> None:
    with pytest.raises(AssertionError):
        assert_bounded_subprocesses(
            "import subprocess as sp, os, asyncio\nfrom subprocess import Popen\n"
            "def execute():\n    subprocess.run(['command'], timeout=1)\n"
            f"    p = {call}\n"
            "    other.communicate(timeout=1)\n    other.wait(timeout=1)"
        )


@pytest.mark.parametrize(
    "bypass",
    [
        "subprocess.run('x', timeout=None)",
        "os.system('x', timeout=1)",
        "subprocess.getoutput('x', timeout=1)",
        "subprocess.getstatusoutput('x', timeout=1)",
        "os.popen('x', timeout=1)",
        *[
            f"os.{name}('x', timeout=1)"
            for group in (
                ("spawnl", "spawnle", "spawnlp", "spawnlpe"),
                ("spawnv", "spawnve", "spawnvp", "spawnvpe"),
                ("posix_spawn", "posix_spawnp", "execl", "execle"),
                ("execlp", "execlpe", "execv", "execve", "execvp", "execvpe"),
            )
            for name in group
        ],
        "r = subprocess.run",
        "functools.partial(subprocess.run, 'x', timeout=1)",
        "map(subprocess.run, [])",
        "s = subprocess; s.run('x', timeout=1)",
        "from subprocess import os as o; o.system('x')",
        "from os import sys as s; s.modules['subprocess'].run('x')",
    ],
)
def test_timeout_guard_refuses_indirection_and_unbounded_apis(bypass: str) -> None:
    with pytest.raises(AssertionError):
        assert_bounded_subprocesses("subprocess.run('x', timeout=1)\n" + bypass)


@pytest.mark.parametrize(
    "bypass",
    [
        "import pty",
        "import multiprocessing as mp",
        "import importlib",
        "__import__('subprocess')",
        "import warehouse_gateway_support",
        "from warehouse_gateway_support import docker",
        "from stack.tests import warehouse_gateway_support",
    ],
)
def test_security_file_guard_refuses_other_process_helpers(bypass: str) -> None:
    with pytest.raises(AssertionError):
        assert_bounded_subprocesses(bypass, allow_calls=False)


@pytest.mark.parametrize(
    "bypass",
    [
        "subprocess.__dict__['run']('x', timeout=1)",
        "import sys; sys.modules['subprocess'].run('x', timeout=1)",
        "import sys as system; system.modules['subprocess'].run('x', timeout=1)",
        "asyncio.subprocess.create_subprocess_exec('x', timeout=1)",
        "asyncio.subprocess.create_subprocess_shell('x', timeout=1)",
        "import asyncio.subprocess as asp; asp.create_subprocess_exec('x', timeout=1)",
        "from asyncio.subprocess import create_subprocess_exec as spawn; "
        "spawn('x', timeout=1)",
        "loop.subprocess_exec('x', timeout=1)",
        "loop.subprocess_shell('x', timeout=1)",
        "T = None; subprocess.run('x', timeout=T)",
        "T: int | None = None; subprocess.run('x', timeout=T)",
        "T = None; U = T; subprocess.run('x', timeout=U)",
        "def execute(T=None):\n    subprocess.run('x', timeout=T)",
        "T, U = None, None; subprocess.run('x', timeout=T)",
        "subprocess.run('x', timeout=(T := None))",
        "self.t = None; subprocess.run('x', timeout=self.t)",
        "self.t: int | None = None; subprocess.run('x', timeout=self.t)",
        "self.t = None; T = self.t; subprocess.run('x', timeout=T)",
        "lambda T=None: subprocess.run('x', timeout=T)",
        "lambda *, T=None: subprocess.run('x', timeout=T)",
        "for T in [None]:\n    subprocess.run('x', timeout=T)",
        "for T, U in [(None, 1)]:\n    subprocess.run('x', timeout=T)",
    ],
)
def test_timeout_guard_refuses_dynamic_lookup_and_named_none(bypass: str) -> None:
    with pytest.raises(AssertionError):
        assert_bounded_subprocesses("subprocess.run('x', timeout=1)\n" + bypass)


@pytest.mark.parametrize("method", ["communicate", "wait"])
def test_timeout_guard_refuses_named_none_on_popen(method: str) -> None:
    with pytest.raises(AssertionError):
        assert_bounded_subprocesses(
            "def execute():\n    T = None\n    p = subprocess.Popen(['command'])\n"
            f"    p.{method}(timeout=T)\n"
            f"    p.{'wait' if method == 'communicate' else 'communicate'}(timeout=1)"
        )


@pytest.mark.parametrize(
    "bypass",
    [
        "import builtins",
        "builtins.__import__('subprocess')",
        "eval(\"__import__('subprocess')\")",
        'exec("import subprocess")',
        "import stack.tests",
        "from apps.cli.tests import cli_support",
        "import _posixsubprocess",
        "import ctypes",
        "from . import anfra_render_support",
        "from .anfra_render_support import run_process_group",
        "import sys; sys.modules['warehouse_gateway_support']",
        "import sys as system; system.modules['warehouse_gateway_support']",
        "os.__dict__['system']('x')",
        "from anfra_render_support import warehouse_gateway_support",
        "from anfra_render_support import importlib",
        "from anfra_render_support import subprocess as s; s.run(['x'])",
        "from anfra_render_support import os as o; o.system('x')",
    ],
)
def test_security_file_guard_requires_reviewed_imports_and_no_eval(bypass: str) -> None:
    with pytest.raises(AssertionError):
        assert_bounded_subprocesses(bypass, allow_calls=False)


@pytest.mark.parametrize("allow_calls", [False, True])
@pytest.mark.parametrize(
    "bypass",
    [
        "os.sys.modules['subprocess'].run('x')",
        "subprocess.sys.modules['subprocess'].run('x')",
        "vars(sys)['modules']['subprocess'].run('x')",
        "getattr(sys, 'modules')['subprocess'].run('x')",
        "__builtins__['__import__']('subprocess').run('x')",
        "subprocess.os.system('x')",
        "yaml.unsafe_load('x')",
        "pytest.importorskip('subprocess').run('x')",
        "import os as operating; operating.sys.modules['subprocess'].run('x')",
        "import subprocess as sp; sp.os.system('x')",
        "import sys as system; getattr(system, 'modules')",
        "import yaml as y; y.unsafe_load('x')",
        "import pytest as p; p.importorskip('subprocess').run('x')",
        "import json as j; getattr(j, 'decoder')",
        "import collections.abc; getattr(collections, 'abc')",
        "from cryptography.hazmat.primitives import serialization as s; "
        "getattr(s, 'load_pem_private_key')",
        "from cryptography.hazmat.primitives.asymmetric import rsa; "
        "getattr(rsa, 'generate_private_key')",
        "m = sys; m.modules['subprocess'].run('x')",
        "y = yaml; y.unsafe_load('x')",
        "p = pytest; p.importorskip('subprocess').run('x')",
        "[sys][0].modules['subprocess'].run('x')",
        "pathlib.os.system('x')",
        "json.codecs.sys.modules['subprocess'].run('x')",
        "secrets.os.system('x')",
        "function.__globals__['subprocess'].run('x')",
        "globals()['subprocess'].run('x')",
        "function.__getattribute__('__globals__')['subprocess'].run('x')",
        "from shutil import os as o; o.system('x')",
        "from os import path as p; p.os.system('x')",
        "from subprocess import builtins as b; b.__import__('os').system('x')",
        "import os.path as op; op.os.system('x')",
        "import importlib; importlib.import_module('subprocess')",
        "shutil.os.system('x')",
        "def f(): pass\ngetattr(f, '__globals__')['subprocess'].run('x')",
        "locals()['subprocess'].run('x')",
        "f.__builtins__['__import__']('subprocess')",
        "().__class__.__base__.__subclasses__()",
        "import collections.abc as c; c.sys.modules['subprocess'].run('x')",
        "from pathlib import Path; Path.parser.os.system('x')",
        "@pytest.mark.parametrize('s', [subprocess])\ndef test_x(s):\n    s.run('x')",
        "@pytest.mark.parametrize('o', [os])\ndef test_x(o):\n    o.system('x')",
        "def g() -> (lambda m: m.modules['subprocess'].run('x'))(sys): pass",
        "def g(x: (m := sys)): pass\nm.modules['subprocess'].run('x')",
        "@(lambda m: m.modules['subprocess'].run('x'))(sys)\ndef g(): pass",
        "def g(x: [sys][0]): pass",
        "from pathlib import Path; Path('x').parser.os.system('x')",
        "def t(tmp_path): tmp_path.parser.os.system('x')",
        "def t(request): request.module.subprocess.run('x')",
        "(i for i in ()).gi_frame.f_globals['subprocess'].run('x')",
        "(i for i in ()).gi_frame.f_builtins['__import__']('subprocess')",
        "class C:\n    def __getitem__(self, m):\n        return m.run('x')\n"
        "def g(x: C()[subprocess]): pass",
        "class C:\n    def __getitem__(self, m):\n        return m.system('x')\n"
        "def g(x: C()[os]): pass",
        "class C:\n    def __or__(self, m):\n        return m.run('x')\n"
        "def g(x: C() | subprocess): pass",
        "class C:\n    def __ror__(self, m):\n        return m.run('x')\n"
        "def g() -> subprocess | C(): pass",
        "class C:\n    def __class_getitem__(cls, m):\n        return m.run('x')\n"
        "def g(x: C[subprocess]): pass",
        "class C:\n    def __getitem__(self, m):\n        return m[0].run('x')\n"
        "def g(x: C()[subprocess, 1]): pass",
        "class C:\n    def __getitem__(self, m):\n        return m.run('x')\n"
        "def g(*a: C()[subprocess]): pass",
        "import subprocess as sp\nclass C:\n    def __getitem__(self, m):\n"
        "        return m.run('x')\ndef g(x: C()[sp]): pass",
    ],
)
def test_timeout_guard_refuses_unreviewed_module_attributes(
    bypass: str, allow_calls: bool
) -> None:
    source = "subprocess.run('x', timeout=1)\n" if allow_calls else ""
    with pytest.raises(AssertionError):
        assert_bounded_subprocesses(source + bypass, allow_calls=allow_calls)
