import ast
import inspect
import os
import signal
import subprocess
import sys
import time
from pathlib import Path
from textwrap import indent

import agent_evals.proxy_mutants as proxy_mutants
import pytest
from agent_evals import usage_security_test

FIXTURE = "pass\n@pytest.fixture(autouse=True)\ndef broken():\n    "


@pytest.mark.parametrize("expected", ["", [""], " \t", [" \n"], ["policy", "extra"]])
def test_check_refuses_invalid_failure_messages(
    monkeypatch: pytest.MonkeyPatch, expected: str | list[str]
) -> None:
    monkeypatch.setattr(
        proxy_mutants, "MUTANTS", [("probe", [], ["test::case"], expected)]
    )
    monkeypatch.setattr(sys, "argv", ["proxy_mutants.py", "--check"])
    with pytest.raises(ValueError, match="expected policy failure"):
        proxy_mutants.main()


def policy_probe(tmp_path: Path, statement: str) -> str:
    test = tmp_path / "test_policy_probe.py"
    package = proxy_mutants.ROOT / "apps/cli/tests"
    test.write_text(
        f"import sys\nsys.path.insert(0, {str(package)!r})\n"
        "from agent_evals.usage_security_test import (\n"
        "    assert_policy_outcome, require_readable_ledger)\n"
        "from metrics_book.agent_evals.docker import Ledger\n"
        "def test_policy():\n" + indent(statement, "    ") + "\n"
    )
    return str(test) + "::test_policy"


@pytest.mark.parametrize(
    "assertion",
    [
        "assert_policy_outcome(actual, expected)",
        "assert actual == expected",
        "assert forwarded == [], 'proxy forwarded a refused request'\n"
        "assert_policy_outcome(actual, expected)",
    ],
)
@pytest.mark.parametrize("status", [0, 200])
def test_failure_needs_answer(tmp_path: Path, assertion: str, status: int) -> None:
    named = policy_probe(
        tmp_path,
        f"actual = [{status}, None, None]\n"
        f"forwarded = {[{}] if status == 200 else []!r}\n"
        "expected = [403, 'eval_request_refused', 'model']\n" + assertion,
    )
    expected = next(
        m[3] for m in proxy_mutants.MUTANTS if m[0] == "any model forwarded"
    )
    mutant: proxy_mutants.Mutant = ("unanswered", [], [named], expected)
    killed = status == 200 and assertion.startswith("assert forwarded")
    assert proxy_mutants.run_mutant(mutant) == (None if killed else "unanswered")


@pytest.mark.parametrize("tokens", [None, 0])
def test_unreadable_ledger_is_infrastructure(
    tmp_path: Path, tokens: int | None
) -> None:
    named = policy_probe(
        tmp_path,
        f"ledger = Ledger(tokens={tokens!r})\n"
        "require_readable_ledger(ledger)\nassert ledger.valid",
    )
    mutant: proxy_mutants.Mutant = ("unreadable", [], [named], ".valid")
    if tokens is None:
        with pytest.raises(RuntimeError, match="proxy ledger unreadable"):
            proxy_mutants.run_mutant(mutant)
    else:
        assert proxy_mutants.run_mutant(mutant) is None


@pytest.mark.parametrize(
    "actual", [[400, "eval_request_refused", "internal"], [502, None, None]]
)
@pytest.mark.parametrize(
    "expected", [[403, "eval_request_refused", "model"], [200, None, None]]
)
def test_internal_and_provider_errors_do_not_kill(
    tmp_path: Path, actual: list[object], expected: list[object]
) -> None:
    named = policy_probe(tmp_path, f"assert_policy_outcome({actual!r}, {expected!r})")
    mutant: proxy_mutants.Mutant = (
        "broken dependency",
        [],
        [named],
        "wrong proxy policy outcome",
    )
    assert proxy_mutants.run_mutant(mutant) == "broken dependency"


@pytest.mark.parametrize("code", ["eval_request_refused", "eval_ledger_invalid"])
@pytest.mark.parametrize("status", [400, 403, 502])
def test_allowed_request_kill_requires_a_policy_refusal(
    tmp_path: Path, code: str, status: int
) -> None:
    named = policy_probe(
        tmp_path,
        f"actual = [{status}, {code!r}, 'internal']\n"
        f"assert actual[:2] != [403, {code!r}], 'proxy refused an allowed request'\n"
        "assert_policy_outcome(actual, [200, None, None])",
    )
    mutant: proxy_mutants.Mutant = (
        "allowed request",
        [],
        [named],
        "proxy refused an allowed request",
    )
    assert proxy_mutants.run_mutant(mutant) == (
        None if status == 403 else "allowed request"
    )


@pytest.mark.parametrize(
    "field,tokens,killed",
    [("max_tokens", 17, True), ("ledger", 17, False), ("max_tokens", 0, True)],
)
def test_token_counting_kill_requires_an_output_limit_refusal(
    tmp_path: Path, field: str, tokens: int, killed: bool
) -> None:
    code = "eval_request_refused" if field == "max_tokens" else "eval_ledger_invalid"
    function = ast.parse(
        inspect.getsource(usage_security_test.test_proxy_does_not_meter_token_counting)
    ).body[0]
    assert isinstance(function, ast.FunctionDef)
    assert isinstance(function.body[0], ast.Assign)
    assertions = "\n".join(ast.unparse(statement) for statement in function.body[1:])
    named = policy_probe(
        tmp_path,
        f"ledger = Ledger(tokens={tokens})\n"
        f"actual = [403, {code!r}, {field!r}]\n"
        f"outcomes = [actual, [200, None, None]] if {field!r} == 'max_tokens' "
        "else [[200, None, None], actual]\nforwarded = [{}, {}]\n" + assertions,
    )
    expected = next(
        m[3] for m in proxy_mutants.MUTANTS if m[0] == "count_tokens metered"
    )
    assert proxy_mutants.run_mutant(("token counting", [], [named], expected)) == (
        None if killed else "token counting"
    )


def test_token_counting_mutant_requires_the_policy_exemption() -> None:
    edits = next(m[1] for m in proxy_mutants.MUTANTS if m[0] == "count_tokens metered")
    source = proxy_mutants.PROXY.read_text().replace(
        "const required = anthropic && metered;",
        'const required = anthropic && !request.url.endsWith("/count_tokens");',
    )
    with pytest.raises(SystemExit, match="edit does not apply once"):
        proxy_mutants.mutate(source, edits)
    source = proxy_mutants.PROXY.read_text().replace(
        "field = policyViolation(request, body, metered);",
        "field = policyViolation(request, body, "
        '!request.url.endsWith("/count_tokens"));',
    )
    with pytest.raises(SystemExit, match="edit does not apply once"):
        proxy_mutants.mutate(source, edits)


def test_null_type_check_has_an_intentional_exception_kill(tmp_path: Path) -> None:
    expected = next(
        m[3] for m in proxy_mutants.MUTANTS if m[0] == "non-object body forwarded"
    )
    assert isinstance(expected, list)
    named = policy_probe(
        tmp_path,
        "assert_policy_outcome([400, 'eval_request_refused', 'internal'], "
        "[403, 'eval_request_refused', 'body'])",
    )
    assert (
        proxy_mutants.run_mutant(("null type check", [], [named], expected[1])) is None
    )


def test_syntax_error_does_not_kill_a_startup_mutant() -> None:
    named = proxy_mutants.STARTUP + "[unset]"
    expected = next(m[3] for m in proxy_mutants.MUTANTS if named in m[2])
    mutant: proxy_mutants.Mutant = (
        "syntax error",
        [("const anthropic =", "const anthropic = ;")],
        [named],
        expected,
    )
    assert proxy_mutants.run_mutant(mutant) == "syntax error"


@pytest.mark.parametrize(
    "message,status", [("eval_request_refused", 0), ("worker broke", 1)]
)
def test_unrelated_assertion_does_not_kill_a_mutant(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, message: str, status: int
) -> None:
    test = tmp_path / "test_policy_probe.py"
    test.write_text(
        "import os\ndef test_policy():\n"
        "    assert os.environ['MB_TEST_EVAL_PROXY'] == "
        f"{str(proxy_mutants.PROXY)!r}, {message!r}\n"
    )
    monkeypatch.setattr(
        proxy_mutants,
        "MUTANTS",
        [("probe", [], [str(test) + "::test_policy"], "eval_request_refused")],
    )
    assert proxy_mutants.main() == status


@pytest.mark.parametrize(
    "statement,expected",
    [
        ("assert 1 == 2", True),
        ("pass", False),
        ("raise RuntimeError('worker broke')", None),
        ("raise TimeoutError('deadline')", None),
        ("pytest.skip('missing dependency')", None),
        ("os._exit(1)", None),
        (FIXTURE + "assert False", None),
        (FIXTURE + "yield\n    assert False", None),
        ("assert False, 'never true in the proxy: ready'", None),
        ("assert time.monotonic() < 0", None),
    ],
)
def test_mutant_requires_an_assertion_report(
    tmp_path: Path, statement: str, expected: bool | None
) -> None:
    test = tmp_path / "test_mutant_probe.py"
    test.write_text(
        "import os, pytest, time\ndef test_failed():\n    " + statement + "\n"
    )
    named = str(test) + "::test_failed"
    if expected is None:
        with pytest.raises(RuntimeError, match="pytest"):
            proxy_mutants.pytest([named], None)
    else:
        assert proxy_mutants.pytest([named], None) == ({named} if expected else set())


def test_mutant_label_cannot_break_a_docker_mount(tmp_path: Path) -> None:
    test = tmp_path / "test_mount_path.py"
    test.write_text(
        "import os\ndef test_path():\n"
        "    assert ',' not in os.environ['MB_TEST_EVAL_PROXY']\n"
    )
    named = str(test) + "::test_path"
    assert (
        proxy_mutants.run_mutant(("comma, in label", [], [named], "mount failed"))
        == "comma, in label"
    )


def test_child_pytest_uses_its_own_base_directory(tmp_path: Path) -> None:
    test = tmp_path / "test_base_directory.py"
    test.write_text(
        "from pathlib import Path\n"
        "def test_directory(request, tmp_path):\n"
        "    args = request.config.invocation_params.args\n"
        "    report = next(a.split('=', 1)[1] for a in args "
        "if a.startswith('--junitxml='))\n"
        "    base = next(a.split('=', 1)[1] for a in args "
        "if a.startswith('--basetemp='))\n"
        "    assert Path(base) == Path(report).parent / 'pytest'\n"
        "    assert tmp_path.is_relative_to(Path(base))\n"
    )
    assert proxy_mutants.pytest([str(test) + "::test_directory"], None) == set()


@pytest.fixture
def sweeps(monkeypatch: pytest.MonkeyPatch) -> list[Path]:
    called: list[Path] = []

    def record(checkout: Path) -> tuple[str, ...]:
        called.append(checkout)
        return ()

    monkeypatch.setattr(proxy_mutants, "cleanup_resources", record)
    return called


def wait_gone(pid: int) -> bool:
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return True
        time.sleep(0.1)
    return False


def test_child_timeout_is_a_run_failure(tmp_path: Path, sweeps: list[Path]) -> None:
    test = tmp_path / "test_timeout.py"
    test.write_text("import time\ndef test_wait():\n    time.sleep(10)\n")
    with pytest.raises(RuntimeError, match="pytest timed out"):
        proxy_mutants.pytest([str(test) + "::test_wait"], None, timeout=0.1)
    assert sweeps == [proxy_mutants.ROOT]


def test_child_timeout_stops_the_whole_process_group(
    tmp_path: Path, sweeps: list[Path]
) -> None:
    pid_file = tmp_path / "grandchild"
    test = tmp_path / "test_group.py"
    test.write_text(
        "import subprocess, sys, time\n"
        "def test_first():\n    pass\n"
        "def test_wait():\n"
        "    sleeper = subprocess.Popen([sys.executable, '-c', "
        "'import time; time.sleep(120)'])\n"
        f"    open({str(pid_file)!r}, 'w').write(str(sleeper.pid))\n"
        "    time.sleep(120)\n"
    )
    names = [str(test) + "::test_first", str(test) + "::test_wait"]
    with pytest.raises(RuntimeError, match="pytest timed out") as raised:
        proxy_mutants.pytest(names, None, timeout=5)
    # The finished first test's progress dot is the child's own stdout.
    assert "\nstdout:\n." in str(raised.value)
    grandchild = int(pid_file.read_text())
    assert wait_gone(grandchild), f"grandchild {grandchild} survived the timeout"
    # Docker objects whose owner died are swept once, for this checkout.
    assert sweeps == [proxy_mutants.ROOT]


def test_a_group_of_zombies_answering_eperm_still_returns_output(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    child = subprocess.Popen(
        [sys.executable, "-c", "print('done')"],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        start_new_session=True,
    )

    def zombies(pgid: int, signum: int) -> None:
        raise PermissionError(1, "Operation not permitted")

    monkeypatch.setattr(proxy_mutants.os, "killpg", zombies)
    assert proxy_mutants.stop_group(child, grace=5) == ("done\n", "")
    assert child.returncode == 0


def test_pipes_held_outside_the_group_keep_the_output_read(tmp_path: Path) -> None:
    pid_file = tmp_path / "escaped"
    script = (
        "import subprocess, sys, time\n"
        "escaped = subprocess.Popen([sys.executable, '-c', "
        "'import time; time.sleep(60)'], start_new_session=True)\n"
        f"open({str(pid_file)!r}, 'w').write(str(escaped.pid))\n"
        "print('read', flush=True)\n"
        "time.sleep(60)\n"
    )
    child = subprocess.Popen(
        [sys.executable, "-c", script],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        start_new_session=True,
    )
    try:
        # A loaded Mac may take seconds to start Python: wait for the child.
        deadline = time.monotonic() + 10
        while not pid_file.exists() and time.monotonic() < deadline:
            time.sleep(0.05)
        with pytest.raises(subprocess.TimeoutExpired):
            child.communicate(timeout=1)
        assert proxy_mutants.stop_group(child, grace=1)[0] == "read\n"
        assert child.returncode == -signal.SIGTERM
    finally:
        os.kill(int(pid_file.read_text()), signal.SIGKILL)


def test_worker_error_cancels_queued_mutants(tmp_path: Path) -> None:
    test = tmp_path / "test_worker.py"
    marker = tmp_path / "queued-ran"
    test.write_text(
        "from pathlib import Path\nimport pytest\n"
        "def test_error():\n    raise RuntimeError('worker broke')\n"
        "@pytest.mark.parametrize('index', range(40))\n"
        "def test_queued(index):\n"
        f"    if index == 39: Path({str(marker)!r}).touch()\n"
    )
    mutants: list[proxy_mutants.Mutant] = [
        ("worker error", [], [str(test) + "::test_error"], "refused")
    ]
    mutants += [
        (f"queued {index}", [], [str(test) + f"::test_queued[{index}]"], "refused")
        for index in range(40)
    ]
    with pytest.raises(RuntimeError, match="worker broke"):
        proxy_mutants.run_mutants(mutants, max_workers=1)
    # One queued task may already start before the failed future is observed.
    assert not marker.exists()


def test_repeated_settlement_kills_on_the_pending_counter() -> None:
    mutant = next(
        m for m in proxy_mutants.MUTANTS if m[0] == "a settled request settles again"
    )
    name, edits, tests, expected = mutant
    assert expected == [".pending", "invalid agent counter"]
    assert proxy_mutants.run_mutant((name, edits, tests[:1], expected[:1])) is None


@pytest.mark.parametrize("diagnostic", [False, True])
def test_counter_mutant_requires_its_exact_reader_diagnostic(
    tmp_path: Path, diagnostic: bool
) -> None:
    named = policy_probe(
        tmp_path,
        (
            "import sys\nprint('eval proxy ledger unreadable: ValueError: "
            "missing or invalid agent counter', file=sys.stderr)\n"
            if diagnostic
            else ""
        )
        + "raise RuntimeError('proxy ledger unreadable')",
    )
    if diagnostic:
        assert proxy_mutants.pytest(
            [named], None, expected={named: "invalid agent counter"}
        ) == {named}
    else:
        with pytest.raises(RuntimeError, match="proxy ledger unreadable"):
            proxy_mutants.pytest(
                [named], None, expected={named: "invalid agent counter"}
            )
