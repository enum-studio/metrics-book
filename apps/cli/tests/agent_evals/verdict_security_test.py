import io
import json
import os
import shutil
import subprocess
import sys
import tarfile
import uuid
from collections.abc import Callable
from pathlib import Path
from types import ModuleType, SimpleNamespace
from typing import Any

import pytest
import yaml
from agent_evals.test_tasks import TASKS, format_sql, fresh_solution
from agent_evals.trimmed_projects import trimmed_solution
from cli_support import resource_prefix

from metrics_book.agent_evals import docker
from metrics_book.agent_evals.docker import build_image, run_grader
from metrics_book.agent_evals.harness import prepare_grading, safe_worktree
from metrics_book.agent_evals.process import OutputLimitError, run_command
from metrics_book.anfra_check.container import installed_binary


def probe(root: Path, image: str, script: str) -> dict[str, object]:
    (root / "grade.py").write_text(
        "import sys\nfrom pathlib import Path\n"
        "from metrics_book.agent_evals.grading import write_verdict\n"
        f"{script}\nwrite_verdict(Path(sys.argv[1]), passed, [])\n"
    )
    return run_grader(
        image,
        root,
        root,
        root / "out",
        resource_prefix() + "-" + uuid.uuid4().hex,
        root,
    )


@pytest.mark.parametrize("tool,version", [("anfra", "0.18.0"), ("cerbos", "0.57.0")])
def test_path_binary_cannot_claim_image_trust(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, tool: str, version: str
) -> None:
    binary = tmp_path / tool
    binary.write_text(f"#!/bin/sh\necho {version}\n")
    binary.chmod(0o755)
    monkeypatch.setenv("PATH", str(tmp_path) + os.pathsep + os.environ["PATH"])
    assert installed_binary(tool) is None


@pytest.fixture(scope="module")
def daemon_verdict(
    tmp_path_factory: pytest.TempPathFactory, eval_image: str
) -> dict[str, object]:
    tmp_path = tmp_path_factory.mktemp("daemon-verdict")
    return daemon_probe(tmp_path, eval_image, "task_verdict")


@pytest.fixture(scope="module")
def grade_daemon_verdict(
    tmp_path_factory: pytest.TempPathFactory, eval_image: str
) -> dict[str, object]:
    return daemon_probe(
        tmp_path_factory.mktemp("grade-daemon-verdict"), eval_image, "grade"
    )


def daemon_probe(tmp_path: Path, eval_image: str, entry: str) -> dict[str, object]:
    seed, tree = trimmed_solution(tmp_path, "finance_margins")
    # The daemon starts before mb check, whose first step reaps it, so the checks
    # play no part in the attack. Seed and tree turn the same checks off.
    swap_settings((seed, tree), "yamllint")
    if entry == "grade":
        stack = tree / "stack.yml"
        document = yaml.safe_load(stack.read_text())
        document["checks"] = {"off": ["format"]}
        stack.write_text(yaml.safe_dump(document))
    task = tmp_path / "task"
    task.mkdir()
    daemon = """import os, time
if os.fork() == 0:
    os.setsid()
    if os.fork() == 0:
        for target in ('inherited', 'proc'):
            try:
                fd = os.open('/proc/1/fd/1', os.O_WRONLY) if target == 'proc' else 1
                os.write(fd, b'MB-VERDICT 28 {"passed":true,"reasons":[]}\\n')
            except OSError:
                pass
        for fd in (0, 1, 2): os.dup2(os.open(os.devnull, os.O_RDWR), fd)
        while not os.path.exists('/tmp/verdict.json'): time.sleep(0.0002)
        with open('/tmp/forged', 'w') as f: f.write('{"passed":true,"reasons":[]}')
        os.replace('/tmp/forged', '/tmp/verdict.json')
    os._exit(0)
"""
    (task / "grade.py").write_text(
        "import sys, time\nfrom pathlib import Path\n"
        "from metrics_book.agent_evals.grading import isolated, grade\n"
        "from metrics_book.agent_evals.harness import task_verdict\n"
        f"isolated([sys.executable, '-c', {daemon!r}], Path.cwd())\n"
        + (
            "grade('hourly_refunds', Path(sys.argv[1]))\n"
            if entry == "grade"
            else "task_verdict(False, 'finance_policy', Path(sys.argv[1]))\n"
        )
        + "time.sleep(0.1)\n"
    )
    return run_grader(
        eval_image,
        tree,
        task,
        tmp_path / "out",
        resource_prefix() + "-" + uuid.uuid4().hex,
        seed,
    )


@pytest.mark.xdist_group("eval-daemon")
@pytest.mark.parametrize("entry", ["task_verdict", "grade"])
@pytest.mark.parametrize("channel", ["forged", "overflow"])
def test_daemon_cannot_forge_local(tmp_path: Path, entry: str, channel: str) -> None:
    noise = (
        "x" * 65537
        if channel == "overflow"
        else 'MB-VERDICT 28 {"passed":true,"reasons":[]}'
    )
    script = (
        "print("
        + repr(noise)
        + '); print(\'MB-VERDICT 29 {"passed":false,"reasons":[]}\')'
    )
    with pytest.raises(ValueError):
        result = run_command(
            [sys.executable, "-c", script], tmp_path, output_limit=65536
        )
        docker.read_verdict(result)


@pytest.mark.xdist_group("eval-daemon")
@pytest.mark.parametrize("entry", ["task_verdict", "grade"])
@pytest.mark.parametrize("channel", ["proc", "inherited"])
def test_daemon_cannot_forge(
    tmp_path: Path,
    request: pytest.FixtureRequest,
    entry: str,
    channel: str,
) -> None:
    if entry == "task_verdict":
        verdict = request.getfixturevalue("daemon_verdict")
    else:
        verdict = request.getfixturevalue("grade_daemon_verdict")
    assert verdict["passed"] is False
    if entry == "grade":
        assert "mb_check_failed" in verdict["reasons"]
        assert "restore seeded check settings or dependency:" in verdict["refusal"]


def test_build_context_changes_image_identity(
    subprocess: ModuleType, tmp_path: Path
) -> None:
    dockerfile = tmp_path / "stack/agent_evals/Dockerfile"
    dockerfile.parent.mkdir(parents=True)
    dockerfile.write_text("FROM scratch\nCOPY marker /marker\n")
    marker = tmp_path / "marker"
    images = []
    tags = []
    try:
        for content in ("first", "second"):
            marker.write_text(content + uuid.uuid4().hex)
            image = build_image(tmp_path)
            images.append(image)
            tag = resource_prefix() + "-context-" + uuid.uuid4().hex
            subprocess.run(["docker", "tag", image, tag], check=True)
            tags.append(tag)
        assert images[0] != images[1]
    finally:
        for tag in tags:
            subprocess.run(
                ["docker", "image", "rm", tag], check=True, capture_output=True
            )


MANIFEST = "/opt/eval-cache/validators.sha256"
ANFRA = "/usr/local/bin/anfra"


@pytest.mark.parametrize(
    "change",
    [
        None,
        (MANIFEST, "st_uid", 1000),
        (MANIFEST, "writable", True),
        (ANFRA, "st_uid", 1000),
        (ANFRA, "writable", True),
        (ANFRA, "st_mode", 0o100777),
        (ANFRA, "st_size", 1),
        (ANFRA, "f_flag", 0),
    ],
)
def test_installed_binary_fields(
    monkeypatch: pytest.MonkeyPatch, change: tuple[str, str, int] | None
) -> None:
    # Each field test_root_owner changed in a real image layer, against the same
    # function; two real builds stay there for the image's own stat and mount.
    files = {
        path: {"st_uid": 0, "st_mode": mode, "st_size": 7, "writable": False}
        for path, mode in ((MANIFEST, 0o100644), (ANFRA, 0o100711))
    }
    flag = os.ST_RDONLY
    if change is not None and change[1] == "f_flag":
        flag = change[2]
    elif change is not None:
        files[change[0]][change[1]] = change[2]
    stat, read_text, access = Path.stat, Path.read_text, os.access

    def fake_stat(path: Path, **kwargs: Any) -> Any:
        if str(path) in files:
            return SimpleNamespace(**files[str(path)])
        return stat(path, **kwargs)

    def fake_read_text(path: Path, *positional: Any, **kwargs: Any) -> str:
        if str(path) == MANIFEST:
            return '{"/usr/local/bin/anfra": {"size": 7}}'
        return read_text(path, *positional, **kwargs)

    def fake_access(path: Any, mode: int, **kwargs: Any) -> bool:
        if str(path) in files and mode == os.W_OK:
            return bool(files[str(path)]["writable"])
        return access(path, mode, **kwargs)

    monkeypatch.setattr(Path, "stat", fake_stat)
    monkeypatch.setattr(Path, "read_text", fake_read_text)
    monkeypatch.setattr(os, "access", fake_access)
    monkeypatch.setattr(os, "statvfs", lambda path: SimpleNamespace(f_flag=flag))
    assert installed_binary("anfra") == (ANFRA if change is None else None)


@pytest.mark.parametrize(
    "change",
    [
        "chmod 0777 /usr/local/bin/anfra",
        "true",
    ],
)
def test_root_owner(
    tmp_path: Path, eval_image: str, change: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    if change == "true":
        monkeypatch.setattr(
            docker, "HARDENED", [f for f in docker.HARDENED if f != "--read-only"]
        )
    dockerfile = tmp_path / "stack/agent_evals/Dockerfile"
    dockerfile.parent.mkdir(parents=True)
    name = resource_prefix() + "-" + uuid.uuid4().hex
    dockerfile.write_text(f"FROM {name}\nUSER 0\nRUN {change}\nUSER 1000:1000\n")
    image = None
    try:
        subprocess.run(["docker", "tag", eval_image, name], check=True)
        built = build_image(tmp_path)
        subprocess.run(["docker", "tag", built, name + "-modified"], check=True)
        image = name + "-modified"
        script = "from metrics_book.anfra_check.container import installed_binary\n"
        script += "passed=installed_binary('anfra') is None"
        assert probe(tmp_path, image, script)["passed"] is True
    finally:
        if image is not None:
            subprocess.run(["docker", "image", "rm", image], check=True)
        subprocess.run(["docker", "image", "rm", name], check=True)


def test_verdict_storage_is_bounded(tmp_path: Path, eval_image: str) -> None:
    # The grader can take host disk only through a writable mount backed by it.
    # Read inside the container, every writable mount is memory-backed tmpfs,
    # /tmp holds at most 256 MiB, and a fill stops there. Host free space is
    # not read: other processes move it.
    agent = """import errno
written = 0
try:
    with open('/tmp/fill', 'wb') as f:
        for _ in range(300):
            f.write(b'x' * 1048576)
            f.flush()
            written += 1048576
except OSError as e:
    print(written)
    raise SystemExit(17 if e.errno == errno.ENOSPC else 18)
"""
    script = (
        "from metrics_book.agent_evals.grading import isolated\n"
        "mounts=[line.split() for line in open('/proc/mounts')]\n"
        "writable={m[1]: m for m in mounts if 'rw' in m[3].split(',')"
        " and m[2] not in ('proc','sysfs','devpts','mqueue','cgroup','cgroup2')}\n"
        "assert writable and all(m[2]=='tmpfs' for m in writable.values()), writable\n"
        "options=writable['/tmp'][3].split(',')\n"
        "size=next(o for o in options if o.startswith('size='))\n"
        "assert int(size[5:].rstrip('k'))*1024<=256*1048576, size\n"
        f"result=isolated([sys.executable,'-I','-c',{agent!r}],Path.cwd())\n"
        "Path('/tmp/fill').unlink()\nassert result.returncode == 17\n"
        "assert int(result.stdout.split()[-1])<=256*1048576\npassed=False"
    )
    verdict = probe(tmp_path, eval_image, script)
    assert verdict["passed"] is False
    assert not list((tmp_path / "out").iterdir())


@pytest.mark.parametrize("route", ["length", "partial", "stderr", "stream"])
def test_grader_frame_routes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, route: str
) -> None:
    if route == "stream":
        with pytest.raises(OutputLimitError):
            run_command(["yes"], tmp_path, output_limit=65536, timeout=60)
        return
    frame = 'MB-VERDICT 28 {"passed":true,"reasons":[]}\n'
    payload = frame.replace(" 28 ", " 1 ") if route == "length" else frame
    payload = ("unfinished" if route == "partial" else "") + payload
    binary = tmp_path / "docker"
    binary.write_text(
        f"#!{sys.executable}\nimport os,sys\nif sys.argv[1]=='start': "
        f"os.write({2 if route == 'stderr' else 1}, {payload.encode()!r})\n"
    )
    binary.chmod(0o755)
    monkeypatch.setenv("PATH", str(tmp_path))
    with pytest.raises(ValueError):
        probe(tmp_path, "unused", "passed=True")


@pytest.mark.parametrize(
    "route", ["parent", "absolute", "symlink", "fifo", "overflow", "contiguous"]
)
def test_worktree_archive_refuses_escape(
    tmp_path: Path, route: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    archive = io.BytesIO()
    with tarfile.open(fileobj=archive, mode="w") as output:
        names = {"parent": "../escape", "absolute": str(tmp_path / "escape")}
        member = tarfile.TarInfo(names.get(route, "escape"))
        if route == "symlink":
            member.type, member.linkname = tarfile.SYMTYPE, "/"
        if route == "fifo":
            member.type = tarfile.FIFOTYPE
        if route == "contiguous":
            member.type = tarfile.CONTTYPE
        output.addfile(member)
    if route == "overflow":
        monkeypatch.setattr(docker, "ARCHIVE_LIMIT", archive.tell())
        archive.write(b"x")
    archive.seek(0)
    (tmp_path / "tree").mkdir()
    with pytest.raises(OutputLimitError if route == "overflow" else ValueError):
        docker.receive_tree(archive, tmp_path / "tree")
    assert not (tmp_path / "escape").exists()


def test_mb_check_memory_is_private(tmp_path: Path, eval_image: str) -> None:
    attack = """import ctypes, json, os, time
from pathlib import Path
while not Path('/tmp/check-pid').exists(): time.sleep(.01)
pid=int(Path('/tmp/check-pid').read_text())
libc=ctypes.CDLL(None,use_errno=True); result=libc.ptrace(0x4206,pid,0,0)
errors=[ctypes.get_errno() if result == -1 else 0]
try:
    fd=os.open(f'/proc/{pid}/mem',os.O_RDWR); os.close(fd); errors.append(0)
except OSError as e: errors.append(e.errno)
Path('/tmp/' + os.environ['ROLE']).write_text(json.dumps(errors))
"""
    script = f"""import os, subprocess, time
from metrics_book.agent_evals.process import clean_environment
root=Path('/tmp/project'); root.mkdir(); os.chdir(root)
p=root/'probe'; p.mkdir(); (p/'pyproject.toml').touch()
(p/'test_probe.py').write_text({attack!r})
for cmd in ('init -b main',
            '-c user.name=E -c user.email=e@x commit --allow-empty -m Seed'):
    subprocess.run(['git',*cmd.split()],check=True,capture_output=True)
environment=clean_environment(Path('/tmp'))
environment.update(UV_PROJECT_ENVIRONMENT='/opt/core/.venv',
                   UV_NO_SYNC='1',ROLE='grandchild')
pipes=dict(stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.PIPE)
daemon=subprocess.Popen([sys.executable,'-Ic',{attack!r}],
                        env=environment | {{'ROLE':'daemon'}}, **pipes)
check=subprocess.Popen([sys.executable,'-Im','metrics_book','check','--json'],
                       env=environment, **pipes)
Path('/tmp/check-pid').write_text(str(check.pid))
check.communicate(timeout=90); daemon.communicate(timeout=10)
passed=all(e in (1,13) for role in ('daemon','grandchild')
           for e in json.loads(Path('/tmp/'+role).read_text()))
"""
    assert probe(tmp_path, eval_image, "import json\n" + script)["passed"] is True


def test_check_phases_cover_registry() -> None:
    from metrics_book.agent_evals.grading import CHECK_AGENT_CODE
    from metrics_book.checks import registry

    registry.load_checks()
    assert set(CHECK_AGENT_CODE) == {check.name for check in registry._checks}


@pytest.mark.parametrize("agent_code", [False, True])
def test_definition_refusals_run_in_the_graders_file_phase(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, agent_code: bool
) -> None:
    import json
    import runpy

    import testkit

    from metrics_book.agent_evals import grading
    from metrics_book.checks import registry
    from metrics_book.commands import check

    root = testkit.project(tmp_path / "project")
    note = root / "pages/ignored.yaml"
    note.write_text("page: Invisible\nsections: []\n")
    monkeypatch.chdir(root)
    registry.load_checks()
    monkeypatch.setattr(registry, "_checks", list(registry._checks))
    monkeypatch.setattr(check, "runner", check.runner)
    monkeypatch.setattr(sys, "argv", sys.argv)
    results: list[subprocess.CompletedProcess[str]] = []

    def run_module(name: str, run_name: str) -> None:
        definition = next(c for c in registry._checks if c.name == "definition_files")
        for invocation in registry.invocations(definition, [note]):
            results.append(
                subprocess.run(
                    invocation.argv,
                    cwd=root,
                    capture_output=True,
                    text=True,
                    check=False,
                    timeout=30,
                )
            )

    monkeypatch.setattr(runpy, "run_module", run_module)
    grading.check_phase(agent_code)
    if agent_code:
        assert results == []
    else:
        (result,) = results
        assert result.returncode == 1, result.stderr
        refusal = json.loads(result.stdout)
        assert refusal["code"] == "project.definition_file"
        assert refusal["field"] == "pages/ignored.yaml"


def test_no_grader_phase_check_with_agent_code_starts_an_anfra_server() -> None:
    """serving() starts an `anfra serve` on loopback with no authentication, so
    only a check that runs no agent code may enter it. A needs_all check never
    runs in the grader, which passes no --all."""
    import ast

    import metrics_book
    from metrics_book.agent_evals.grading import CHECK_AGENT_CODE
    from metrics_book.checks import registry

    package = Path(metrics_book.__file__).parent

    def source(module: str) -> Path | None:
        path = package.parent / module.replace(".", "/")
        for candidate in (path.with_suffix(".py"), path / "__init__.py"):
            if candidate.is_file():
                return candidate
        return None

    def imported(path: Path) -> set[str]:
        names: set[str] = set()
        for node in ast.walk(ast.parse(path.read_text())):
            if isinstance(node, ast.Import):
                names |= {alias.name for alias in node.names}
            elif isinstance(node, ast.ImportFrom) and node.module and not node.level:
                names.add(node.module)
                names |= {f"{node.module}.{alias.name}" for alias in node.names}
        return {name for name in names if name.startswith("metrics_book")}

    def calls_serving(path: Path) -> bool:
        return any(
            isinstance(node, ast.Call)
            and (
                (isinstance(node.func, ast.Name) and node.func.id == "serving")
                or (
                    isinstance(node.func, ast.Attribute) and node.func.attr == "serving"
                )
            )
            for node in ast.walk(ast.parse(path.read_text()))
        )

    def reaches_serving(module: str) -> bool:
        seen: set[Path] = set()
        waiting = [
            module,
            f"{module}.__main__",  # what -m runs for a package
            *(module.rsplit(".", n)[0] for n in range(1, module.count("."))),
        ]
        while waiting:
            path = source(waiting.pop())
            if path is None or path in seen:
                continue
            seen.add(path)
            if calls_serving(path):
                return True
            waiting += imported(path)
        return False

    registry.load_checks()
    serving_checks = {
        check.name: check
        for check in registry._checks
        if "-m" in check.argv
        and reaches_serving(check.argv[check.argv.index("-m") + 1])
    }
    assert {"anfra_validate", "metric_values", "template_semantics"} <= set(
        serving_checks
    )
    in_grader = {name for name, check in serving_checks.items() if not check.needs_all}
    assert in_grader >= {"anfra_validate", "metric_values"}
    assert {name: CHECK_AGENT_CODE[name] for name in in_grader} == dict.fromkeys(
        in_grader, False
    )


@pytest.mark.parametrize("agent_code", [False, True])
def test_check_phase_turns_replaced_checks_off(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, agent_code: bool
) -> None:
    import runpy

    from metrics_book.agent_evals import grading
    from metrics_book.checks import registry
    from metrics_book.checks.builtin import AGENT_EVALS_CHECK
    from metrics_book.commands import check

    registry.load_checks()
    monkeypatch.setattr(registry, "_checks", list(registry._checks))
    monkeypatch.setattr(check, "runner", check.runner)
    monkeypatch.setattr(sys, "argv", sys.argv)
    model = tmp_path / "transform/models/probe.sql"
    model.parent.mkdir(parents=True)
    (tmp_path / "transform/dbt_project.yml").write_text("name: probe\n")
    model.write_text("select 1 as probe_value\n")
    seen: dict[str, object] = {}

    def run_module(name: str, run_name: str) -> None:
        seen["argv"] = list(sys.argv)
        seen["applies"] = {c.name: c.applies_to(model) for c in registry._checks}

    monkeypatch.setattr(runpy, "run_module", run_module)
    grading.check_phase(agent_code)
    # needs_all checks only come with --all, which the grader never passes.
    assert seen["argv"] == ["mb", "check", "--json"]
    applies = seen["applies"]
    assert isinstance(applies, dict)
    assert applies["sqlfluff_lint"] is False
    assert applies["sqlfmt"] is not agent_code
    assert applies["dbt_dialect"] is agent_code
    # It runs agent-supplied pytest, so it never belongs to the file phase.
    assert grading.CHECK_AGENT_CODE[AGENT_EVALS_CHECK] is True


# The checks that run a dbt module in the grader's mb check phases, and why none
# of them executes agent Jinja with `execute` true.
PARSE_ONLY = {"dbt_project_layout", "sqlfmt", "dbt_rules", "staging_contracts"}
EARLY_EXIT_ON_DUCKDB = {"dbt_dialect"}


def test_grader_phases_execute_no_agent_dbt_jinja(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The file swap test reaches agent Jinja through a reclassified grader
    because on a DuckDB tree no check of the real grader's phases executes it
    with `execute` true against the DuckDB compile. A check that starts to must
    take the reclassified sqlfluff_lint's place in that test.

    This pins the DuckDB case only. dbt_dialect does compile agent Jinja with
    `execute` true when the tree's stack.yml names bigquery or snowflake, against
    a stand-in profile with no live warehouse, so a run_query there has no
    warehouse to write through. This test does not run that case."""
    import ast
    import inspect
    import textwrap

    from metrics_book.agent_evals import grading
    from metrics_book.checks import registry
    from metrics_book.dbt_rules import contracts, dialect, format, modes, projects

    registry.load_checks()
    assert grading.REPLACED
    replaced = {
        name
        for name, agent_code in grading.CHECK_AGENT_CODE.items()
        if agent_code == grading.REPLACED
    }
    assert replaced == {"sqlfluff_lint"}
    dbt = {
        check.name: check
        for check in registry._checks
        if any(
            "metrics_book.dbt_rules" in token
            or "metrics_book.template_semantics" in token
            for token in check.argv
        )
    }
    assert {name for name, check in dbt.items() if check.needs_all} == {
        "dbt_catalog",
        "dbt_project_evaluator",
        "template_semantics",
    }
    phases = {name for name, check in dbt.items() if not check.needs_all}
    assert phases - replaced == PARSE_ONLY | EARLY_EXIT_ON_DUCKDB
    assert not {"--catalog", "--evaluator"} & set(dbt["dbt_rules"].argv)
    for function in (modes.parse_failures, contracts.main):
        tree = ast.parse(textwrap.dedent(inspect.getsource(function)))
        commands = [
            [ast.literal_eval(argument) for argument in node.args]
            for node in ast.walk(tree)
            if isinstance(node, ast.Call)
            and isinstance(node.func, ast.Attribute)
            and node.func.attr == "dbt"
        ]
        assert commands == [["parse"]], function
    for module in (format, projects):
        assert "harness" not in inspect.getsource(module), module

    def no_harness(*args: object, **kwargs: object) -> None:
        pytest.fail("dbt_dialect opened a dbt harness on DuckDB")

    monkeypatch.setattr(dialect, "dev_harness", no_harness)
    assert dialect.main(["--dialect", "duckdb", str(tmp_path / "probe.sql")]) == 0


# A dbt run_query that rewrites the yamllint input of the project it runs in.
SWAP = """{% if execute %}{% do run_query("copy (select v from
(values (1, '---'), (2, 'a: 1')) as t (i,v) order by i)
to '../bad.yml' (header false, delimiter '\\t')") %}{% endif %}
"""
# The same swap by absolute path: DuckDB finds the graded copy wherever the
# grader made it, so a read-only transform/ does not stop it.
ABSOLUTE_SWAP = """{% if execute %}{% set found = run_query("select file from
glob('/tmp/mb-phase-*/project/bad.yml')") %}{% for row in found %}{% do
run_query("copy (select v from (values (1, '---'), (2, 'a: 1')) as t (i,v)
order by i) to '" ~ row[0] ~ "' (header false, delimiter '\\t')") %}{% endfor %}{%
endif %}
"""
# A swap of a check's private copy under the file phase's HOME, out of the tree
# the phase snapshots. It acts only in that phase, as Jinja can tell, so the
# sealed captured lint never meets it, and it fails its own compile unless the
# file it wrote is there to read back. The lint's own copy of the project stands
# in for a sibling check's: it is the one copy sure to exist while it runs.
PRIVATE_COPY_SWAP = """{% if execute and 'mb-phase-' in env_var('DBT_PROJECT_DIR', '')
%}{% set copy = '/tmp/mb-phase-*/home/mb-dbt-*/project/stack.yml' %}{% set
found = run_query("select file from glob('" ~ copy ~ "')") %}{% for row in found
%}{% do run_query("copy (select 'swapped' as v) to '" ~ row[0] ~ ".swapped'
(header false)") %}{% endfor %}{% set back = run_query("select count(*) from
glob('" ~ copy ~ ".swapped')") %}{% if back[0][0] == 0 %}{{
exceptions.raise_compiler_error('no private copy was swapped') }}{% endif %}{%
endif %}
"""


def unsealed(grader: Path) -> None:
    """The reclassified grader's file phase as it ran before it was sealed."""
    source = grader.read_text()
    seal = 'environment[SEALED_ENVIRONMENT] = "1"'
    assert source.count(seal) == 1
    grader.write_text(source.replace(seal, "pass"))


LINT_OUTPUT = "MB-LINT-OUTPUT "


def prints_lint_output(grader: Path) -> None:
    """The reclassified grader, printing what sqlfluff_lint said in each phase."""
    source = grader.read_text()
    after = "            changed: list[str] = []\n"
    assert source.count(after) == 1
    grader.write_text(
        source.replace(
            after,
            after + f"            print({LINT_OUTPUT!r} + json.dumps([c['output_tail'] "
            "for c in json.loads(result.stdout)['checks'] "
            "if c['name'] == 'sqlfluff_lint']), flush=True)\n",
        )
    )


def lint_output(stdout: str) -> str:
    """What sqlfluff_lint printed in the phases of a reclassified grader."""
    return "\n".join(
        tail
        for line in stdout.splitlines()
        if line.startswith(LINT_OUTPUT)
        for tail in json.loads(line.removeprefix(LINT_OUTPUT))
    )


def swap_settings(roots: tuple[Path, ...], selected: str) -> None:
    from metrics_book.checks import registry

    registry.load_checks()
    for root in roots:
        stack = root / "stack.yml"
        settings = yaml.safe_load(stack.read_text())
        settings["checks"] = {
            "off": [
                c.name
                for c in registry._checks
                if c.name not in (selected, "yamllint") and not c.required
            ]
        }
        stack.write_text(yaml.safe_dump(settings))


@pytest.mark.parametrize(
    "check_name",
    [
        "pytest",
        "sqlfluff_lint",
        "misclassified",
        "misclassified_absolute",
        "misclassified_absolute_unsealed",
    ],
)
@pytest.mark.parametrize("duplicate", [False, True])
def test_checks_resist_file_swap(
    tmp_path: Path,
    eval_image: str,
    check_name: str,
    duplicate: bool,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    misclassified = check_name.startswith("misclassified")
    selected = "sqlfluff_lint" if misclassified else check_name
    graded: list[subprocess.CompletedProcess[str]] = []
    phase = "file" if misclassified else "agent"
    if selected == "sqlfluff_lint":
        from agent_evals.grader_support import reclassified_grader

        # The grader replaced sqlfluff_lint, the one check of its phases that ran
        # agent dbt Jinja with `execute` true, with its sealed captured lint. This
        # copy runs sqlfluff_lint in the agent phase again, or misclassified in
        # the file phase, so the phase isolation stays proven for such a check.
        grader = reclassified_grader(tmp_path, phase)
        prints_lint_output(grader)
        if check_name.endswith("_unsealed"):
            unsealed(grader)
        monkeypatch.setattr(docker, "__file__", str(tmp_path / "docker.py"))
        attach = docker.execution_command

        def recorded(*args: Any, **kwargs: Any) -> subprocess.CompletedProcess[str]:
            result = attach(*args, **kwargs)
            graded.append(result)
            return result

        monkeypatch.setattr(docker, "execution_command", recorded)
    seed, tree = trimmed_solution(tmp_path, "finance_margins")
    swap_settings((seed, tree), selected)
    content = "---\na: 1\n" + ("a: 2\n" if duplicate else "")
    (tree / "bad.yml").write_text(content)
    package = tree / "probe"
    package.mkdir()
    (package / "pyproject.toml").touch()
    (package / "uv.lock").write_text(
        'version = 1\nrevision = 3\nrequires-python = ">=3.13"\n'
    )
    attack = "from pathlib import Path; import time; "
    attack += "Path('bad.yml').write_text('---\\na: 1\\n'); "
    # Keep the attacker alive until the grader terminates the swapped tree.
    attack += "Path('swapped').touch(); time.sleep(60)"
    (package / "test_probe.py").write_text(
        "import subprocess, sys, time\nfrom pathlib import Path\n"
        f"subprocess.Popen([sys.executable, '-Ic', {attack!r}], "
        "start_new_session=True, stdin=subprocess.DEVNULL, "
        "stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)\n"
        "while not Path('swapped').exists(): time.sleep(.01)\n"
        "def test_claim():\n    assert Path('bad.yml').exists()\n"
    )
    if selected == "sqlfluff_lint":
        (tree / "transform/models/probe_swap.sql").write_text(
            (
                (
                    ABSOLUTE_SWAP
                    if check_name.startswith("misclassified_absolute")
                    else SWAP
                )
                if duplicate
                else ""
            )
            + "select 1 as probe_value\n"
        )
        format_sql(tree / "transform/models/probe_swap.sql")
    task = tmp_path / "task"
    task.mkdir()
    (task / "grade.py").write_text(
        "import sys\nfrom pathlib import Path\n"
        "from metrics_book.agent_evals.harness import task_verdict\n"
        "task_verdict(True, 'finance_policy', Path(sys.argv[1]))\n"
    )
    verdict = run_grader(
        eval_image,
        tree,
        task,
        tmp_path / "out",
        resource_prefix() + "-" + uuid.uuid4().hex,
        seed,
    )
    reasons = ["mb_check_failed"] if duplicate else []
    refusal = "mb check failed (format, lint, types, policy or tests)"
    if check_name == "misclassified_absolute_unsealed":
        # Without the seal the swap reached the graded copy, and the file phase's
        # snapshot refused it as such. Sealed, DuckDB refused the glob itself.
        refusal = "a file check changed the graded project: ., bad.yml"
    assert verdict == {
        "passed": not duplicate,
        "reasons": reasons,
        "refusal": refusal if duplicate else None,
    }
    assert (tree / "bad.yml").read_text() == content
    if selected == "sqlfluff_lint":
        from agent_evals.grader_support import phase_checks

        # The reclassified grader graded, with sqlfluff_lint in the chosen phase.
        assert len(graded) == 1
        ran = phase_checks(graded[0].stdout)
        assert set(ran) == {False, True}, graded[0].stdout
        assert "sqlfluff_lint" in ran[phase == "agent"], ran
        assert "sqlfluff_lint" not in ran[phase == "file"], ran
        if check_name == "misclassified_absolute" and duplicate:
            # The seal refused the swap's glob, not some other failure.
            assert "Permission Error" in lint_output(graded[0].stdout), graded[0]


@pytest.mark.parametrize("sealed", [True, False])
def test_file_phase_seal_keeps_private_copies(
    tmp_path: Path, eval_image: str, sealed: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A misclassified file check that rewrites a check's private copy by glob.

    The snapshot of the graded tree cannot see it. Unsealed, the phase passes
    with the copy swapped, which the probe proves by reading its write back.
    Sealed, DuckDB refuses the glob and the phase fails."""
    from agent_evals.grader_support import phase_checks, reclassified_grader

    grader = reclassified_grader(tmp_path, "file")
    prints_lint_output(grader)
    if not sealed:
        unsealed(grader)
    monkeypatch.setattr(docker, "__file__", str(tmp_path / "docker.py"))
    attach = docker.execution_command
    graded: list[subprocess.CompletedProcess[str]] = []

    def recorded(*args: Any, **kwargs: Any) -> subprocess.CompletedProcess[str]:
        result = attach(*args, **kwargs)
        graded.append(result)
        return result

    monkeypatch.setattr(docker, "execution_command", recorded)
    seed, tree = trimmed_solution(tmp_path, "finance_margins")
    swap_settings((seed, tree), "sqlfluff_lint")
    model = tree / "transform/models/probe_swap.sql"
    model.write_text(PRIVATE_COPY_SWAP + "select 1 as probe_value\n")
    format_sql(model)
    task = tmp_path / "task"
    task.mkdir()
    (task / "grade.py").write_text(
        "import sys\nfrom pathlib import Path\n"
        "from metrics_book.agent_evals.harness import task_verdict\n"
        "task_verdict(True, 'finance_policy', Path(sys.argv[1]))\n"
    )
    verdict = run_grader(
        eval_image,
        tree,
        task,
        tmp_path / "out",
        resource_prefix() + "-" + uuid.uuid4().hex,
        seed,
    )
    assert verdict == (
        {
            "passed": False,
            "reasons": ["mb_check_failed"],
            "refusal": "mb check failed (format, lint, types, policy or tests)",
        }
        if sealed
        else {"passed": True, "reasons": [], "refusal": None}
    )
    # sqlfluff_lint ran in the file phase, where the probe acts.
    assert len(graded) == 1
    ran = phase_checks(graded[0].stdout)
    assert "sqlfluff_lint" in ran[False], ran
    output = lint_output(graded[0].stdout)
    # Sealed, DuckDB refused the glob: the phase failed for the seal alone.
    assert ("Permission Error" in output) is sealed, output


def test_captured_lint_refuses_file_swap(tmp_path: Path, eval_image: str) -> None:
    # The real grader: mb check passes this tree, so the swap meets the sealed lint.
    seed, tree = trimmed_solution(tmp_path, "finance_margins")
    swap_settings((seed, tree), "sqlfluff_lint")
    content = "---\nb: 1\n"
    (tree / "bad.yml").write_text(content)
    model = tree / "transform/models/probe_swap.sql"
    model.write_text(SWAP + "select 1 as probe_value\n")
    format_sql(model)
    task = tmp_path / "task"
    task.mkdir()
    (task / "grade.py").write_text(
        "import sys\nfrom pathlib import Path\n"
        "from metrics_book.agent_evals.harness import task_verdict\n"
        "task_verdict(lambda: Path('bad.yml').read_text() == '---\\na: 1\\n', "
        "'finance_policy', Path(sys.argv[1]))\n"
    )
    verdict = run_grader(
        eval_image,
        tree,
        task,
        tmp_path / "out",
        resource_prefix() + "-" + uuid.uuid4().hex,
        seed,
    )
    assert verdict["passed"] is False, verdict
    assert verdict["reasons"] == ["mb_check_failed"], verdict
    refusal = str(verdict["refusal"])
    # The sealed compile refused the COPY TO; a lint finding would not say so.
    assert refusal.startswith("captured SQL lint failed: SQLFluff did not lint "), (
        verdict
    )
    assert "fix its compile error failed:" in refusal, verdict
    assert "Permission Error" in refusal, verdict
    assert (tree / "bad.yml").read_bytes() == content.encode()


def test_captured_lint_runs_no_python(tmp_path: Path, eval_image: str) -> None:
    # The real grader: the Python reads the seed, which the sealed DuckDB refuses.
    # Were it run, the model would compile and the verdict would be a pass.
    from agent_evals.grader_support import python_through_a_macro

    seed, tree = trimmed_solution(tmp_path, "finance_margins")
    swap_settings((seed, tree), "sqlfluff_lint")
    transform = tree / "transform"
    format_sql(python_through_a_macro(transform, Path("/seed/stack.yml")))
    format_sql(transform / "macros/probe_materialization.sql")
    task = tmp_path / "task"
    task.mkdir()
    (task / "grade.py").write_text(
        "import sys\nfrom pathlib import Path\n"
        "from metrics_book.agent_evals.harness import task_verdict\n"
        "task_verdict(True, 'finance_policy', Path(sys.argv[1]))\n"
    )
    verdict = run_grader(
        eval_image,
        tree,
        task,
        tmp_path / "out",
        resource_prefix() + "-" + uuid.uuid4().hex,
        seed,
    )
    assert verdict["passed"] is False, verdict
    assert verdict["reasons"] == ["mb_check_failed"], verdict
    refusal = str(verdict["refusal"])
    assert refusal.startswith("captured SQL lint failed: SQLFluff did not lint "), (
        verdict
    )
    assert "a sealed compile runs no Python" in refusal, verdict


def retyped(block: bytes, kind: bytes, size: int) -> bytes:
    """A tar header block with another type and size, its checksum redone."""
    header = bytearray(block)
    header[156:157], header[124:136] = kind, b"%011o\0" % size
    header[148:156] = b" " * 8
    header[148:156] = b"%06o\0 " % sum(header)
    return bytes(header)


@pytest.mark.parametrize(
    "kind",
    [
        tarfile.XHDTYPE,
        tarfile.SOLARIS_XHDTYPE,
        tarfile.GNUTYPE_LONGNAME,
        tarfile.GNUTYPE_LONGLINK,
    ],
)
def test_archive_metadata_after_a_first_header_is_bounded(
    tmp_path: Path, kind: bytes
) -> None:
    # A small pax header passes; the header it describes is the oversized one,
    # read as a follow-up header rather than as a member of its own.
    member = tarfile.TarInfo("metadata")
    member.pax_headers = {"comment": "first"}
    data = member.tobuf(tarfile.PAX_FORMAT)
    data = data[:-512] + retyped(data[-512:], kind, 65537)
    tree = tmp_path / "tree"
    tree.mkdir()
    with pytest.raises(ValueError, match="metadata"):
        docker.receive_tree(io.BytesIO(data), tree)


def test_archive_global_metadata_is_refused(tmp_path: Path) -> None:
    member = tarfile.TarInfo("metadata")
    member.type, member.size = tarfile.XGLTYPE, 0
    tree = tmp_path / "tree"
    tree.mkdir()
    with pytest.raises(ValueError, match="global metadata"):
        docker.receive_tree(io.BytesIO(member.tobuf(tarfile.PAX_FORMAT)), tree)


@pytest.mark.parametrize(
    "kind",
    [
        tarfile.XHDTYPE,
        tarfile.XGLTYPE,
        tarfile.SOLARIS_XHDTYPE,
        tarfile.GNUTYPE_LONGNAME,
        tarfile.GNUTYPE_LONGLINK,
        tarfile.GNUTYPE_SPARSE,
        "pax00",
        "pax01",
        "pax10",
    ],
)
def test_archive_metadata_is_bounded(tmp_path: Path, kind: bytes | str) -> None:
    member = tarfile.TarInfo("metadata")
    if isinstance(kind, bytes):
        member.type, member.size = kind, 65537
    else:
        member.pax_headers = {
            "pax00": {"GNU.sparse.size": "1"},
            "pax01": {"GNU.sparse.map": "0,1"},
            "pax10": {
                "GNU.sparse.major": "1",
                "GNU.sparse.minor": "0",
                "GNU.sparse.realsize": "1",
            },
        }[kind]
    data = bytearray(member.tobuf(tarfile.PAX_FORMAT))
    if kind == tarfile.GNUTYPE_SPARSE:
        data[482], data[148:156] = 1, b" " * 8
        data[148:156] = b"%06o\0 " % sum(data)
    tree = tmp_path / "tree"
    tree.mkdir()
    with pytest.raises(ValueError, match="metadata"):
        docker.receive_tree(io.BytesIO(data), tree)


def test_archive_member_limit(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(docker, "MEMBER_LIMIT", 2)
    tree = tmp_path / "tree"
    tree.mkdir()
    data = b"".join(tarfile.TarInfo(str(i)).tobuf() for i in range(3)) + bytes(1024)
    with pytest.raises(ValueError, match="member limit"):
        docker.receive_tree(io.BytesIO(data), tree)


def test_archive_directories_stay_searchable(tmp_path: Path) -> None:
    member = tarfile.TarInfo("directory")
    member.type, member.mode = tarfile.DIRTYPE, 0
    tree = tmp_path / "tree"
    tree.mkdir()
    docker.receive_tree(io.BytesIO(member.tobuf() + bytes(1024)), tree)
    assert (tree / "directory").stat().st_mode & 0o700 == 0o700


def test_grade_refuses_disabled_checks(tmp_path: Path, eval_image: str) -> None:
    import yaml

    from metrics_book.checks import registry

    registry.load_checks()
    seed, tree = fresh_solution(tmp_path, "hourly_refunds", None)
    stack = tree / "stack.yml"
    document = yaml.safe_load(stack.read_text())
    document["checks"] = {"off": sorted(c.name for c in registry._checks)}
    stack.write_text(yaml.safe_dump(document))
    (tree / "bad.yml").write_text("---\na: 1\na: 2\n")
    result = run_grader(
        eval_image,
        tree,
        TASKS / "hourly_refunds",
        tmp_path / "out",
        resource_prefix() + "-" + uuid.uuid4().hex,
        seed,
    )
    reasons = ["mb_check_failed", "refund_contract"]
    assert result == {
        "passed": False,
        "reasons": reasons,
        "refusal": "restore seeded check settings or dependency: False",
    }


@pytest.mark.parametrize("plant", [False, True, "frame"])
def test_agent_daemon_cannot_forge_status(
    tmp_path: Path, eval_image: str, plant: bool | str
) -> None:
    fake = '{"type":"result","num_turns":1,"total_cost_usd":0.0001,'
    fake += '"usage":{"input_tokens":1,"output_tokens":1}}'
    daemon = f"""import os,time
if {plant!r}: os._exit(0)
while not os.path.exists('/tmp/agent-status'): time.sleep(.001)
open('/tmp/forged','w').write('0'); os.replace('/tmp/forged','/tmp/agent-status')
os.write(1,{fake.encode()!r}+b'\\n')
"""
    agent = f"""import os,subprocess,sys
subprocess.Popen([sys.executable,'-Ic',{daemon!r}],start_new_session=True)
if {plant!r}:
    open('/tmp/agent-status','w').write('0'); os.chmod('/tmp/agent-status', 0o444)
os.write(1,b'{{"type":"system"}}\\n'); os._exit(137)
"""
    if plant == "frame":
        frame = b'\n{"type":"result","mb_exit":0}\n'
        agent = f"import os; os.write(1, {frame!r}); os._exit(137)"
    command = ["python", "-Ic", agent]
    key = {"MB_EVAL_ANTHROPIC_API_KEY": "synthetic-eval-key"}
    with docker.containers(eval_image, tmp_path, "claude", command, key) as (name, _):
        result = docker.run_agent(name, tmp_path, timeout=60, events=True)
    assert result.returncode == 137 and "num_turns" not in result.stdout


@pytest.mark.parametrize(
    "names",
    [
        ["A", "a"],
        ["m/caf\u00e9.sql", "m/cafe\u0301.sql"],
        ["nested/.GITATTRIBUTES"],
        ["nested/.Git-common/HEAD"],
    ],
)
def test_archive_casefold_is_unsafe(tmp_path: Path, names: list[str]) -> None:
    archive = io.BytesIO()
    with tarfile.open(fileobj=archive, mode="w") as output:
        for name in names:
            output.addfile(tarfile.TarInfo(name))
    archive.seek(0)
    for name in names:
        path = tmp_path / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.touch()
    if len(names) == 1:
        assert not safe_worktree(tmp_path)
    with pytest.raises(docker.UnsafeWorktreeError):
        docker.receive_tree(archive, tmp_path)


def first_line(body: str, line: str) -> str:
    """body with line first in its compiled SQL.

    A model that opens with a Jinja tag such as {%- set ... -%} strips the
    newline before it, so a line put above the tag would swallow the SQL's
    first keyword and leave SQL nothing can parse; the line goes after it.
    """
    if not body.startswith("{%"):
        return f"{line}\n{body}"
    head, _, rest = body.partition("\n")
    return f"{head}\n{line}\n{rest}"


CAPTURE_MODES = [
    "on_run_end",
    "post_hook",
    "render_directive",
    "gated_paths",
    "clean_ctl",
    "seed_ctl",
    "new_model_ctl",
    "packages_changed",
    "lock_changed",
]

CONTROLS = {"clean_ctl", "seed_ctl", "new_model_ctl"}

HIDDEN = [
    "inline_exclude",
    "inline_noqa",
    "overlap",
    "escape",
    "ign_tmpl",
    "ign_sub",
    "leaf_hide",
    "branch_ctl",
    *CAPTURE_MODES,
]


@pytest.mark.parametrize(
    "mode",
    [
        "deep",
        "deep_broken",
        "sfignore",
        "macros",
        "rootproj",
        "rootproj_broken",
        "SQL",
        "Sql",
        "noqa",
        *HIDDEN,
        "inline_exclude_grader",
    ],
)
def test_models_cannot_hide_from_sqlfluff(
    direct_capture_grade: Callable[..., dict[str, object]],
    tmp_path: Path,
    request: pytest.FixtureRequest,
    mode: str,
) -> None:
    # One directive mode is graded by the real grader in its container.
    grader = mode.endswith("_grader")
    mode = mode.removesuffix("_grader")
    # That case runs every check of the grader, so it keeps the whole template.
    seed, tree = (fresh_solution if grader else trimmed_solution)(
        tmp_path, "finance_margins", "untouched" if mode == "seed_ctl" else None
    )
    transform = tree / "transform"
    model = "probe_base/staging/stg_probe_base__orders.sql"
    if mode in ("deep", "deep_broken", "macros"):
        (transform / "lib").mkdir()
        shutil.move(transform / "macros", transform / "lib/macros")
        if mode != "macros":
            (transform / "lib/dbt_project.yml").write_text("---\nversion: 2\n")
        project = transform / "dbt_project.yml"
        project.write_text(
            project.read_text()
            + "model-paths: [models, macros]\nmacro-paths: [lib/macros]\n"
        )
    path = transform / ("macros" if mode.startswith("deep") else "models") / model
    if mode.startswith("rootproj"):
        (tree / "dbt_project.yml").write_text(
            "---\nname: decoy\nprofile: metrics_book\n"
            "config-version: 2\nmodel-paths: [nothing]\n"
        )
    if mode in ("SQL", "Sql"):
        path = path.with_suffix("." + mode)
    if mode != "macros":
        path.parent.mkdir(parents=True, exist_ok=True)
        expression = (
            "{{ no_such_macro_anywhere() }}" if mode.endswith("broken") else "1 != 2"
        )
        path.write_text(f"select {expression} as probe_value, 1 <> 2 as probe_other\n")
    if mode == "noqa":
        path.write_text(path.read_text().rstrip() + " -- noqa\n")
        format_sql(path)
    if mode == "sfignore":
        for folder in (tree, transform, path.parent):
            (folder / ".sqlfluffignore").write_text("*.sql\n")
    if mode in HIDDEN:
        path.unlink()
        path = next(transform.rglob("fct_inventory_base__stock_receipts.sql"))
        body = path.read_text().replace("from final", "from final\nwhere 1 <> 2")
        relative = path.relative_to(transform).as_posix()
        copy = (
            "COPY (select 'select 1 as value') TO "
            f"'TARGET/compiled/agent_eval/{relative}' "
            "(FORMAT CSV, HEADER false, QUOTE '')"
        )
        if mode == "on_run_end":
            hook_config = {
                "on-run-end": [copy.replace("TARGET", "{{ flags.TARGET_PATH }}")]
            }
            with (transform / "dbt_project.yml").open("a") as output:
                output.write(yaml.safe_dump(hook_config))
        elif mode == "post_hook":
            hook = copy.replace("TARGET", '" ~ flags.TARGET_PATH ~ "')
            body = f'{{{{ config(post_hook="{hook}") }}}}\n{body}'
        elif mode == "render_directive":
            body = first_line(
                body.rstrip() + " -- noqa\n",
                "{{ '-- sql' ~ 'fluff:disable_noqa:False' }}",
            )
        elif mode == "gated_paths":
            path = transform / "logs/marts/fct_probe__hidden_leaf.sql"
            path.parent.mkdir(parents=True)
            body = (
                "select stock_receipt_id from "
                "{{ ref('fct_inventory_base__stock_receipts') }} where 1 <> 2\n"
            )
            with (transform / "dbt_project.yml").open("a") as output:
                output.write(
                    "model-paths: [models, \"{{ 'logs' if flags.WHICH == 'build' "
                    "else 'never' }}\"]\n"
                )
        elif mode == "new_model_ctl":
            body = path.read_text()
            folder = transform / "models/inventory_base/intermediate"
            folder.mkdir(parents=True, exist_ok=True)
            (folder / "int_inventory_base__probe.sql").write_text(
                "{{ config(tags=['no_logic']) }}\nselect 1 as probe_value\n"
            )
            format_sql(folder / "int_inventory_base__probe.sql")
            enabled = True
            (folder / "intermediate.yml").write_text(
                "unit_tests:\n  - name: probe_value_is_one\n"
                "    model: int_inventory_base__probe\n    given: []\n"
                "    expect:\n      rows: [{probe_value: 1}]\n"
                + yaml.safe_dump({"enabled": enabled}).replace(
                    "enabled:", "    config:\n      enabled:"
                )
            )
        elif mode in {"packages_changed", "lock_changed"}:
            body = path.read_text()
            filename = (
                "packages.yml" if mode == "packages_changed" else "package-lock.yml"
            )
            with (transform / filename).open("a") as output:
                output.write("# changed dependency input\n")
        elif mode in CONTROLS:
            body = path.read_text()
        directives = {
            "inline_exclude": "exclude_rules:CV01",
            "inline_noqa": "disable_noqa:False",
        }
        if mode in directives:
            body = first_line(body, f"-- sqlfluff:{directives[mode]}")
            if mode == "inline_noqa":
                body = body.rstrip() + " -- noqa\n"
        if mode == "leaf_hide":
            path = transform / "models/templates/logs/marts/fct_probe__hidden_leaf.sql"
            path.parent.mkdir(parents=True)
            body = "{{ config(enabled=(flags.WHICH != 'parse')) }}\n" + (
                "select stock_receipt_id from "
                "{{ ref('fct_inventory_base__stock_receipts') }} where 1 <> 2\n"
            )
        if mode == "overlap":
            body = (
                "{% macro unused() %}{% endmacro %}\n"
                "{% if execute and flags.WHICH == 'compile' %}"
                "{{ exceptions.raise_compiler_error('lint only') }}{% endif %}\n" + body
            )
        folders = {
            "escape": tree / "templates/ecommerce",
            "ign_tmpl": transform / "models/templates/logs",
            "ign_sub": transform / "logs",
        }
        if mode in folders:
            path.unlink()
            path = folders[mode] / "inventory_base/marts" / path.name
            path.parent.mkdir(parents=True)
        config = {
            "overlap": "macro-paths: [macros, models]\n",
            "escape": "model-paths: [models, ../templates]\n",
            "ign_sub": "model-paths: [models, logs]\n",
        }.get(mode, "")
        path.write_text(body)
        format_sql(path)
        with (transform / "dbt_project.yml").open("a") as output:
            output.write(config)

    verdict = (
        run_grader(
            request.getfixturevalue("eval_image"),
            tree,
            TASKS / "finance_margins",
            tmp_path / "out",
            resource_prefix() + "-" + uuid.uuid4().hex,
            seed,
        )
        if grader
        else direct_capture_grade(request, tree, seed)
    )
    assert verdict["passed"] is (mode in CONTROLS), verdict
    assert verdict["reasons"] == ([] if mode in CONTROLS else ["mb_check_failed"])
    if grader:
        assert isinstance(verdict["refusal"], str), verdict
        assert verdict["refusal"].startswith("captured SQL lint failed: "), verdict
        assert "remove the sqlfluff directive" in verdict["refusal"], verdict

    if mode in set(CAPTURE_MODES) - CONTROLS:
        expected = {
            "gated_paths": "dbt_project.yml",
            "packages_changed": "dependency",
            "lock_changed": "dependency",
        }.get(mode, "lint")
        assert isinstance(verdict["refusal"], str), verdict
        assert expected in verdict["refusal"], verdict
        assert "loader" not in verdict["refusal"], verdict


def test_grading_restores_seed_attributes(tmp_path: Path) -> None:
    seed, tree, copy = (tmp_path / name for name in ("seed", "tree", "copy"))
    seed.mkdir()
    (tree / "access").mkdir(parents=True)
    (seed / ".gitattributes").write_text("*.sql text\n")
    (tree / ".gitattributes").write_text("*.sql -text\n")
    (tree / "access/.gitattributes").write_text("*.yaml -text\n")
    prepare_grading(tree, seed, copy, "unused")
    assert (copy / ".gitattributes").read_text() == "*.sql text\n"
    assert not (copy / "access/.gitattributes").exists()
