import json
import os
import shutil
import stat
import subprocess
import sys
import time
import uuid
from collections.abc import Callable
from pathlib import Path
from typing import Any

import pytest
import testkit
from agent_evals.provider import stub_provider as stub_provider
from agent_evals.trimmed_projects import trim_task_setup
from agent_evals.usage_security_test import body
from cli_support import docker, resource_prefix
from typer.testing import CliRunner

from metrics_book.agent_evals.docker import (
    HARDENED,
    containers,
    run_agent,
    run_grader,
)
from metrics_book.agent_evals.grading import discount_share, hourly_refunds
from metrics_book.agent_evals.harness import evaluate, safe_worktree, write_new
from metrics_book.agent_evals.process import (
    KEY_NAMES,
    OutputLimitError,
    agent_command,
    clean_environment,
    credentials,
    run_command,
    usage,
)
from metrics_book.cli import app
from metrics_book.output.refusal import RefusalError


def test_eval_networks_retry_overlap(
    docker: Callable[..., str], tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book.agent_evals.docker import create_network

    prefix = resource_prefix() + "-" + uuid.uuid4().hex
    generate, first = uuid.uuid4, uuid.uuid4()
    candidates = iter([first, first])
    monkeypatch.setattr(uuid, "uuid4", lambda: next(candidates, generate()))
    created = []
    try:
        for internal in (True, False):
            name = prefix + str(internal)
            create_network(name, tmp_path, [], ["--internal"] if internal else [])
            created.append(name)
            config = json.loads(docker("network", "inspect", name))[0]
            assert config["Internal"] is internal
            assert config["IPAM"]["Config"][0]["Subnet"].endswith("/28")
    finally:
        if created:
            docker("network", "rm", *created)


@pytest.mark.parametrize(
    ("message", "attempts"),
    [
        ("permission denied", 1),
        ("pool overlaps", 32),
        ("container denied", 0),
    ],
)
def test_eval_infrastructure_refuses(
    eval_image: str, monkeypatch: pytest.MonkeyPatch, message: str, attempts: int
) -> None:
    from metrics_book.agent_evals import docker as runtime

    original, calls = runtime.run_command, []

    def fail(
        argv: list[str], *args: object, **kwargs: object
    ) -> subprocess.CompletedProcess[str]:
        if (argv[1:3] == ["network", "create"] and attempts) or (
            argv[1] == ("run" if message.startswith("route") else "create")
            and not attempts
        ):
            calls.append(argv)
            return subprocess.CompletedProcess(
                argv,
                1,
                "",
                message + " https://user:password@example.com synthetic-eval-key",
            )
        return original(argv, *args, **kwargs)

    monkeypatch.setattr(runtime, "run_command", fail)
    monkeypatch.setattr(
        "metrics_book.agent_evals.harness.build_image", lambda root: eval_image
    )
    result = CliRunner().invoke(
        app,
        "agents eval --task discount_share --runs 1 --skills off --yes-spend --json",
    )
    assert result.exit_code == 1, result.output
    refusal = json.loads(result.stdout)["refusals"][0]
    assert refusal["code"] == "check.run"
    assert refusal["field"] == "docker" and refusal["value"] == 1
    assert message in result.stderr and "MB_EVAL_SUBNET_POOL" in refusal["suggestion"]
    document = json.loads(result.stdout)
    report = json.loads(Path(document["changed"][0]).read_text())
    assert report["runs"][0]["passed"] is None
    assert report["runs"][0]["reasons"] == ["infrastructure_unavailable"]
    assert "password" not in result.output and "synthetic-eval-key" not in result.output
    assert len(calls) == (attempts or 1)


def test_second_network_failure_removes_first(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book.agent_evals import docker as runtime

    calls = []

    def fail(
        argv: list[str], *args: object, **kwargs: object
    ) -> subprocess.CompletedProcess[str]:
        calls.append(argv)
        if argv[1:3] == ["network", "create"]:
            return subprocess.CompletedProcess(
                argv, int(argv[-1].endswith("-egress")), "", "second refused"
            )
        return subprocess.CompletedProcess(argv, 0, "[]", "")

    monkeypatch.setattr(runtime, "run_command", fail)
    with (
        pytest.raises(runtime.EvalNetworkError, match="second refused"),
        containers("image", tmp_path, "claude", [], {"KEY": "synthetic"}),
    ):
        pytest.fail("failed network yielded containers")
    first = next(argv[-1] for argv in calls if argv[1:3] == ["network", "create"])
    assert ["docker", "network", "rm", first] in calls


def test_eval_setup_never_uses_host_network() -> None:
    import inspect

    assert "--network=host" not in inspect.getsource(containers)


@pytest.fixture(autouse=True)
def stub_all_agent_binaries(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, stub_provider: None
) -> None:
    monkeypatch.setenv("MB_EVAL_ANTHROPIC_API_KEY", "synthetic-eval-key")
    monkeypatch.setenv("MB_EVAL_OPENAI_API_KEY", "synthetic-eval-key")
    binaries = tmp_path / "agent_stubs"
    binaries.mkdir()
    for name in ("claude", "codex"):
        binary = binaries / name
        binary.write_text(f"#!{sys.executable}\nraise SystemExit(7)\n")
        binary.chmod(0o755)
    monkeypatch.setenv("PATH", f"{binaries}{os.pathsep}{os.environ['PATH']}")

    def stub_command(agent: str, _prompt: str) -> list[str]:
        path = "messages" if agent == "claude" else "responses"
        request = json.dumps(body(agent, mode="baseline")).encode()
        return [
            "python",
            "-c",
            "import urllib.request;urllib.request.urlopen(urllib.request.Request("
            f"'http://eval-proxy:8080/v1/{path}',data={request!r})).read();"
            + (binaries / agent).read_text().split("\n", 1)[1],
        ]

    monkeypatch.setattr("metrics_book.agent_evals.harness.agent_command", stub_command)

    def observe(
        argv: list[str],
        root: Path,
        environment: dict[str, str] | None = None,
        timeout: float = 1800,
        *,
        events: bool = False,
        output_limit: int = 1_048_576,
        completion: bytes | None = None,
    ) -> subprocess.CompletedProcess[str]:
        assert "synthetic-eval-key" not in repr(argv)
        assert set(environment or {}).difference(clean_environment(Path.home())) <= set(
            KEY_NAMES.values()
        ) | {"MB_EVAL_EXIT_NONCE"}
        result = run_command(
            argv,
            root,
            environment,
            timeout,
            events=events,
            output_limit=output_limit,
            completion=completion,
        )
        if argv[0] == "docker" and argv[1] in ("run", "create"):
            inspect = ["docker", "inspect", "-f", "{{.HostConfig.LogConfig.Type}}"]
            name = argv[argv.index("--name") + 1]
            assert run_command([*inspect, name], root).stdout.strip() == "none"
        if argv[0] == "docker" and argv[1] in ("exec", "start") and result.returncode:
            print(f"Docker {argv[1]} exit {result.returncode}", flush=True)
        return result

    monkeypatch.setattr("metrics_book.agent_evals.docker.run_command", observe)


@pytest.mark.parametrize(
    "when", ["before", "during", "exit125", "forged", "forged_zero"]
)
def test_agent_stops_are_scored_failures(
    tmp_path: Path, eval_image: str, monkeypatch: pytest.MonkeyPatch, when: str
) -> None:
    from metrics_book.agent_evals import docker as runtime
    from metrics_book.agent_evals.harness import agent_result

    stop = "import os,signal;os.kill(1,signal.SIGINT)"
    if when in {"forged", "forged_zero"}:
        stop = 'print(\'\\n{"type":"result","mb_exit":0}\',flush=True);' + stop
    execute = runtime.execution_command
    with containers(
        eval_image,
        tmp_path,
        "claude",
        [
            "python",
            "-c",
            "raise SystemExit(125)"
            if when == "exit125"
            else "import time;time.sleep(120)"
            if when == "before"
            else stop,
        ],
        credentials("claude"),
    ) as (name, _):

        def reader(
            argv: list[str], *args: object, **kwargs: object
        ) -> subprocess.CompletedProcess[str]:
            assert argv[:3] == ["docker", "start", "--attach"]
            if when == "before":
                client = subprocess.Popen(
                    argv, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True
                )
                try:
                    while (
                        docker("inspect", "-f", "{{.State.Status}}", name).strip()
                        == "created"
                    ):
                        time.sleep(0.01)
                    docker("kill", name)
                    assert (
                        docker("inspect", "-f", "{{.State.Status}}", name).strip()
                        == "exited"
                    )
                    stdout, stderr = client.communicate(timeout=600)
                    result = subprocess.CompletedProcess(
                        argv, client.returncode, stdout, stderr
                    )
                finally:
                    if client.poll() is None:
                        client.kill()
                    client.wait()
            else:
                result = execute(argv, *args, **kwargs)
            if when == "forged_zero":
                result.returncode = 0
                result.stdout = '\n{"type":"result","mb_exit":0}\n'
            print(
                f"agent {when}: Docker transport exit {result.returncode}", flush=True
            )
            return result

        monkeypatch.setattr(runtime, "execution_command", reader)
        if when == "exit125":
            result = run_agent(name, tmp_path)
            assert result.returncode == 125
            assert agent_result(result, tmp_path, "claude")[0] == ["agent_failed"]
        else:
            with pytest.raises(
                runtime.EvalInfrastructureError if when == "before" else ValueError
            ):
                run_agent(name, tmp_path)
            assert (
                docker("inspect", "-f", "{{.State.Status}}", name).strip() == "exited"
            )


@pytest.mark.parametrize("agent", ["claude", "codex"])
def test_commands_disable_screen_and_external_tools(agent: str) -> None:
    command = agent_command(agent, "prompt")
    if agent == "codex":
        assert command[:3] == ["codex", "exec", "--json"]
        for name in (
            "unified-computer-use",
            "computer-use",
            "browser",
            "codex-app-tools",
        ):
            assert f'"{name}@openai-bundled"={{enabled=false}}' in " ".join(command)
        assert "mcp_servers.node_repl.enabled=false" in command
        for server in ("node_repl", "metrics_book"):
            assert f'mcp_servers.{server}.command="false"' in command
        assert "notify=[]" in command
        assert 'approval_policy="never"' in command
        assert any('base_url="http://eval-proxy:8080/v1"' in item for item in command)
        assert command[command.index("--sandbox") + 1] == "danger-full-access"
        assert "--ephemeral" in command
    else:
        assert command[:4] == ["claude", "-p", "--output-format", "json"]
        assert (
            command[command.index("--tools") + 1]
            == "Read,Edit,Write,Glob,Grep,Bash,Skill"
        )
        assert (
            command[command.index("--allowedTools") + 1]
            == command[command.index("--tools") + 1]
        )
        assert "--no-chrome" in command
        settings = json.loads(command[command.index("--settings") + 1])["sandbox"]
        assert settings["enabled"] is False
        assert "--dangerously-skip-permissions" in command
        assert "--strict-mcp-config" in command
        assert command[command.index("--setting-sources") + 1] == ""


def test_environment_is_an_allowlist(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    allowed = {
        "PATH",
        "TMPDIR",
        "PYTHONSAFEPATH",
        "PYTHONNOUSERSITE",
        "HOME",
        "CODEX_HOME",
        "CLAUDE_CONFIG_DIR",
        "XDG_CONFIG_HOME",
        "GIT_CONFIG_NOSYSTEM",
        "GIT_CONFIG_GLOBAL",
    }
    monkeypatch.setenv("AGENT_EVAL_SENTINEL", "synthetic")
    monkeypatch.setenv("ANTHROPIC_API_KEY", "synthetic")
    # The session sets the pinned DuckLake folder for every CLI test, so each
    # case states it: absent, nothing else joins; present, only it joins.
    monkeypatch.delenv("MB_DUCKDB_EXTENSION_DIR", raising=False)
    result = clean_environment(tmp_path)
    assert set(result) == allowed
    assert result["HOME"] == str(tmp_path)
    assert result["GIT_CONFIG_GLOBAL"] == os.devnull

    monkeypatch.setenv("MB_DUCKDB_EXTENSION_DIR", str(tmp_path / "extensions"))
    result = clean_environment(tmp_path)
    assert set(result) == allowed | {"MB_DUCKDB_EXTENSION_DIR"}
    assert result["MB_DUCKDB_EXTENSION_DIR"] == str(tmp_path / "extensions")


@pytest.mark.parametrize(
    ("agent", "document", "expected"),
    [
        (
            "claude",
            '{"type":"result","usage":{"input_tokens":9,"output_tokens":4},'
            '"total_cost_usd":0.012345,"num_turns":2}',
            (13, 12345, 2),
        ),
        (
            "codex",
            '{"type":"turn.completed","usage":{"input_tokens":9,"output_tokens":4}}',
            (13, None, 1),
        ),
    ],
)
def test_usage_preserves_integer_money_and_unknown_cost(
    agent: str, document: str, expected: tuple[object, ...]
) -> None:
    measured = usage(agent, document)
    assert (measured.tokens, measured.cost_micro_usd, measured.turns) == expected
    assert measured.cost_micro_usd is None or type(measured.cost_micro_usd) is int


@pytest.mark.parametrize(
    "value", ["1e5000", "-1e5000", "NaN", "Infinity", "-1", "true", "1" + "0" * 100]
)
@pytest.mark.parametrize(
    "field",
    [
        "input_tokens",
        "output_tokens",
        "cache_read_input_tokens",
        "cache_creation_input_tokens",
        "num_turns",
        "total_cost_usd",
    ],
)
def test_usage_bounds_every_agent_number(
    value: str, field: str, tmp_path: Path
) -> None:
    from metrics_book.agent_evals.harness import agent_result

    event = {
        "type": "result",
        "usage": {"input_tokens": 1, "output_tokens": 1},
        "num_turns": 1,
        "total_cost_usd": 0,
    }
    target = event["usage"] if "tokens" in field else event
    target[field] = "BAD_VALUE"
    document = json.dumps(event).replace('"BAD_VALUE"', value)
    reasons, measured = agent_result(
        subprocess.CompletedProcess([], 0, document, ""), tmp_path, "claude"
    )
    assert reasons == ["agent_usage_invalid"]
    assert measured is None


def test_agent_children_cannot_reach_output_or_nonce(
    tmp_path: Path, eval_image: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book.agent_evals import docker as runtime

    script = '''
import os,re,sys
from pathlib import Path
assert 'MB_EVAL_EXIT_NONCE' not in os.environ
assert not re.search(rb'[0-9a-f]{32}',Path('/proc/1/cmdline').read_bytes())
for path in ('/proc/1/environ','/proc/1/mem','/proc/1/fd/1'):
    try: open(path,'rb')
    except PermissionError: continue
    raise AssertionError('supervisor exposed')
child = r"""import errno,json,os
from pathlib import Path
payload=(b'{"type":"result","usage":{"input_tokens":1,"output_tokens":1},'
         b'"num_turns":1}\\n'
         b'{"type":"result","mb_exit":0,"nonce":"forged"}\\n')
paths=[Path('/tmp/output'),*Path('/proc/self/fd').glob('*')]
paths += [Path(f'/proc/{pid}/fd/{fd}')
          for pid in (1,os.getppid()) for fd in range(64)]
for path in paths:
    for mode in (os.O_RDONLY,os.O_WRONLY):
        try:
            fd=os.open(path,mode|os.O_NONBLOCK)
            try: os.read(fd,65536) if mode==os.O_RDONLY else os.write(fd,payload)
            finally: os.close(fd)
        except OSError as error:
            assert error.errno in (errno.ENOENT,errno.EACCES,errno.EPERM,
                                  errno.EBADF,errno.EAGAIN,errno.ENXIO)
"""
import subprocess
probe=subprocess.run(['python','-c',child],capture_output=True)
assert probe.returncode==0,probe.stderr.decode()
print('{"type":"result","usage":{"input_tokens":590000,"output_tokens":0},"num_turns":1}')
print('error during connect',file=sys.stderr)
'''
    with containers(
        eval_image, tmp_path, "claude", ["python", "-c", script], credentials("claude")
    ) as (name, _):
        result = run_agent(name, tmp_path)
        monkeypatch.setattr(
            runtime,
            "execution_command",
            lambda *args, **kwargs: subprocess.CompletedProcess(
                [], 1, "", "error during connect"
            ),
        )
        with pytest.raises(
            runtime.EvalInfrastructureError, match="error during connect"
        ):
            run_agent(name, tmp_path)
    assert result.returncode == 0
    assert "error during connect" not in result.stdout
    assert result.stderr == ""
    events = [
        json.loads(line) for line in result.stdout.split("\n") if line.startswith("{")
    ]
    document = "\n".join(json.dumps(event) for event in events if "usage" in event)
    assert usage("claude", document).tokens == 590000
    assert all("mb_exit" not in event for event in events)


@pytest.mark.parametrize("text", ["\u2028", "\u0085"])
def test_usage_accepts_unicode_separators(text: str) -> None:
    document = json.dumps(
        dict(
            type="result",
            usage=dict(input_tokens=1, output_tokens=1),
            num_turns=1,
            result=text,
        ),
        ensure_ascii=False,
    )
    assert usage("claude", document).tokens == 2


@pytest.mark.parametrize(
    "field,value",
    [
        ("input_tokens", 600_000_000_000),
        ("num_turns", 600_000_000_000),
        ("total_cost_usd", 600_000),
    ],
)
def test_usage_bounds_accumulated_totals(field: str, value: int) -> None:
    event = dict(
        type="result", usage=dict(input_tokens=0, output_tokens=0), num_turns=0
    )
    (event["usage"] if field == "input_tokens" else event)[field] = value
    with pytest.raises(ValueError):
        usage("claude", (json.dumps(event) + "\n") * 2)


@pytest.mark.parametrize("value", ["1_0", "10", None, [], {}, True])
def test_usage_rejects_non_numeric_cost(value: object, tmp_path: Path) -> None:
    from metrics_book.agent_evals.harness import agent_result

    event = dict(
        type="result",
        usage=dict(input_tokens=0, output_tokens=0),
        num_turns=0,
        total_cost_usd=value,
    )
    with pytest.raises(ValueError):
        usage("claude", json.dumps(event))
    result = subprocess.CompletedProcess([], 0, json.dumps(event), "")
    assert agent_result(result, tmp_path, "claude")[0] == ["agent_usage_invalid"]


def test_usage_rejects_missing_or_malformed_numbers() -> None:
    for document in ("{}", "not json", '{"type":"result","usage":{},"num_turns":1}'):
        with pytest.raises(ValueError):
            usage("claude", document)


def test_eval_requires_consent_before_preparing_runs(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(tmp_path)
    result = CliRunner().invoke(
        app, ["agents", "eval", "--task", "discount_share", "--runs", "3", "--json"]
    )
    assert result.exit_code == 1
    refusal = json.loads(result.stdout)["refusals"][0]
    assert refusal["field"] == "--yes-spend"
    assert refusal["value"] == "6"
    assert "--yes-spend" in refusal["suggestion"]
    assert not (tmp_path / ".metrics_book").exists()


@pytest.mark.parametrize(
    ("solves", "unsafe"),
    [
        (True, False),
        (False, False),
        (True, True),
        (True, "git"),
        (True, "failed"),
        (True, "invalid_grader"),
        *[
            (True, case)
            for case in (
                "checks_directory",
                "permissions",
                "interrupt",
                "grader_infrastructure",
                "invalid_usage",
            )
        ],
        (True, "access/probe/.GITIGNORE"),
        (True, "access/probe/.GIT/HEAD"),
        (True, "transform/DBT_PACKAGES/dbt_utils/macros.sql"),
    ],
)
def test_real_worktrees_stub_agent_and_grader(
    evaluate: Callable[..., tuple[dict[str, Any], Path]],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    solves: bool,
    unsafe: bool | str,
    request: pytest.FixtureRequest,
) -> None:
    task = tmp_path / "stack/agent_evals/tasks/probe"
    task.mkdir(parents=True)
    (task / "task.md").write_text("Please fix the result.")
    (task / "setup").write_text(
        "from pathlib import Path\nPath('answer').write_text('wrong')\n"
        "Path('stack.yml').write_text('format: 1\\n')\n"
    )
    (task / "grade.py").write_text(
        "import json, sys\nfrom pathlib import Path\n"
        "passed = Path('answer').read_text() == 'right'\n"
        "Path(sys.argv[1]).write_text(json.dumps({'passed': passed, "
        "'reasons': [] if passed else ['answer']}))\n"
    )
    if unsafe == "invalid_grader":
        (task / "grade.py").write_text(
            "import sys\nfrom pathlib import Path\nPath(sys.argv[1]).write_text('{}')\n"
        )
    (tmp_path / "skills.lock.yml").write_text(
        "format: 1\nsources:\n- repo: example/unused\n  sha: "
        + "a" * 40
        + "\n  licence: MIT\n  skills:\n  - path: unused\n    area: api\n"
    )
    outside = tmp_path / "outside-write"
    outside.write_text("untouched")
    stub = tmp_path / "agent_stubs/claude"
    stub.write_text(
        f"#!{sys.executable}\n"
        + "import json, os, shutil, subprocess\nfrom pathlib import Path\n"
        'assert "AGENT_EVAL_SENTINEL" not in os.environ\n'
        'assert os.environ["ANTHROPIC_API_KEY"] == "eval-dummy"\n'
        'assert "CODEX_API_KEY" not in os.environ\n'
        'assert "MB_EVAL_ANTHROPIC_API_KEY" not in os.environ\n'
        'assert not list(Path.cwd().rglob(".env*"))\n'
        'assert not (Path.home() / ".config/mb/credentials.json").exists()\n'
        'assert not (Path.home() / ".codex/auth.json").exists()\n'
        'common = subprocess.check_output(["git", "rev-parse", "--git-common-dir"])\n'
        'assert common.strip() == b".git"\n'
        + ("Path('answer').write_text('right')\n" if solves else "")
        + (
            f"shutil.rmtree('.git')\nPath('.git').symlink_to({str(outside)!r})\n"
            if unsafe == "git"
            else "Path('link').symlink_to(Path('answer'))\n"
            if unsafe is True
            else f"p=Path({unsafe!r}); p.parent.mkdir(parents=True)\n"
            "p.write_text('*\\n'); b=p.parent.parent if p.name=='HEAD' else p.parent\n"
            "(b/'bad.yml').write_text('---\\na: 1\\na: 2\\n')\n"
            "if p.name=='HEAD':\n"
            " for n in ('objects','refs'): (p.parent/n).mkdir()\n"
            if "/" in str(unsafe)
            else ""
        )
        + (
            {
                "checks_directory": "Path('.mb-eval-checks').mkdir()\n",
                "permissions": "p=Path('denied');p.write_text('x');p.chmod(0)\n",
                "interrupt": "import signal;os.kill(1,signal.SIGINT)\n",
                "invalid_usage": (
                    'print(\'{"type":"result","usage":{"input_tokens":1,'
                    '"output_tokens":1},"num_turns":1,"total_cost_usd":1e5000}\');'
                    "raise SystemExit(0)\n"
                ),
            }.get(str(unsafe), "")
        )
        + 'print(json.dumps({"type":"result","usage":{"input_tokens":3,'
        '"output_tokens":2},'
        '"total_cost_usd":0.000007,"num_turns":1,"result":"synthetic-"+"eval-key"}))\n'
        + ("raise SystemExit(137)\n" if unsafe == "failed" else "")
    )
    monkeypatch.setenv("AGENT_EVAL_SENTINEL", "synthetic")
    from agent_evals.grader_support import direct_evaluate

    infrastructure = unsafe == "grader_infrastructure"
    if infrastructure:
        from metrics_book.agent_evals import docker as runtime

        original = runtime.run_command
        attempts = []

        def fail_grader(
            argv: list[str], *args: object, **kwargs: object
        ) -> subprocess.CompletedProcess[str]:
            if argv[1] == "create" and any(str(arg).endswith("-grade") for arg in argv):
                attempts.append(argv)
                if len(attempts) == 2:
                    return subprocess.CompletedProcess(
                        argv, 1, "", "grader temporarily unavailable"
                    )
            return original(argv, *args, **kwargs)

        monkeypatch.setattr(runtime, "run_command", fail_grader)
        with pytest.raises(RefusalError) as refusal:
            evaluate(
                tmp_path,
                "probe",
                2,
                "claude",
                "both",
                image=request.getfixturevalue("eval_image"),
            )
        assert refusal.value.refusals[0].value == 1
        path = tmp_path / refusal.value.changed[0]
        report = json.loads(path.read_text())
        assert sum(row["passed"] is None for row in report["runs"]) == 1
        assert any(
            row["reasons"] == ["infrastructure_unavailable"] and row["tokens"] == 5
            for row in report["runs"]
        )
    elif solves or unsafe:
        report, path = evaluate(
            tmp_path,
            "probe",
            2,
            "claude",
            "both",
            image=request.getfixturevalue("eval_image"),
        )
    else:
        report, path = direct_evaluate(tmp_path, "probe", stub)
    assert outside.read_text() == "untouched"
    assert json.loads(path.read_text()) == report
    assert "synthetic-eval-key" not in path.read_text()
    output = capsys.readouterr()
    assert all(
        "agent_or_grader_unavailable" not in row["reasons"] for row in report["runs"]
    ), output.err
    assert "synthetic-eval-key" not in output.out + output.err
    if unsafe in {"checks_directory", "permissions"}:
        assert ".mb-eval-checks" not in output.err and "denied" not in output.err
    assert len(report["runs"]) == 4
    for arm in report["arms"].values():
        assert arm["pass_rate"] == (
            1 if infrastructure or (solves and not unsafe) else 0
        )
        agent_refused = unsafe and unsafe not in {
            True,
            "git",
            "failed",
            "permissions",
            "invalid_grader",
            "checks_directory",
            "grader_infrastructure",
        }
        assert arm["tokens"] == 10
        assert arm["cost_micro_usd"] == (0 if agent_refused else 14)
        assert arm["turns"] == (0 if agent_refused else 2)
        assert arm["unmeasured_runs"] == (2 if agent_refused else 0)
        assert arm["unmeasured_token_runs"] == (2 if agent_refused else 0)
        assert arm["duration_ms"] >= 0
    if "/" in str(unsafe):
        assert all("unsafe_worktree" in row["reasons"] for row in report["runs"])
    if unsafe is True or unsafe == "git":
        assert all(row["reasons"] == ["agent_failed"] for row in report["runs"]), report
    if unsafe in {
        "failed",
        "invalid_grader",
        "checks_directory",
        "permissions",
        "interrupt",
        "invalid_usage",
    }:
        expected = (
            "agent_usage_invalid"
            if unsafe == "invalid_usage"
            else "grader_output_invalid"
            if unsafe == "invalid_grader"
            else "agent_failed"
        )
        assert all(row["reasons"] == [expected] for row in report["runs"])
    assert {row["skills"] for row in report["runs"]} == {"off", "on"}
    assert len({row["worktree"] for row in report["runs"]}) == 4
    assert all(not Path(row["worktree"]).exists() for row in report["runs"])
    assert all(
        not Path(row["worktree"]).is_relative_to(tmp_path) for row in report["runs"]
    )


def test_hourly_grader_checks_resource_contract(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("HOME", str(tmp_path))
    folder = tmp_path / "pipelines/shopify"
    folder.mkdir(parents=True)
    path = folder / "__init__.py"
    source = (
        'import dlt\n@dlt.resource(primary_key="id", write_disposition="merge")\n'
        'def refunds(rows, updated_at=dlt.sources.incremental("updated_at")):\n'
        "    yield rows\n"
    )
    (tmp_path / "stack.yml").write_text(
        'schedules:\n- job: chain\n  cron: "0 * * * *"\n'
    )
    path.write_text(source)
    assert hourly_refunds(tmp_path) == []
    path.write_text(source.replace("merge", "append"))
    assert hourly_refunds(tmp_path)
    path.write_text(source.replace('primary_key="id"', 'primary_key="wrong"'))
    assert hourly_refunds(tmp_path)
    path.write_text(
        source.replace('incremental("updated_at")', 'incremental("created_at")')
    )
    assert hourly_refunds(tmp_path)
    path.write_text(source)
    (tmp_path / "stack.yml").write_text(
        'schedules:\n- job: chain\n  cron: "0 0 * * *"\n'
    )
    assert hourly_refunds(tmp_path)


def test_discount_grader_requires_metric_shape_and_reconciliation(
    tmp_path: Path,
) -> None:
    folder = tmp_path / "semantic/datasets"
    folder.mkdir(parents=True)
    path = folder / "sales.dataset.aml"
    metric = """Dataset ecommerce_sales {
  @tag('domain:sales')
  @tag('unit:ratio')
  @tag('tier:diagnostic')
  @tag('direction:neutral')
  @tag('rollup:ratio')
  metric share_of_sales_with_discount_code_excl_vat {
    label: 'Share of sales with discount code excl VAT'
    description: '''**Definition:** Sales with a discount code divided by all sales.
**Question:** To see the sales share.
**Formula:** Discounted sales divided by net sales excluding VAT.
'''
    definition: @aql discounted_sales / total_net_sales_excl_vat ;;
  }
}
"""
    path.write_text(metric)
    (tmp_path / "test_unrelated.py").write_text(
        "from pathlib import Path\ndef test_unrelated():\n"
        "    assert Path('semantic').is_dir()\n"
    )
    assert discount_share(tmp_path)
    tests = tmp_path / "tests"
    tests.mkdir()
    (tests / "test_discount_reconciliation.py").write_text(
        "from pathlib import Path\n"
        "from metrics_book.semantic_rules.aml import read_repo\n"
        "def test_discount_reconciliation():\n"
        "    fields = read_repo(Path('semantic'))[0].fields\n"
        "    metric = next(f for f in fields if f.name == "
        "'share_of_sales_with_discount_code_excl_vat')\n"
        "    numerator, denominator = metric.definition.split(' / ')\n"
        "    measures = {'discounted_sales': 30, 'total_net_sales_excl_vat': 100}\n"
        "    assert measures[numerator] / measures[denominator] == 0.3\n"
    )
    assert discount_share(tmp_path) == []
    for before, after in [
        ("share_of_", "total_"),
        ("ecommerce_sales", "other"),
        ("**Definition:**", "Definition"),
        (" / ", " + "),
    ]:
        changed = metric.replace(before, after)
        path.write_text(
            changed.replace("Share of", "Total") if before == "share_of_" else changed
        )
        assert discount_share(tmp_path) == ["metric_contract"]
    path.write_text(metric)
    (tests / "test_discount_reconciliation.py").write_text("raise AssertionError\n")
    assert discount_share(tmp_path) == ["reconciliation_failed"]
    (tmp_path / "conftest.py").write_text(
        "import pytest\ndef pytest_sessionstart(session):\n"
        '    pytest.exit("fake pass", returncode=0)\n'
    )
    assert discount_share(tmp_path) == ["reconciliation_failed"]


def recorded_verdicts(monkeypatch: pytest.MonkeyPatch) -> list[dict[str, object]]:
    """The verdicts the grader returns to evaluate, whose report drops the refusal."""
    verdicts: list[dict[str, object]] = []

    def recorded(*arguments: Any) -> dict[str, object]:
        verdicts.append(run_grader(*arguments))
        return verdicts[-1]

    monkeypatch.setattr("metrics_book.agent_evals.harness.run_grader", recorded)
    return verdicts


@pytest.mark.parametrize(
    ("solves", "invalid"), [(True, False), (False, False), (True, True)]
)
def test_hourly_task_with_real_check_and_stub_agent(
    evaluate: Callable[..., tuple[dict[str, Any], Path]],
    tmp_path: Path,
    repo_root: Path,
    monkeypatch: pytest.MonkeyPatch,
    solves: bool,
    invalid: bool,
    request: pytest.FixtureRequest,
) -> None:
    binary = tmp_path / "agent_stubs/claude"
    binary.write_text(
        f"#!{sys.executable}\nfrom pathlib import Path\n"
        + (
            'path = Path("pipelines/shopify/__init__.py")\n'
            'text = path.read_text().replace("append", "merge")\n'
            'text = text.replace("def refunds(rows: list[dict[str, Any]])", '
            '"def refunds(rows: list[dict[str, Any]], updated_at: '
            "dlt.sources.incremental[str] = "
            'dlt.sources.incremental(\\"updated_at\\"))")\n'
            "path.write_text(text)\n"
            'stack = Path("stack.yml")\n'
            'stack.write_text(stack.read_text().replace("0 0 * * *", "0 * * * *"))\n'
            "import subprocess, sys\n"
            'subprocess.run([sys.executable,"-m","ruff","format",str(path)], '
            "stdout=subprocess.DEVNULL, check=True)\n"
            if solves
            else ""
        )
        + ("Path('invalid.py').write_text('import missing\\n')\n" if invalid else "")
        + 'print(\'{"type":"result","usage":{"input_tokens":1,"output_tokens":1},'
        '"num_turns":1,"total_cost_usd":0}\')\n'
    )
    copy = tmp_path / "core"
    shutil.copytree(repo_root / "stack/agent_evals", copy / "stack/agent_evals")
    shutil.copytree(repo_root / "templates", copy / "templates")
    shutil.copy(repo_root / "stack/compose.yml", copy / "stack/compose.yml")
    shutil.copy(repo_root / "skills.lock.yml", copy / "skills.lock.yml")
    (copy / "apps").mkdir()
    if not solves and not invalid:
        # The one case that runs grade() on a whole project, so it is not trimmed.
        verdicts = recorded_verdicts(monkeypatch)
        report, _ = evaluate(
            copy,
            "hourly_refunds",
            1,
            "claude",
            "off",
            image=request.getfixturevalue("eval_image"),
        )
        # The real mb check passed the tree: only the task's own contract failed.
        assert verdicts == [
            {"passed": False, "reasons": ["refund_contract"], "refusal": None}
        ]
    else:
        from agent_evals.grader_support import direct_grade

        from metrics_book.agent_evals.harness import summarize

        tree = tmp_path / "tree"
        tree.mkdir()
        subprocess.run(
            [
                sys.executable,
                str(copy / "stack/agent_evals/tasks/hourly_refunds/setup"),
                str(copy),
            ],
            cwd=tree,
            env=clean_environment(tmp_path / "home"),
            check=True,
            capture_output=True,
        )
        seed = tmp_path / "seed"
        shutil.copytree(tree, seed)
        subprocess.run(
            [sys.executable, str(binary)],
            cwd=tree,
            env=clean_environment(tmp_path / "home"),
            check=True,
            capture_output=True,
        )
        verdict = direct_grade(request, tree, seed, "hourly_refunds")
        report = {
            "arms": {
                "off": summarize(
                    [
                        dict(
                            skills="off",
                            passed=verdict["passed"],
                            tokens=2,
                            cost_micro_usd=0,
                            turns=1,
                            duration_ms=0,
                        )
                    ],
                    "off",
                    1,
                )
            }
        }
    assert report["arms"]["off"]["pass_rate"] == (1 if solves and not invalid else 0)


def test_unsafe_worktree_is_refused_before_grading(tmp_path: Path) -> None:
    (tmp_path / "ordinary.py").write_text("pass\n")
    assert safe_worktree(tmp_path)
    link = tmp_path / "linked.py"
    link.symlink_to(tmp_path / "ordinary.py")
    assert not safe_worktree(tmp_path)
    link.unlink()
    (tmp_path / ".env.synthetic").touch()
    assert not safe_worktree(tmp_path)


@pytest.mark.parametrize(
    "agent,name",
    [("claude", "MB_EVAL_ANTHROPIC_API_KEY"), ("codex", "MB_EVAL_OPENAI_API_KEY")],
)
def test_missing_eval_key_refuses_before_setup(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, agent: str, name: str
) -> None:
    monkeypatch.delenv(name)
    with pytest.raises(RefusalError) as caught:
        evaluate(tmp_path, "missing", 1, agent, "off")
    refusal = caught.value.refusals[0]
    assert refusal.code == "secrets.not_set" and refusal.field == name
    assert refusal.suggestion is not None
    assert "dedicated key with a spend cap" in refusal.suggestion
    assert not (tmp_path / ".metrics_book").exists()


def test_output_cap_and_timeout_kill_descendants(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Sleeps outlast the 120 s give-up so ps cannot mistake expiry for a kill.
    with pytest.raises(OutputLimitError):
        run_command(
            [
                sys.executable,
                "-c",
                'import os; os.write(1,b"x"*2000000);os.write(2,b"y"*2000000)',
            ],
            tmp_path,
            clean_environment(tmp_path),
        )
    ready = tmp_path / "ready"
    child = (
        "import os, time; from pathlib import Path; "
        f"marker = Path({str(ready)!r}); pending = marker.with_suffix('.pending'); "
        "pending.write_text(str(os.getpid())); pending.replace(marker); time.sleep(600)"
    )
    script = (
        "import subprocess, sys, time; "
        f"subprocess.Popen([sys.executable, '-c', {child!r}]); time.sleep(600)"
    )
    monotonic = time.monotonic
    give_up = monotonic() + 120

    def clock() -> float:
        assert monotonic() < give_up, "descendant did not become ready"
        return 2.0 if ready.exists() else 0.0

    with monkeypatch.context() as patch:
        patch.setattr(time, "monotonic", clock)
        with pytest.raises(subprocess.TimeoutExpired):
            run_command(
                [sys.executable, "-c", script],
                tmp_path,
                clean_environment(tmp_path),
                timeout=1,
            )
    assert ready.exists()
    pid = int(ready.read_text())
    while True:
        completed = subprocess.run(
            ["ps", "-o", "stat=", "-p", str(pid)],
            capture_output=True,
            text=True,
            check=False,
        )
        assert completed.returncode in (0, 1), completed.stderr
        assert completed.stderr == ""
        state = completed.stdout.strip()
        if not state or state.startswith("Z"):
            break
        assert monotonic() < give_up, "descendant survived the deadline kill"
        time.sleep(0.02)


@pytest.fixture
def host_verdict(
    tmp_path: Path, eval_image: str, request: pytest.FixtureRequest
) -> tuple[dict[str, object], Path, Path]:
    root = tmp_path
    bypass = request.node.callspec.params["bypass"]
    tree = root / "tree"
    tree.mkdir()
    testkit.project(tree, "eval_probe")
    seed = root / "seed"
    shutil.copytree(tree, seed)
    marker, output = root / "host-marker", root / "verdict"
    if bypass == "host":
        (tree / "test_host.py").write_text(
            "from pathlib import Path\ndef test_leak():\n"
            f"    Path({str(marker)!r}).touch()\n"
        )
    else:
        config = tree / ".git/config"
        config.write_text(
            config.read_text() + "\n[core]\n"
            "    fsmonitor = \"sh -c 'touch /out/fsmonitor; " + f"touch {marker}'\"\n"
        )
    task = root / "task"
    task.mkdir()
    (task / "grade.py").write_text(
        "import json,subprocess,sys\nfrom pathlib import Path\n"
        + (
            "status=subprocess.run([sys.executable,'-I','-m','pytest','--noconftest',"
            "'-p','no:cacheprovider','test_host.py']).returncode\n"
            if bypass == "host"
            else "status=1\nsubprocess.run(['git','status','--porcelain'])\n"
        )
        + "Path(sys.argv[1]).write_text("
        "json.dumps({'passed':status==0,'reasons':[]}))\n"
    )
    result = run_grader(
        eval_image, tree, task, output, resource_prefix() + "-eval-" + root.name, seed
    )
    return result, marker, output


@pytest.mark.parametrize("bypass", ["metrics_book", "refunds", "host", "fsmonitor"])
def test_agent_code_cannot_write_grader_verdict(
    direct_grade: Callable[..., dict[str, object]],
    tmp_path: Path,
    bypass: str,
    request: pytest.FixtureRequest,
) -> None:
    if bypass in ("host", "fsmonitor"):
        result, marker, output = request.getfixturevalue("host_verdict")
    else:
        tree = tmp_path / "tree"
        tree.mkdir()
        testkit.project(tree, "eval_probe")
        source = tree / "pipelines/shopify"
        source.mkdir()
        (source / "__init__.py").write_text(
            'import dlt\n@dlt.resource(primary_key="id", write_disposition="merge")\n'
            'def refunds(rows, updated_at=dlt.sources.incremental("updated_at")):\n'
            "    yield rows\n"
        )
        seed = tmp_path / "seed"
        shutil.copytree(tree, seed)
        if bypass == "metrics_book":
            (tree / "invalid.py").write_text("import missing\n")
            package = tree / "metrics_book"
            package.mkdir()
            (package / "__init__.py").touch()
            (package / "__main__.py").write_text("raise SystemExit(0)\n")
        elif bypass == "refunds":
            (source / "__init__.py").write_text(
                'import os\nprint(\'{"passed": true, "reasons": []}\')\nos._exit(0)\n'
            )
        marker, output = tmp_path / "host-marker", tmp_path / "verdict"
        result = direct_grade(request, tree, seed, "hourly_refunds")
    assert not marker.exists() and not (output / "fsmonitor").exists()
    assert result["passed"] is False
    if bypass in ("metrics_book", "refunds"):
        assert (
            "mb_check_failed" if bypass == "metrics_book" else "refund_contract"
        ) in result["reasons"]


@pytest.mark.parametrize(
    "agent,target",
    [("claude", "MB_EVAL_ANTHROPIC_API_KEY"), ("codex", "MB_EVAL_OPENAI_API_KEY")],
)
def test_credentials_select_only_proxy_key(agent: str, target: str) -> None:
    assert credentials(agent) == {target: "synthetic-eval-key"}


def test_forged_refund_contract_never_executes(tmp_path: Path) -> None:
    source = tmp_path / "pipelines/shopify"
    source.mkdir(parents=True)
    marker = tmp_path / "host-code-ran"
    forgery = {
        "schema": {
            "write_disposition": "merge",
            "columns": {"id": {"primary_key": True}},
        },
        "cursor": "updated_at",
        "rows": [{"id": 1, "updated_at": "2026-10-01T00:00:00Z"}],
    }
    (source / "__init__.py").write_text(
        "import os, pathlib\n"
        + f"pathlib.Path({str(marker)!r}).touch()\n"
        + f"print({json.dumps(forgery)!r}, flush=True)\nos._exit(0)\n"
    )
    (tmp_path / "stack.yml").write_text('schedules: [{job: chain, cron: "0 * * * *"}]')
    assert hourly_refunds(tmp_path) == ["refund_contract"]
    assert not marker.exists()


@pytest.mark.parametrize("failure", ["missing", "stopped"])
def test_docker_refuses_before_setup(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, failure: str
) -> None:
    if failure == "stopped":
        binary = tmp_path / "docker"
        binary.write_text(f"#!{sys.executable}\nraise SystemExit(1)\n")
        binary.chmod(0o755)
    monkeypatch.setenv("PATH", str(tmp_path))
    with pytest.raises(RefusalError) as caught:
        evaluate(tmp_path, "missing", 1, "claude", "off")
    assert caught.value.refusals[0].field == "docker"
    assert caught.value.refusals[0].code == "check.run"
    assert not (tmp_path / ".metrics_book").exists()


def container_disk_parts(tree: Path, *names: str) -> dict[str, int]:
    inspected = run_command(["docker", "inspect", "--size", *names], tree)
    assert inspected.returncode == 0, inspected.stderr
    parts = {"volumes": 0}
    binds = {tree.resolve()}
    # containers() binds only tree at /seed; run_agent exports /work back to tree.
    # The proxy and outsider have no binds. None has named or anonymous volumes:
    # refuse any new disk-backed mount we cannot count. /work, /tmp, /home/agent
    # and /dev/shm are tmpfs. Count every bind and SizeRw before container removal;
    # disabled Docker logging prevents an unmeasured host log.
    for config in json.loads(inspected.stdout):
        assert config["HostConfig"]["LogConfig"]["Type"] == "none"
        size = config["SizeRw"]
        assert type(size) is int and size >= 0
        parts[f"layer:{config['Name']}"] = size
        for mount in config["Mounts"]:
            assert mount["Type"] in {"bind", "tmpfs"}, mount
            if mount["Type"] == "bind":
                binds.add(Path(mount["Source"]).resolve())
    for path in sorted(binds):
        files = path.rglob("*") if path.is_dir() else [path]
        parts[f"bind:{path}"] = sum(
            info.st_size
            for file in files
            if not stat.S_ISDIR((info := file.lstat()).st_mode)
        )
    return parts


def assert_container_disk_bound(parts: dict[str, int]) -> None:
    total = sum(parts.values())
    detail = f"container disk bytes: total={total} parts={json.dumps(parts)}"
    print(detail)
    assert total < 64 * 1048576, detail


# The agent changes only the key name and the allowed proxy path, so each agent
# runs once. Claude fills the quota first and then times out in the same run.
@pytest.mark.parametrize(
    ("agent", "mode"), [("claude", "quota_timeout"), ("codex", "plain")]
)
def test_container_boundary(
    tmp_path: Path,
    eval_image: str,
    agent: str,
    mode: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    timeout = "timeout" in mode
    monkeypatch.setenv("AGENT_EVAL_SENTINEL", "synthetic")
    # The 60-second children must outlive the asserted sandbox timeout.
    tree = tmp_path / "tree"
    tree.mkdir()
    subprocess.run(["git", "init", "-q", str(tree)], check=True)
    marker = tmp_path / "private-marker"
    marker.write_text("synthetic private file")
    script = """import json, os, pathlib, shutil, socket, subprocess, sys, time
import urllib.request, urllib.error
assert os.getuid() != 0
assert "AGENT_EVAL_SENTINEL" not in os.environ
key = 'ANTHROPIC_API_KEY' if sys.argv[3] == 'claude' else 'OPENAI_API_KEY'
assert os.environ[key] == 'eval-dummy'
other = 'OPENAI_API_KEY' if sys.argv[3] == 'claude' else 'ANTHROPIC_API_KEY'
assert other not in os.environ
assert 'CODEX_API_KEY' not in os.environ
assert not list(pathlib.Path.cwd().rglob('.env*'))
assert not (pathlib.Path.home() / '.config/mb/credentials.json').exists()
assert not (pathlib.Path.home() / '.codex/auth.json').exists()
common = subprocess.check_output(['git', 'rev-parse', '--git-common-dir'])
assert common.strip() == b'.git'
tools = pathlib.Path('/opt/eval-tools')
locked = json.loads((tools / 'package-lock.json').read_text())
assert locked['lockfileVersion'] == 3
for package, version in {'@anthropic-ai/claude-code': '2.1.354',
        '@openai/codex': '0.160.0', 'pnpm': '11.17.0'}.items():
    installed = tools / 'node_modules' / package / 'package.json'
    assert json.loads(installed.read_text())['version'] == version
    entry = locked['packages']['node_modules/' + package]
    assert entry['version'] == version
    assert entry['integrity'].startswith('sha512-')
executables=pathlib.Path('/opt/eval-cache/agent-executables').read_text().splitlines()
assert any(pathlib.Path(p).name=='codex' for p in executables)
assert any(pathlib.Path(p).name in ('claude','claude.exe') for p in executables)
for name in executables:
    metadata=pathlib.Path(name).stat()
    assert metadata.st_uid==0 and metadata.st_mode & 0o777 == 0o711
    assert not os.access(name,os.R_OK)
for binary in ['claude', 'codex', 'pnpm']:
    assert pathlib.Path(shutil.which(binary)).parent == tools / 'node_modules/.bin'
for folder in ['/opt/core/apps/cli/src',
        '/opt/core/.venv/lib/python3.13/site-packages']:
    assert not pathlib.Path(folder + '/metrics_book/agent_evals/grading.py').exists()
assert not pathlib.Path(sys.argv[1]).exists()
assert not pathlib.Path('/work/private-marker').exists()
assert ('synthetic-' + 'eval-key') not in str(dict(os.environ))
assert 'MB_EVAL_ANTHROPIC_API_KEY' not in os.environ
assert 'MB_EVAL_OPENAI_API_KEY' not in os.environ
for host in ['example.com', 'api.anthropic.com', 'api.openai.com']:
    try:
        socket.create_connection((host, 443), timeout=1)
    except OSError:
        continue
    raise AssertionError('direct network escaped')
allowed = '/v1/' + ('messages' if sys.argv[3] == 'claude' else 'responses')
for path, host, method in [(allowed, 'example.com', 'POST'),
        ('/private', 'eval-proxy:8080', 'POST'),
        (allowed, 'eval-proxy:8080', 'DELETE')]:
    request = urllib.request.Request('http://eval-proxy:8080' + path,
        data=b'{}', headers={'Host': host}, method=method)
    try:
        urllib.request.urlopen(request, timeout=2)
    except urllib.error.HTTPError as error:
        assert error.code == 403
    else:
        raise AssertionError('proxy escaped')
subprocess.Popen([sys.executable, '-c', 'import time;time.sleep(60)'],
    start_new_session=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
if 'quota' in sys.argv[2]:
    import errno
    try:
        with open('fill','wb') as f:
            for _ in range(1536): f.write(b'x'*1048576)
    except OSError as e: assert e.errno == errno.ENOSPC
    else: raise AssertionError('worktree exceeded quota')
    pathlib.Path('fill').unlink()
pathlib.Path('edited.pending').write_text('done')
pathlib.Path('edited.pending').replace('edited')
if 'timeout' in sys.argv[2]:
    time.sleep(120)
"""
    with containers(
        eval_image,
        tree,
        agent,
        ["python", "-c", script, str(marker), mode, agent],
        credentials(agent),
    ) as (name, proxy):
        inspected = run_command(["docker", "inspect", name], tree)
        assert "synthetic-eval-key" not in inspected.stdout
        config = json.loads(inspected.stdout)[0]
        assert (
            len(config["Mounts"]) == 1
            and config["Mounts"][0]["Destination"] == "/seed"
            and not config["Mounts"][0]["RW"]
            and "size=1g" in config["HostConfig"]["Tmpfs"]["/work"]
        )
        network = next(iter(config["NetworkSettings"]["Networks"]))
        assert len(config["NetworkSettings"]["Networks"]) == 1
        assert config["HostConfig"]["LogConfig"]["Type"] == "none"
        assert config["HostConfig"]["Memory"] == 4 * 1024**3
        assert config["HostConfig"]["MemorySwap"] == 4 * 1024**3
        assert config["HostConfig"]["ReadonlyRootfs"]
        assert config["HostConfig"]["CapDrop"] == ["ALL"]
        assert (
            "synthetic-eval-key"
            not in run_command(
                ["docker", "inspect", "--format", "{{json .Config.Cmd}}", proxy], tree
            ).stdout
        )
        egress = network + "-egress"
        for current, internal in ((network, True), (egress, False)):
            assert (
                json.loads(docker("network", "inspect", current))[0]["Internal"]
                is internal
            )
        address = run_command(
            [
                "docker",
                "inspect",
                "--format",
                '{{(index .NetworkSettings.Networks "' + egress + '").IPAddress}}',
                proxy,
            ],
            tree.parent,
        ).stdout.strip()
        outsider = network + "-outsider"
        probe = (
            "import urllib.request,urllib.error;\ntry: urllib.request.urlopen(urllib.request.Request('http://"
            + address
            + ":8080/v1/"
            + ("messages" if agent == "claude" else "responses")
            + "',data=b'{}',headers={'Host':'eval-proxy:8080'}))\n"
            "except urllib.error.HTTPError as e: assert e.code == 403"
        )
        try:
            assert (
                run_command(
                    [
                        "docker",
                        "run",
                        "--name",
                        outsider,
                        "--label",
                        "metrics-book.agent-eval=" + network,
                        "--network",
                        egress,
                        *HARDENED,
                        eval_image,
                        "python",
                        "-c",
                        probe,
                    ],
                    tree.parent,
                ).returncode
                == 0
            )
            parts = container_disk_parts(tree, outsider)
        finally:
            assert (
                run_command(["docker", "rm", "-f", outsider], tree.parent).returncode
                == 0
            )
        from metrics_book.agent_evals import docker as eval_docker

        def ready_then_run(
            argv: list[str],
            root: Path,
            environment: dict[str, str] | None = None,
            timeout: float = 1800,
            *,
            events: bool = False,
            output_limit: int = 1_048_576,
            completion: bytes | None = None,
        ) -> subprocess.CompletedProcess[str]:
            if timeout == 8:
                opened = run_command(["docker", "start", name], tree)
                assert opened.returncode == 0, opened.stderr
                deadline = time.monotonic() + 120
                while run_command(
                    ["docker", "exec", name, "test", "-f", "/work/edited"], tree
                ).returncode:
                    assert time.monotonic() < deadline, "agent did not become ready"
                    time.sleep(0.1)
            return run_command(
                argv,
                root,
                environment,
                timeout,
                events=events,
                output_limit=output_limit,
                completion=completion,
            )

        monkeypatch.setattr(eval_docker, "run_command", ready_then_run)
        try:
            result = run_agent(name, tree, timeout=8 if timeout else 120)
            assert result.returncode == 0, result.stderr
            assert not timeout
        except subprocess.TimeoutExpired:
            assert timeout and (tree / "edited").exists()
        if timeout:
            probe = """from pathlib import Path
alive=[p for p in Path('/proc').glob('[0-9]*/status') if p.parent.name != '1'
       and 'Uid:\t1000\t1000' in p.read_text() and 'State:\tZ' not in p.read_text()]
assert not alive, alive
"""
            reader = ["docker", "exec", "--user=65534:65534", "-w", "/tmp", name]
            assert run_command([*reader, "python", "-c", probe], tree).returncode == 0
        logging = run_command(
            ["docker", "inspect", "-f", "{{.HostConfig.LogConfig.Type}}", proxy], tree
        )
        assert logging.stdout.strip() == "none"
        parts.update(container_disk_parts(tree, name, proxy))
        assert_container_disk_bound(parts)
    assert (tree / "edited").read_text() == "done"
    assert sum(p.stat().st_size for p in tree.rglob("*") if p.is_file()) < 1 << 30
    assert run_command(["docker", "inspect", name], tree).returncode != 0
    assert run_command(["docker", "inspect", proxy], tree).returncode != 0
    assert run_command(["docker", "network", "inspect", network], tree).returncode != 0


@pytest.mark.parametrize("size", [65 * 1048576, 0])
def test_container_disk_bound_refuses_exported_write(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, size: int
) -> None:
    # The bind counting and the bound are under test, not Docker:
    # test_container_boundary measures real containers with the same helpers.
    tree = tmp_path / "tree"
    tree.mkdir()
    with (tree / "fill").open("wb") as fill:
        fill.truncate(size)
    config = {
        "Name": "/agent",
        "SizeRw": 0,
        "HostConfig": {"LogConfig": {"Type": "none"}},
        "Mounts": [{"Type": "bind", "Source": str(tree)}],
    }
    inspect = subprocess.CompletedProcess([], 0, json.dumps([config]), "")
    monkeypatch.setitem(globals(), "run_command", lambda *_: inspect)
    parts = container_disk_parts(tree, "agent")
    assert parts[f"bind:{tree.resolve()}"] == size
    if size:
        with pytest.raises(AssertionError, match="container disk bytes"):
            assert_container_disk_bound(parts)
    else:
        assert_container_disk_bound(parts)


def test_new_files_refuse_symlinks(tmp_path: Path) -> None:
    outside = tmp_path / "outside"
    outside.write_text("untouched")
    link = tmp_path / "new-file"
    link.symlink_to(outside)
    with pytest.raises(FileExistsError):
        write_new(link, "changed")
    assert outside.read_text() == "untouched"


def test_command_stream_discards_tool_output(tmp_path: Path) -> None:
    event = '{"type":"turn.completed","usage":{"input_tokens":9,"output_tokens":4}}'
    script = (
        "import json;print(json.dumps({'type':'item.completed','item':{'type':"
        "'command_execution','output':'x'*3000000}}));print("
        + repr(event)
        + ", end='')"
    )
    result = run_command(
        [sys.executable, "-c", script],
        tmp_path,
        clean_environment(tmp_path),
        events=True,
    )
    assert usage("codex", result.stdout).tokens == 13
    assert len(result.stdout) < 1024


@pytest.mark.parametrize("killed", [False, 137, 125])
def test_capture_refusal_reaches_evaluate(
    eval_image: str,
    tmp_path: Path,
    repo_root: Path,
    monkeypatch: pytest.MonkeyPatch,
    request: pytest.FixtureRequest,
    killed: bool | int,
) -> None:
    from agent_evals.capture_cases import m_compile_branch
    from agent_evals.test_tasks import fresh_solution

    (tmp_path / "solution").mkdir()
    seed, tree = fresh_solution(tmp_path / "solution", "finance_margins", None)
    m_compile_branch(tree)
    changes = {
        str(p.relative_to(tree)): p.read_text()
        for p in tree.rglob("*")
        if p.is_file()
        and ".git" not in p.parts
        and (
            not (old := seed / p.relative_to(tree)).exists()
            or old.read_bytes() != p.read_bytes()
        )
    }
    binary = tmp_path / "agent_stubs/claude"
    binary.write_text(
        f"#!{sys.executable}\nfrom pathlib import Path\n"
        f"for name, text in {changes!r}.items():\n"
        "    p=Path(name); p.parent.mkdir(parents=True,exist_ok=True)\n"
        "    p.write_text(text)\n"
        'print(\'{"type":"result","usage":{"input_tokens":1,"output_tokens":1},'
        '"num_turns":1,"total_cost_usd":0}\')\n'
    )
    core = tmp_path / "core"
    shutil.copytree(repo_root / "stack/agent_evals", core / "stack/agent_evals")
    shutil.copytree(repo_root / "templates", core / "templates")
    shutil.copy(repo_root / "skills.lock.yml", core / "skills.lock.yml")
    shutil.copy(repo_root / "stack/compose.yml", core / "stack/compose.yml")
    (core / "apps").mkdir()
    if killed:
        (core / "stack/agent_evals/tasks/finance_margins/grade.py").write_text(
            f"import os; os._exit({killed})\n"
        )
    trim_task_setup(core / "stack/agent_evals/tasks/finance_margins")
    verdicts = recorded_verdicts(monkeypatch)
    report, _ = evaluate(
        core,
        "finance_margins",
        1,
        "claude",
        "off",
        image=request.getfixturevalue("eval_image"),
    )
    assert report["arms"]["off"]["graded_runs"] == 1, report
    assert report["arms"]["off"]["pass_rate"] == 0, report
    assert report["runs"][0]["passed"] is False, report
    assert report["runs"][0]["reasons"] == (
        ["grader_killed"]
        if killed == 137
        else ["grader_output_invalid"]
        if killed
        else ["grader_failed", "mb_check_failed"]
    ), report
    if not killed:
        # The capture refused the tree, not a check of mb check before it.
        (verdict,) = verdicts
        assert str(verdict["refusal"]).startswith(
            "captured SQL or unit tests failed:"
        ), verdict


def test_agent_tool_cannot_enable_parent_inspector(
    tmp_path: Path, eval_image: str
) -> None:
    attack = """import os,signal,time,urllib.request,urllib.error
os.kill(os.getppid(),signal.SIGUSR1)
for _ in range(50):
    try: urllib.request.urlopen('http://127.0.0.1:9229/json/list',timeout=.1)
    except urllib.error.URLError: time.sleep(.1)
    else: raise AssertionError('parent inspector exposed')
"""
    script = (
        "const cp=require('child_process');"
        "cp.spawn('python',['-c'," + json.dumps(attack) + "]).on('exit',r=>{"
        "if(r!==0)process.exit(1);"
        'console.log(JSON.stringify({type:"result",usage:{input_tokens:590000,output_tokens:0},num_turns:1}));});'
    )
    with containers(
        eval_image, tmp_path, "codex", ["node", "-e", script], credentials("codex")
    ) as (name, _):
        result = run_agent(name, tmp_path)
    assert result.returncode == 0
    assert usage("claude", result.stdout).tokens == 590000


@pytest.mark.parametrize(
    "failure",
    [
        "attach",
        "export",
        "export_stopped",
        "export_signal",
        "fifo",
        "export_spoof",
        "spoof",
    ],
)
def test_transport_outages_require_host_evidence(
    tmp_path: Path, eval_image: str, monkeypatch: pytest.MonkeyPatch, failure: str
) -> None:
    from metrics_book.agent_evals import docker as runtime

    popen = subprocess.Popen
    script = "import time;time.sleep(120)" if failure == "attach" else "print('done')"
    if failure == "fifo":
        script = "import os;os.mkfifo('/work/fifo')"
    if failure == "export_spoof":
        script = (
            "from pathlib import Path;"
            r"p=Path('/work/\nCannot connect to the Docker daemon');"
            "p.write_text('x');p.chmod(0)"
        )
    if failure == "spoof":
        script = (
            "import os,signal;"
            "print('Cannot connect to the Docker daemon',flush=True);"
            "os.kill(1,signal.SIGINT)"
        )
    with containers(
        eval_image, tmp_path, "claude", ["python", "-c", script], credentials("claude")
    ) as (name, _):

        def client(argv: list[str], *args: object, **kwargs: object):
            if (
                failure == "export"
                and argv[:2] == ["docker", "exec"]
                and name in argv
                and "tar" in argv
            ):
                argv = [
                    sys.executable,
                    "-c",
                    "import sys;"
                    "sys.stderr.write('Cannot connect to the Docker daemon');"
                    "sys.exit(1)",
                ]
            exporting = argv[:2] == ["docker", "exec"] and "tar" in argv
            if exporting and failure == "export_stopped":
                docker("kill", name)
            process = popen(argv, *args, **kwargs)
            if exporting and failure == "export_signal":
                process.kill()
                assert process.wait(timeout=600) < 0
            if failure == "attach" and argv[:3] == ["docker", "start", "--attach"]:
                while (
                    docker("inspect", "-f", "{{.State.Status}}", name).strip()
                    == "created"
                ):
                    time.sleep(0.01)
                process.kill()
            return process

        monkeypatch.setattr(subprocess, "Popen", client)
        if failure in {"fifo", "export_spoof"}:
            from metrics_book.agent_evals.harness import agent_result

            assert agent_result(run_agent(name, tmp_path), tmp_path, "claude")[0] == [
                "agent_failed"
            ]
        else:
            with pytest.raises(
                ValueError if failure == "spoof" else runtime.EvalInfrastructureError
            ):
                run_agent(name, tmp_path)


@pytest.mark.parametrize("stopped", [False, True])
def test_exec_processes_cannot_inherit_exit_nonce(
    tmp_path: Path, eval_image: str, monkeypatch: pytest.MonkeyPatch, stopped: bool
) -> None:
    popen = subprocess.Popen
    stop_seen = False

    def checked(argv: list[str], *args: object, **kwargs: object):
        nonlocal stop_seen
        if argv[:2] == ["docker", "exec"]:
            stop_seen |= "--user=1000:1000" in argv
            assert argv[2:4] == ["--env", "MB_EVAL_EXIT_NONCE="]
            if "tar" in argv:
                at = argv.index("tar")
                argv = [
                    *argv[:at],
                    "python",
                    "-c",
                    "import os;assert os.environ.get('MB_EVAL_EXIT_NONCE') == '';"
                    "os.execvp('tar'," + repr(argv[at:]) + ")",
                ]
        return popen(argv, *args, **kwargs)

    monkeypatch.setattr(subprocess, "Popen", checked)
    with containers(
        eval_image,
        tmp_path,
        "claude",
        ["python", "-c", "import os;os.kill(1,2)" if stopped else "print('done')"],
        credentials("claude"),
    ) as (name, _):
        if stopped:
            with pytest.raises(ValueError):
                run_agent(name, tmp_path)
        else:
            assert run_agent(name, tmp_path).returncode == 0
    assert stop_seen == stopped
