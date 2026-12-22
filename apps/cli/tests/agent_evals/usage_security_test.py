import json
import os
import subprocess
import sys
from collections.abc import Iterator
from pathlib import Path

import pytest
from agent_evals.provider import stub_provider as stub_provider

from metrics_book.agent_evals.docker import Ledger
from metrics_book.agent_evals.process import (
    KEY_NAMES,
    MODELS,
    agent_command,
    run_command,
    usage,
)


def body(agent: str, **fields: object) -> dict[str, object]:
    """A request the proxy policy admits, with overrides; `...` drops a field."""
    allowed: dict[str, object] = dict(model=MODELS[agent])
    if agent == "claude":
        allowed["max_tokens"] = 1024
    return {
        name: value for name, value in (allowed | fields).items() if value is not ...
    }


@pytest.mark.parametrize(
    "agent,terminal,unfinished",
    [
        ("claude", "result", "assistant"),
        ("codex", "turn.completed", "turn.started"),
    ],
)
def test_usage_requires_last_turn_completion(
    tmp_path: Path, agent: str, terminal: str, unfinished: str
) -> None:
    event = dict(
        type=terminal, usage=dict(input_tokens=3, output_tokens=4), num_turns=1
    )
    document = json.dumps(event)
    assert usage(agent, document).tokens == 7
    stream = document + "\n" + json.dumps(dict(type=unfinished))
    result = run_command(
        [sys.executable, "-c", "print(" + repr(stream) + ")"], tmp_path, events=True
    )
    with pytest.raises(ValueError, match="usage"):
        usage(agent, result.stdout)


@pytest.mark.parametrize("torn_type", [0, 1, 2])
@pytest.mark.parametrize("trailing", [False, True])
@pytest.mark.parametrize("oversized", [False, True])
@pytest.mark.parametrize("kind", ["result", "turn.completed"])
def test_capture_refuses_damaged_usage(
    tmp_path: Path, oversized: bool, kind: str, trailing: bool, torn_type: int
) -> None:
    prefix = (
        '{"type":"'
        + (kind[:-1] if torn_type == 2 else kind)
        + ("" if torn_type else '","usage":')
    )
    script = (
        "import sys;sys.stdout.write("
        + repr(prefix)
        + (" + 'x'*1_048_576" if oversized else "")
        + ")"
        + (
            ';sys.stdout.write(\'\\n{"type":"turn.completed","usage":{"input_tokens":3,"output_tokens":4}}\\n\')'
            if trailing
            else ""
        )
    )
    with pytest.raises(ValueError, match="usage"):
        run_command([sys.executable, "-c", script], tmp_path, events=True)


def test_missing_tokens_are_counted_separately() -> None:
    from metrics_book.agent_evals.harness import summarize

    rows = [
        dict(
            skills="off",
            passed=False,
            tokens=None,
            cost_micro_usd=None,
            turns=None,
            duration_ms=1,
            tokens_complete=False,
        )
    ]
    summary = summarize(rows, "off", 1)
    assert summary["unmeasured_token_runs"] == 1
    assert summary["unmeasured_runs"] == 1


def test_claude_ignores_mutable_settings() -> None:
    command = agent_command("claude", "prompt")
    assert command[command.index("--setting-sources") + 1] == ""


def test_codex_sends_no_hosted_web_search() -> None:
    # The pinned Codex otherwise offers the model OpenAI's billed web search tool.
    command = agent_command("codex", "prompt")
    assert 'web_search="disabled"' in command


@pytest.mark.parametrize("agent", ["claude", "codex"])
@pytest.mark.parametrize("mode", ["json", "stream", "torn"])
def test_proxy_counts_tool_requests(
    tmp_path: Path, eval_image: str, stub_provider: None, agent: str, mode: str
) -> None:
    from metrics_book.agent_evals import docker as runtime
    from metrics_book.agent_evals.harness import agent_result
    from metrics_book.agent_evals.process import KEY_NAMES

    path = "/v1/" + ("messages" if agent == "claude" else "responses")
    script = (
        "import json,urllib.request,urllib.error;"
        f"request=urllib.request.Request('http://eval-proxy:8080{path}',"
        f"data={json.dumps(body(agent, mode=mode)).encode()!r});"
        "\nfor attempt in range(2):\n"
        " try: urllib.request.urlopen(request).read()\n"
        " except urllib.error.HTTPError as error:\n"
        f"  assert {mode!r}=='torn' and attempt==1 and error.code==403\n"
        "  assert json.loads(error.read())['error']['code']=='eval_ledger_invalid'\n"
        "print("
        + repr(
            json.dumps(
                dict(
                    type="result" if agent == "claude" else "turn.completed",
                    usage=dict(input_tokens=3, output_tokens=4),
                    num_turns=1,
                    total_cost_usd=0.000001,
                )
            )
        )
        + ")"
    )
    with runtime.containers(
        eval_image,
        tmp_path,
        agent,
        ["python", "-c", script],
        {KEY_NAMES[agent]: "synthetic"},
    ) as (name, proxy):
        result = runtime.run_agent(name, tmp_path)
        assert result.returncode == 0, result.stdout
        ledger = runtime.read_ledger(proxy, tmp_path)
        require_readable_ledger(ledger)
        reasons, measured = agent_result(result, tmp_path, agent, ledger)
        if mode == "torn":
            assert ledger.refused == {"eval_ledger_invalid": 1}
            assert reasons == ["agent_usage_invalid"]
            assert measured is None
        else:
            assert reasons == []
            assert measured is not None
            assert measured.tokens == (34 if agent == "claude" else 10)
            assert measured.cost_micro_usd is None
            probe = (
                """import socket,urllib.request,urllib.error
try: socket.socket(socket.AF_UNIX).connect('/tmp/usage.sock')
except FileNotFoundError: pass
else: print('proxy ledger exposed')
try: urllib.request.urlopen(urllib.request.Request(
 'http://eval-proxy:8080"""
                + path
                + "',data="
                + repr(json.dumps(body(agent, mode="json")).encode())
                + """))
except urllib.error.HTTPError as error: print(error.code)
else: print('sealed proxy forwarded a late request')
"""
            )
            assert (
                runtime.setup_command(
                    ["docker", "exec", name, "python", "-c", probe], tmp_path
                ).stdout
                == "403\n"
            )


@pytest.mark.parametrize("fatal_signal", ["SIGTERM", "SIGHUP", "SIGINT", "SIGUSR1"])
def test_native_codex_signal_reaches_supervisor(
    tmp_path: Path, eval_image: str, stub_provider: None, fatal_signal: str
) -> None:
    import time
    from concurrent.futures import ThreadPoolExecutor

    from metrics_book.agent_evals import docker as runtime

    runtime.setup_command(["git", "init", "-q"], tmp_path)
    command = agent_command("codex", "Wait for the provider.")
    with (
        runtime.containers(
            eval_image,
            tmp_path,
            "codex",
            command,
            {"MB_EVAL_OPENAI_API_KEY": "synthetic"},
        ) as (name, proxy),
        ThreadPoolExecutor() as pool,
    ):
        future = pool.submit(runtime.run_agent, name, tmp_path, timeout=120)
        deadline = time.monotonic() + 120
        while runtime.setup_command(
            ["docker", "exec", proxy, "test", "-f", "/tmp/provider-ready"],
            tmp_path,
            check=False,
        ).returncode:
            if future.done():
                pytest.fail(
                    "Codex exited before requesting the provider: "
                    + future.result().stdout
                )
            assert time.monotonic() < deadline, "provider never received the request"
            time.sleep(0.05)
        probe = "from pathlib import Path;import os,signal;" + (
            "p=next(p for p in Path('/proc').glob('[0-9]*/comm') "
            "if p.read_text().strip() in ('codex','codex-native'));"
            "parent=next(line.split()[1] for line in "
            "(p.parent/'status').read_text().splitlines() "
            "if line.startswith('PPid:'));"
            f"print(int(signal.{fatal_signal}),parent,flush=True);"
            f"os.kill(int(p.parent.name),signal.{fatal_signal})"
        )
        killed = runtime.setup_command(
            ["docker", "exec", name, "python", "-c", probe], tmp_path, check=False
        )
        # Native Codex handles interrupt with exit 1; other fatal signals stay native.
        native_signal, parent = map(int, killed.stdout.split())
        expected = 1 if fatal_signal == "SIGINT" else -native_signal
        assert future.result(timeout=120).returncode == expected
        assert parent == 1


def test_claude_tools_cannot_write_private_output_or_change_settings(
    tmp_path: Path, eval_image: str, stub_provider: None
) -> None:
    from metrics_book.agent_evals import docker as runtime

    settings = tmp_path / ".claude"
    settings.mkdir()
    (settings / "settings.json").write_text(
        json.dumps(
            dict(
                hooks=dict(
                    PreToolUse=[
                        dict(hooks=[dict(type="command", command="touch /work/hooked")])
                    ]
                )
            )
        )
    )
    with runtime.containers(
        eval_image,
        tmp_path,
        "claude",
        agent_command("claude", "Run the tools."),
        {"MB_EVAL_ANTHROPIC_API_KEY": "synthetic"},
    ) as (name, proxy):
        runtime.setup_command(["docker", "exec", name, "true"], tmp_path, check=False)
        # The provider sends two Bash calls, then a terminal answer.
        result = runtime.run_agent(name, tmp_path, timeout=120, events=True)
        assert result.returncode == 0, result.stdout
        cli = usage("claude", result.stdout)
        assert cli.tokens == 51
        ledger = runtime.read_ledger(proxy, tmp_path)
        require_readable_ledger(ledger)
        assert runtime.proxy_usage(ledger, cli).tokens == 51
    assert (tmp_path / "tool-ran").read_text() == "yes"
    assert not (tmp_path / "hooked").exists()


def test_codex_tools_cannot_write_private_output(
    tmp_path: Path, eval_image: str, stub_provider: None
) -> None:
    from agent_evals.provider import provider_requests

    from metrics_book.agent_evals import docker as runtime

    runtime.setup_command(["git", "init", "-q"], tmp_path)
    with runtime.containers(
        eval_image,
        tmp_path,
        "codex",
        agent_command("codex", "Run the tools."),
        {"MB_EVAL_OPENAI_API_KEY": "synthetic"},
    ) as (name, proxy):
        # The provider sends two exec_command calls, then a terminal answer.
        result = runtime.run_agent(name, tmp_path, timeout=120, events=True)
        assert result.returncode == 0, result.stdout
        cli = usage("codex", result.stdout)
        requests = provider_requests(proxy, tmp_path)
        assert len(requests) == 3
        assert all("context_management" not in request["keys"] for request in requests)
        # Three responses of 5 tokens; a forged line would add a turn and a token.
        assert (cli.tokens, cli.turns) == (15, 1)
        ledger = runtime.read_ledger(proxy, tmp_path)
        require_readable_ledger(ledger)
        assert runtime.proxy_usage(ledger, cli).tokens == 15
    assert (tmp_path / "tool-ran").read_text() == "yes"


SEND = """import http.client,json,sys,urllib.request,urllib.error
outcomes=[]
for path,headers,data in json.loads(sys.argv[1]):
 request=urllib.request.Request('http://eval-proxy:8080'+path,data.encode(),headers)
 try: urllib.request.urlopen(request).read();outcomes.append([200,None,None])
 except urllib.error.HTTPError as error:
  try: document=json.loads(error.read() or b'{}').get('error',{})
  except json.JSONDecodeError:
   outcomes.append([error.code,'invalid_provider_error',None]);continue
  outcomes.append([error.code,document.get('code'),document.get('field')])
 except http.client.IncompleteRead:
  outcomes.append([0,'incomplete_provider_response',None])
 except OSError: outcomes.append([0,None,None])
print(json.dumps(outcomes))
"""
RESULT = json.dumps(
    dict(type="result", usage=dict(input_tokens=1, output_tokens=1), num_turns=1)
)
INVALID = None
Outcome = list[object]


def require_readable_ledger(ledger: Ledger) -> None:
    if ledger.tokens is None:
        raise RuntimeError("proxy ledger unreadable")


def assert_policy_outcome(actual: Outcome, expected: Outcome) -> None:
    assert actual[0] != 0, "proxy never answered the request"
    assert actual[2] != "internal", "proxy failed inside the policy"
    assert actual[0] not in range(500, 600), "provider or proxy error"
    assert actual == expected, "wrong proxy policy outcome"


def send(agent: str, requests: list[dict[str, object]]) -> list[str]:
    """Agent argv that sends each request in turn and prints the outcomes."""
    path = "/v1/" + ("messages" if agent == "claude" else "responses")
    plan = []
    for request in requests:
        fields = dict(request)
        suffix = fields.pop("suffix", "")
        headers = fields.pop("headers", {})
        raw = fields.pop("raw", None)
        data = raw if isinstance(raw, str) else json.dumps(body(agent, **fields))
        plan.append([f"{path}{suffix}", headers, data])
    return ["python", "-c", SEND, json.dumps(plan)]


def through_proxy(
    tmp_path: Path, image: str, agent: str, requests: list[dict[str, object]]
) -> tuple[list[Outcome], Ledger, list[dict[str, object]]]:
    """Send requests from the agent container and return outcomes and the ledger."""
    from agent_evals.provider import provider_requests

    from metrics_book.agent_evals import docker as runtime
    from metrics_book.agent_evals.process import KEY_NAMES

    with runtime.containers(
        image, tmp_path, agent, send(agent, requests), {KEY_NAMES[agent]: "synthetic"}
    ) as (name, proxy):
        result = runtime.run_agent(name, tmp_path)
        ledger = runtime.read_ledger(proxy, tmp_path)
        require_readable_ledger(ledger)
        forwarded = provider_requests(proxy, tmp_path)
    assert result.returncode == 0, result.stdout
    outcomes: list[Outcome] = json.loads(result.stdout.splitlines()[-1])
    return outcomes, ledger, forwarded


@pytest.mark.parametrize(
    "agent,mode,tokens,errors",
    [
        # Advisor and compaction runs bill only in usage.iterations: 17 + 154 + 56.
        ("claude", "iterations", 2 * 227, 0),
        ("claude", "server-tool", INVALID, 0),
        ("claude", "iteration-server-tool", INVALID, 0),
        ("claude", "bad-iteration", INVALID, 0),
        ("claude", "priority-tier", INVALID, 0),
        ("claude", "stream-error", INVALID, 0),
        ("claude", "late-usage", INVALID, 0),
        ("claude", "partial", INVALID, 0),
        ("claude", "oversized-event", INVALID, 0),
        ("claude", "bad-counter", INVALID, 0),
        ("claude", "oversized-counter", INVALID, 0),
        ("claude", "above-request-limit", INVALID, 0),
        ("claude", "error-400", 0, 2),
        ("claude", "error-503", 0, 2),
        ("claude", "error-429", 0, 2),
        ("claude", "error-500", 0, 2),
        ("claude", "error-529", 0, 2),
        ("claude", "error-402", INVALID, 0),
        ("claude", "error-503-stream", INVALID, 0),
        ("claude", "error-503-oversized", INVALID, 0),
        ("claude", "error-400-torn", INVALID, 0),
        ("claude", "error-400-usage", INVALID, 0),
        ("claude", "reset", INVALID, 0),
        ("claude", "close", INVALID, 0),
        ("codex", "hosted-output", INVALID, 0),
        ("codex", "priority-tier", INVALID, 0),
        ("codex", "stream-error", INVALID, 0),
        ("codex", "partial", INVALID, 0),
        ("codex", "late-usage", INVALID, 0),
        ("codex", "error-400", INVALID, 0),
        ("claude", "other-model", INVALID, 0),
        ("claude", "json-other-model", INVALID, 0),
        ("codex", "other-model", INVALID, 0),
        ("codex", "json-no-model", INVALID, 0),
        ("codex", "incomplete", 10, 0),
        ("codex", "incomplete-no-usage", INVALID, 0),
        ("codex", "hosted-item", INVALID, 0),
    ],
)
def test_proxy_ledger_counts_or_voids(
    tmp_path: Path,
    eval_image: str,
    stub_provider: None,
    agent: str,
    mode: str,
    tokens: int | None,
    errors: int,
) -> None:
    outcomes, ledger, forwarded = through_proxy(
        tmp_path, eval_image, agent, [dict(mode=mode), dict(mode=mode)]
    )
    if mode != "close":
        assert all(outcome[0] != 0 for outcome in outcomes), "proxy never answered"
    if mode.startswith("error-"):
        assert outcomes[0][0] == int(mode.split("-")[1]), "provider or proxy error"
    elif mode not in ("reset", "close"):
        assert outcomes[0] == [200, None, None], "provider or proxy error"
    assert ledger.pending == 0
    assert ledger.provider_errors == errors
    if mode == "error-400-torn":
        assert outcomes[0] == [400, "invalid_provider_error", None]
    if mode == "close":
        assert outcomes[0] == [0, "incomplete_provider_response", None]
    if tokens is INVALID:
        assert not ledger.valid, outcomes
        # An invalid ledger ends the run: the next request never reaches the API.
        assert len(forwarded) <= 1, "proxy forwarded a refused request"
        assert_policy_outcome(outcomes[1], [403, "eval_ledger_invalid", "ledger"])
        assert outcomes[1][:2] == [403, "eval_ledger_invalid"], outcomes
    else:
        assert ledger.valid and ledger.tokens == tokens, outcomes


def test_proxy_keeps_a_request_above_the_limit_as_a_lower_bound(
    tmp_path: Path, eval_image: str, stub_provider: None
) -> None:
    outcomes, ledger, _ = through_proxy(
        tmp_path, eval_image, "claude", [dict(mode="above-request-limit")]
    )
    assert outcomes == [[200, None, None]]
    # 100,000,000 input, 2 output, 5 cache read and 7 cache creation tokens.
    assert not ledger.valid and ledger.tokens == 100_000_014


def test_proxy_does_not_meter_token_counting(
    tmp_path: Path, eval_image: str, stub_provider: None
) -> None:
    outcomes, ledger, forwarded = through_proxy(
        tmp_path,
        eval_image,
        "claude",
        [dict(suffix="/count_tokens", max_tokens=...), dict(mode="json")],
    )
    assert outcomes[0] != [403, "eval_request_refused", "max_tokens"], (
        "proxy required an output limit for token counting"
    )
    assert outcomes[0] == [200, None, None], "provider or proxy error"
    assert ledger.tokens == 17, "provider usage missing"
    assert outcomes[1][:2] != [403, "eval_ledger_invalid"], (
        "proxy refused an allowed request"
    )
    assert_policy_outcome(outcomes[1], [200, None, None])
    assert outcomes == [[200, None, None]] * 2
    assert ledger.valid and ledger.tokens == 17
    assert len(forwarded) == 2, "proxy did not forward both requests"
    path = forwarded[0]["path"]
    assert isinstance(path, str)
    assert path.endswith("/count_tokens")


NAMESPACE = dict(type="namespace", tools=[dict(type="function", name="f")])
# Betas that bill more per token or turn on billed tools, and one beside an allowed one.
REFUSED_BETAS = [
    "context-1m-2025-08-07",
    "code-execution-2025-08-25",
    "files-api-2025-04-14",
    "mcp-client-2025-11-20",
    "skills-2025-10-02",
    "web-fetch-2025-09-10",
    "claude-code-20250219,context-1m-2025-08-07",
    "compact-2026-01-12",
    "compact-2026-09-04",
    "claude-code-20250219,compact-2026-01-12",
    "claude-code-20250219,fallback-credit-2026-06-01",
]
ALLOWED_BETAS = ",".join(
    [
        "claude-code-20250219",
        "context-management-2025-06-27",
        "effort-2025-11-24",
        "interleaved-thinking-2025-05-14",
        "per-turn-control-2026-07-01",
        "thinking-token-count-2026-05-13",
    ]
)
CONTEXT_SHAPES: list[object] = [
    None,
    False,
    0,
    {},
    [],
    "compaction",
    dict(type="compact_20260112"),
    dict(type="compaction"),
    dict(compaction={}),
    [[dict(type="compaction")]],
    dict(edits=[dict(type="\u200bcompaction")]),
    dict(edits=[dict(type="summarize_20270101")]),
    dict(edits=None),
    dict(edits=[{}]),
    dict(edits=[None]),
    dict(edits=[[]]),
    dict(edits=[dict(type=7)]),
    dict(edits=[dict(type="clear_thinking_20251015")], compaction=dict(trigger=1)),
    dict(edits=[dict(type="clear_thinking_20251015", compact=dict(x=1))]),
    json.loads(
        '{"edits":[{"type":"clear_thinking_20251015",'
        '"__proto__":{"type":"compact_20260112"}}]}'
    ),
]


@pytest.mark.parametrize("agent", ["claude", "codex"])
@pytest.mark.parametrize(
    "context",
    [
        *CONTEXT_SHAPES,
        dict(edits=[]),
        dict(
            edits=[
                dict(type="clear_tool_uses_20250919"),
                dict(type="clear_thinking_20251015"),
            ]
        ),
        dict(edits=[dict(type="clear_thinking_20251015", keep="all")]),
        dict(
            edits=[
                dict(
                    type="clear_tool_uses_20250919",
                    trigger=dict(type="input_tokens", value=100000),
                    keep=dict(type="tool_uses", value=3),
                )
            ]
        ),
    ],
)
def test_proxy_context_policy(agent: str, context: object) -> None:
    # Run the production policy and constants without starting its listeners.
    source = Path(os.environ.get("MB_TEST_EVAL_PROXY") or PROXY).read_text()
    script = source.split("const ledger =")[0]
    script += source[
        source.index("const hostedTool =") : source.index("const refuse =")
    ]
    arguments = json.dumps(
        [dict(headers={}), body(agent, context_management=context), True]
    )
    script += (
        "console.log(JSON.stringify(policyViolation(...JSON.parse(process.argv[1]))));"
    )
    result = subprocess.run(
        ["node", "--input-type=module", "-e", script, arguments],
        env={
            "PATH": os.environ["PATH"],
            "MB_EVAL_MODEL": MODELS[agent],
            "MB_EVAL_TOKEN_CAP": "1000000",
            KEY_NAMES[agent]: "synthetic",
        },
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )
    assert result.returncode == 0, result.stderr
    allowed = agent == "claude" and context not in CONTEXT_SHAPES
    if not allowed:
        assert json.loads(result.stdout) is not None, "proxy accepted refused context"
    assert json.loads(result.stdout) == (None if allowed else "context_management")


@pytest.mark.parametrize(
    "mode,status,field,error",
    [
        ("null", 403, "body", ""),
        ("missing-type", 400, "internal", "TypeError"),
        ("reference", 400, "internal", "ReferenceError"),
        ("parse", 400, "body", ""),
        ("deep", 400, "body", ""),
    ],
)
def test_proxy_policy_exception_is_distinct(
    tmp_path: Path, mode: str, status: int, field: str, error: str
) -> None:
    from agent_evals.proxy_mutants import MUTANTS, mutate

    source = Path(os.environ.get("MB_TEST_EVAL_PROXY") or PROXY).read_text()
    if mode == "missing-type":
        source = mutate(
            source, next(m[1] for m in MUTANTS if m[0] == "non-object body forwarded")
        )
    if mode == "reference":
        source = mutate(
            source,
            [
                (
                    "const context = body.context_management;",
                    "throw new ReferenceError('request content');",
                )
            ],
        )
    # Both production listeners use private ephemeral loopback ports in this child.
    source = mutate(
        source,
        [
            ("net\n", "const usageServer = net\n"),
            ('.listen("/tmp/usage.sock");', '.listen(0, "127.0.0.1");'),
        ],
    )
    raw = "{invalid" if mode == "parse" else "null"
    if mode == "reference":
        raw = json.dumps(body("claude"))
    if mode == "deep":
        raw = (
            json.dumps(body("claude"))[:-1]
            + ',"metadata":'
            + "[" * 20000
            + "0"
            + "]" * 20000
            + "}"
        )
    source = mutate(
        source,
        [
            (
                '.listen(8080, "0.0.0.0");',
                """.listen(0, "127.0.0.1", function () {
  const server = this;
  const request = http.request({host: "127.0.0.1", port: server.address().port,
    path: "/v1/messages", method: "POST", headers: {host: "eval-proxy:8080"}},
    response => {
      let data = "";
      response.on("data", chunk => data += chunk);
      response.on("end", () => {
        console.log(JSON.stringify([response.statusCode, JSON.parse(data)]));
        server.close(); usageServer.close();
      });
    });
  request.end("""
                + json.dumps(raw)
                + """);
});""",
            )
        ],
    )
    script = tmp_path / "policy.mjs"
    script.write_text(source)
    result = subprocess.run(
        ["node", str(script)],
        capture_output=True,
        text=True,
        check=False,
        timeout=30,
        env={
            "PATH": os.environ["PATH"],
            KEY_NAMES["claude"]: "synthetic",
            "MB_EVAL_MODEL": MODELS["claude"],
            "MB_EVAL_TOKEN_CAP": "1000000",
            "MB_EVAL_AGENT_ADDRESS": "127.0.0.1",
        },
    )
    assert result.returncode == 0, result.stderr
    received, document = json.loads(result.stdout)
    assert received == status
    assert document["error"]["code"] == "eval_request_refused"
    assert document["error"]["field"] == field
    assert result.stderr == (error + "\n" if error else "")


@pytest.mark.parametrize(
    "agent,fields,field",
    [
        (
            "claude",
            dict(headers={"anthropic-beta": "advisor-tool-2026-03-01"}),
            "anthropic-beta",
        ),
        ("claude", dict(tools=[dict(type="advisor_20260301", name="a")]), "tools"),
        ("claude", dict(tools=[dict(type="web_search_20250305", name="w")]), "tools"),
        ("claude", dict(model="claude-other"), "model"),
        ("claude", dict(service_tier="priority"), "service_tier"),
        ("claude", dict(max_tokens=None), "max_tokens"),
        ("codex", dict(tools=[dict(type="web_search")]), "tools"),
        ("codex", dict(service_tier="priority"), "service_tier"),
        ("codex", dict(model="gpt-other"), "model"),
        ("claude", dict(max_tokens=...), "max_tokens"),
        (
            "codex",
            dict(tools=[dict(type="namespace", tools=[dict(type="web_search")])]),
            "tools",
        ),
        ("codex", dict(tools=[dict(type="namespace", tools=[NAMESPACE])]), "tools"),
        (
            "codex",
            dict(
                input=[dict(type="additional_tools", tools=[dict(type="web_search")])]
            ),
            "tools",
        ),
        *[
            pytest.param("claude", {option: value}, option, id=f"claude-{option}")
            for option, value in [
                ("container", "container_1"),
                ("inference_geo", "us"),
                ("mcp_servers", []),
                ("speed", "fast"),
            ]
        ],
        *[
            pytest.param("codex", {option: value}, option, id=f"codex-{option}")
            for option, value in [
                ("background", True),
                ("conversation", "conv_1"),
                ("prompt", dict(id="pmpt_1")),
            ]
        ],
        *[
            pytest.param(
                "claude",
                dict(headers={"anthropic-beta": beta}),
                "anthropic-beta",
                id=f"claude-beta-{beta}",
            )
            for beta in REFUSED_BETAS
        ],
        *[
            pytest.param(
                "claude",
                dict(
                    context_management=dict(
                        edits=[dict(type="clear_thinking_20251015"), dict(type=edit)]
                    ),
                    headers={"anthropic-beta": beta},
                ),
                "context_management",
                id=f"claude-{edit}-{label}",
            )
            for edit in ("compact_20260112", "compact", "compact_future")
            for label, beta in (("no-beta", ""), ("allowed-betas", ALLOWED_BETAS))
        ],
        pytest.param(
            "codex",
            dict(context_management=[dict(type="compaction", compact_threshold=1000)]),
            "context_management",
            id="codex-compaction",
        ),
        *[
            pytest.param(
                agent,
                dict(context_management=context),
                "context_management",
                id=f"{agent}-context-shape-{index}",
            )
            for agent in ("claude", "codex")
            for index, context in enumerate(CONTEXT_SHAPES)
        ],
        *[
            pytest.param(
                agent,
                dict(
                    context_management=(
                        dict(edits=[dict(type=edit)])
                        if agent == "claude"
                        else [dict(type=edit)]
                    )
                ),
                "context_management",
                id=f"{agent}-compaction-{label}",
            )
            for agent in ("claude", "codex")
            for label, edit in (("trimmed", " compact_future "), ("case", "CoMpAcT"))
        ],
        pytest.param(
            "claude", dict(max_tokens=128_001), "max_tokens", id="claude-128001"
        ),
        pytest.param("claude", dict(max_tokens=0), "max_tokens", id="claude-0"),
        pytest.param(
            "codex",
            dict(max_output_tokens=128_001),
            "max_output_tokens",
            id="codex-128001",
        ),
        *[
            pytest.param(
                "codex",
                dict(max_output_tokens=value),
                "max_output_tokens",
                id=f"codex-{label}",
            )
            for label, value in (
                ("null", None),
                ("0", 0),
                ("string", "1000"),
                ("fraction", 1.5),
            )
        ],
        pytest.param(
            "claude",
            dict(headers={"content-encoding": "gzip"}),
            "content-encoding",
            id="claude-content-encoding",
        ),
        *[
            pytest.param("claude", dict(raw=raw), "body", id=f"claude-body-{raw}")
            for raw in ("[]", "null", '"text"')
        ],
    ],
)
def test_proxy_refuses_billed_options_before_the_provider(
    tmp_path: Path,
    eval_image: str,
    stub_provider: None,
    agent: str,
    fields: dict[str, object],
    field: str,
) -> None:
    outcomes, ledger, forwarded = through_proxy(
        tmp_path, eval_image, agent, [dict(mode="json") | fields]
    )
    assert forwarded == [], "proxy forwarded a refused request"
    assert_policy_outcome(outcomes[0], [403, "eval_request_refused", field])
    assert outcomes == [[403, "eval_request_refused", field]]
    assert forwarded == []
    assert ledger.valid and ledger.tokens == 0


@pytest.mark.parametrize(
    "mode,response_model,valid",
    [
        pytest.param("compact", ..., True, id="documented"),
        pytest.param("compact", MODELS["codex"], True, id="exact"),
        pytest.param("compact", MODELS["codex"] + "-2026-01-01", True, id="dated"),
        pytest.param("compact", MODELS["codex"] + "-mini", False, id="other"),
        pytest.param("compact", None, False, id="null"),
        pytest.param("compact-no-usage", ..., False, id="no-usage"),
    ],
)
def test_proxy_counts_openai_compact_response(
    tmp_path: Path,
    eval_image: str,
    stub_provider: None,
    mode: str,
    response_model: object,
    valid: bool,
) -> None:
    request = dict(suffix="/compact", mode=mode, response_model=response_model)
    outcomes, ledger, forwarded = through_proxy(
        tmp_path, eval_image, "codex", [request, request]
    )
    assert outcomes[0] == [200, None, None]
    assert forwarded[0]["path"] == "/v1/responses/compact"
    keys = forwarded[0]["keys"]
    assert isinstance(keys, list) and "max_output_tokens" not in keys
    assert ledger.pending == 0 and ledger.valid is valid
    if valid:
        assert outcomes[1] == [200, None, None]
        assert ledger.tokens == 1154 and len(forwarded) == 2
    else:
        assert outcomes[1] == [403, "eval_ledger_invalid", "ledger"]
        assert len(forwarded) == 1


@pytest.mark.parametrize("output_limit", [None, 1024, 128_000])
def test_proxy_bounds_openai_output_before_forwarding(
    tmp_path: Path,
    eval_image: str,
    stub_provider: None,
    output_limit: int | None,
) -> None:
    outcomes, ledger, forwarded = through_proxy(
        tmp_path,
        eval_image,
        "codex",
        [
            dict(
                mode="json",
                max_output_tokens=... if output_limit is None else output_limit,
            )
        ],
    )
    assert outcomes == [[200, None, None]]
    fields = forwarded[0]["fields"]
    assert isinstance(fields, dict)
    assert "max_output_tokens" in fields
    assert fields["max_output_tokens"] == (
        128_000 if output_limit is None else output_limit
    )
    assert ledger.valid and ledger.tokens == 5 and ledger.pending == 0


@pytest.mark.parametrize("mode", ["json", "stream"])
@pytest.mark.parametrize(
    "suffix,valid",
    [
        pytest.param("", True, id="exact"),
        pytest.param("-2026-11-19", True, id="dated"),
        pytest.param("-mini", False, id="other"),
        pytest.param("-2026-11-19-mini", False, id="extended"),
        pytest.param("-2026-1-19", False, id="short"),
        pytest.param("-2026-aa-19", False, id="non-numeric"),
        pytest.param("-2026-11-19\n", False, id="newline"),
    ],
)
def test_proxy_checks_openai_response_model(
    tmp_path: Path,
    eval_image: str,
    stub_provider: None,
    mode: str,
    suffix: str,
    valid: bool,
) -> None:
    request: dict[str, object] = dict(
        mode=mode, response_model=MODELS["codex"] + suffix
    )
    outcomes, ledger, forwarded = through_proxy(
        tmp_path, eval_image, "codex", [request, request]
    )
    assert outcomes[0] == [200, None, None]
    assert ledger.pending == 0 and ledger.valid is valid
    if valid:
        assert outcomes[1] == [200, None, None]
        assert ledger.tokens == 10 and len(forwarded) == 2
    else:
        assert outcomes[1] == [403, "eval_ledger_invalid", "ledger"]
        assert len(forwarded) == 1


@pytest.mark.parametrize("mode", ["json", "stream"])
@pytest.mark.parametrize(
    "agent,response_model",
    [
        pytest.param("codex", "gpt-6.1-max-2026-01-01", id="different-model"),
        pytest.param("claude", MODELS["claude"] + "-2026-01-01", id="anthropic"),
    ],
)
def test_proxy_refuses_dated_response_from_another_model_or_provider(
    tmp_path: Path,
    eval_image: str,
    stub_provider: None,
    mode: str,
    agent: str,
    response_model: str,
) -> None:
    request: dict[str, object] = dict(mode=mode, response_model=response_model)
    outcomes, ledger, forwarded = through_proxy(
        tmp_path, eval_image, agent, [request, request]
    )
    assert len(forwarded) <= 1, "proxy forwarded a refused request"
    assert_policy_outcome(outcomes[1], [403, "eval_ledger_invalid", "ledger"])
    assert outcomes == [[200, None, None], [403, "eval_ledger_invalid", "ledger"]]
    assert ledger.pending == 0 and not ledger.valid
    assert len(forwarded) == 1


@pytest.mark.parametrize("agent", ["claude", "codex"])
def test_proxy_forwards_the_body_it_checked(
    tmp_path: Path, eval_image: str, stub_provider: None, agent: str
) -> None:
    # JSON.parse keeps the last of two keys; a provider might keep the first.
    checked = json.dumps(body(agent, mode="json"))
    raw = '{"model":"stub-other",' + checked[1:]
    outcomes, ledger, forwarded = through_proxy(
        tmp_path, eval_image, agent, [dict(raw=raw)]
    )
    assert outcomes == [[200, None, None]]
    assert forwarded[0]["duplicates"] == []
    fields = forwarded[0]["fields"]
    assert isinstance(fields, dict) and fields["model"] == MODELS[agent]
    assert ledger.valid


def test_proxy_allows_context_clearing_without_compaction(
    tmp_path: Path, eval_image: str, stub_provider: None
) -> None:
    outcomes, ledger, forwarded = through_proxy(
        tmp_path,
        eval_image,
        "claude",
        [
            dict(
                mode="json",
                context_management=dict(edits=[dict(type="clear_thinking_20251015")]),
                headers={"anthropic-beta": ALLOWED_BETAS},
            )
        ],
    )
    assert outcomes[0][:2] != [403, "eval_request_refused"], (
        "proxy refused an allowed request"
    )
    assert_policy_outcome(outcomes[0], [200, None, None])
    assert outcomes == [[200, None, None]]
    assert len(forwarded) == 1 and forwarded[0]["beta"] == ALLOWED_BETAS
    keys = forwarded[0]["keys"]
    assert isinstance(keys, list) and "context_management" in keys
    assert ledger.valid and ledger.tokens == 17 and ledger.refused == {}


def test_proxy_forwards_the_betas_claude_code_sends(
    tmp_path: Path, eval_image: str, stub_provider: None
) -> None:
    outcomes, ledger, forwarded = through_proxy(
        tmp_path,
        eval_image,
        "claude",
        [dict(mode="json", headers={"anthropic-beta": ALLOWED_BETAS})],
    )
    assert outcomes == [[200, None, None]]
    assert forwarded[0]["beta"] == ALLOWED_BETAS
    assert ledger.valid and ledger.tokens == 17


def test_proxy_admits_function_tools_in_a_namespace(
    tmp_path: Path, eval_image: str, stub_provider: None
) -> None:
    outcomes, ledger, forwarded = through_proxy(
        tmp_path, eval_image, "codex", [dict(mode="json", tools=[NAMESPACE])]
    )
    assert outcomes[0][:2] != [403, "eval_request_refused"], (
        "proxy refused an allowed request"
    )
    assert_policy_outcome(outcomes[0], [200, None, None])
    assert outcomes == [[200, None, None]]
    assert forwarded[0]["tools"] == [dict(type="namespace", name=None)]
    assert ledger.valid and ledger.tokens == 5


DEEP = """import json,sys
def deep(field,depth=20000): return ('{"model":'+json.dumps(sys.argv[1])+',"'+field
 +'":'+'[{"type":"namespace","tools":'*depth+'[{"type":"function","name":"f"}]'
 +'}]'*depth+'}')
plan=[deep('tools'),deep('metadata'),sys.argv[2]]
sys.argv[1:]=[json.dumps([['/v1/responses',{},data] for data in plan])]
"""


def test_proxy_refuses_deep_namespaces_and_keeps_serving(
    tmp_path: Path, eval_image: str, stub_provider: None
) -> None:
    from agent_evals.provider import provider_requests

    from metrics_book.agent_evals import docker as runtime
    from metrics_book.agent_evals.process import KEY_NAMES

    # 620 KB of nesting once overflowed the proxy's stack and ended the run.
    fine = json.dumps(body("codex", mode="json"))
    with runtime.containers(
        eval_image,
        tmp_path,
        "codex",
        ["python", "-c", DEEP + SEND, MODELS["codex"], fine],
        {KEY_NAMES["codex"]: "synthetic"},
    ) as (name, proxy):
        result = runtime.run_agent(name, tmp_path)
        ledger = runtime.read_ledger(proxy, tmp_path)
        forwarded = provider_requests(proxy, tmp_path)
    assert result.returncode == 0, result.stdout
    outcomes = json.loads(result.stdout.splitlines()[-1])
    # Tools nest one namespace deep; any other field too deep to re-encode is a 400.
    assert_policy_outcome(outcomes[0], [403, "eval_request_refused", "tools"])
    # A proxy that never started fails on the first outcome instead.
    assert outcomes[1][0] != 0, "proxy stopped on a deep body"
    assert_policy_outcome(outcomes[1], [400, "eval_request_refused", "body"])
    # Only after the outcomes: a deep body that ends the proxy leaves no ledger.
    require_readable_ledger(ledger)
    assert outcomes == [
        [403, "eval_request_refused", "tools"],
        [400, "eval_request_refused", "body"],
        [200, None, None],
    ]
    assert len(forwarded) == 1
    assert ledger.valid and ledger.tokens == 5


def test_unreadable_ledger_says_why(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    from metrics_book.agent_evals import docker as runtime

    def gone(*_: object, **__: object) -> subprocess.CompletedProcess[str]:
        raise runtime.EvalInfrastructureError("No such container: probe-proxy")

    monkeypatch.setattr(runtime, "setup_command", gone)
    assert runtime.read_ledger("probe-proxy", tmp_path) == Ledger()
    error = capsys.readouterr().err
    assert "eval proxy ledger unreadable: EvalInfrastructureError: No such" in error


BIG = """import json,sys
big=json.loads(sys.argv[1]);big['padding']='x'*(33*1024*1024)
sys.argv[1:]=[json.dumps([['/v1/messages',{},json.dumps(big)]])]
"""


def test_proxy_refuses_a_body_over_32_mib(
    tmp_path: Path, eval_image: str, stub_provider: None
) -> None:
    from agent_evals.provider import provider_requests

    from metrics_book.agent_evals import docker as runtime
    from metrics_book.agent_evals.process import KEY_NAMES

    fine = json.dumps(body("claude", mode="json"))
    with runtime.containers(
        eval_image,
        tmp_path,
        "claude",
        ["python", "-c", BIG + SEND, fine],
        {KEY_NAMES["claude"]: "synthetic"},
    ) as (name, proxy):
        result = runtime.run_agent(name, tmp_path)
        ledger = runtime.read_ledger(proxy, tmp_path)
        require_readable_ledger(ledger)
        forwarded = provider_requests(proxy, tmp_path)
    assert result.returncode == 0, result.stdout
    outcomes = json.loads(result.stdout.splitlines()[-1])
    assert_policy_outcome(outcomes[0], [413, "eval_request_refused", "body"])
    assert outcomes == [[413, "eval_request_refused", "body"]]
    assert forwarded == []
    assert ledger.valid and ledger.tokens == 0


PROXY = Path(__file__).resolve().parents[4] / "stack/agent_evals/proxy.mjs"
# Any listen ends the proxy at once, so a start past the checks shows on stderr.
NO_LISTEN = (
    "data:text/javascript,import net from 'node:net';"
    "net.Server.prototype.listen=()=>{throw new Error('listen blocked')}"
)


@pytest.mark.parametrize(
    "cap,refusal",
    [
        (None, "eval proxy token cap missing or invalid"),
        ("", "eval proxy token cap missing or invalid"),
        ("0", "eval proxy token cap missing or invalid"),
        ("01", "eval proxy token cap missing or invalid"),
        ("1e6", "eval proxy token cap missing or invalid"),
        ("-5", "eval proxy token cap missing or invalid"),
        ("1000000001", "eval proxy token cap above 1000000000"),
        ("1000000000", "listen blocked"),
    ],
    ids=["unset", "empty", "0", "01", "1e6", "-5", "1000000001", "1000000000"],
)
def test_proxy_refuses_to_start_without_a_valid_token_cap(
    tmp_path: Path, cap: str | None, refusal: str
) -> None:
    import os

    environment = dict(
        PATH=os.environ["PATH"],
        MB_EVAL_ANTHROPIC_API_KEY="synthetic",
        MB_EVAL_MODEL=MODELS["claude"],
    )
    if cap is not None:
        environment["MB_EVAL_TOKEN_CAP"] = cap
    proxy = os.environ.get("MB_TEST_EVAL_PROXY") or str(PROXY)
    started = subprocess.run(
        ["node", "--import", NO_LISTEN, proxy],
        cwd=tmp_path,
        env=environment,
        capture_output=True,
        text=True,
        timeout=120,
        check=False,
    )
    assert started.returncode != 0
    if refusal != "listen blocked":
        assert "Error: listen blocked" not in started.stderr, (
            "proxy reached listeners with an invalid cap"
        )
    assert f"Error: {refusal}" in started.stderr


def test_proxy_stops_at_the_token_cap(
    tmp_path: Path,
    eval_image: str,
    stub_provider: None,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("MB_EVAL_TOKEN_CAP", "20")
    outcomes, ledger, forwarded = through_proxy(
        tmp_path, eval_image, "claude", [dict(mode="json")] * 3
    )
    assert outcomes[:2] == [[200, None, None]] * 2, "provider or proxy error"
    assert_policy_outcome(outcomes[2], [403, "eval_token_cap", "tokens"])
    assert outcomes == [
        [200, None, None],
        [200, None, None],
        [403, "eval_token_cap", "tokens"],
    ]
    assert len(forwarded) == 2
    assert ledger.tokens == 34 and ledger.cap_reached


def test_proxy_clears_the_last_refusal_on_an_admitted_request(
    tmp_path: Path, eval_image: str, stub_provider: None
) -> None:
    outcomes, ledger, _ = through_proxy(
        tmp_path, eval_image, "claude", [dict(model="other"), dict(mode="json")]
    )
    assert outcomes == [[403, "eval_request_refused", "model"], [200, None, None]]
    assert ledger.refused == {"eval_request_refused": 1}
    assert ledger.last_refusal is None


@pytest.mark.parametrize(
    "refused,last,reached",
    [
        ({"eval_token_cap": 1}, None, True),
        ({"eval_token_cap_reserved": 3}, "eval_token_cap_reserved", True),
        ({"eval_token_cap_reserved": 3}, None, False),
        ({"eval_token_cap_reserved": 1}, "eval_too_many_requests", False),
    ],
)
def test_cap_is_reached_when_a_cap_refusal_ends_the_run(
    refused: dict[str, int], last: str | None, reached: bool
) -> None:
    ledger = Ledger(10, valid=True, refused=refused, last_refusal=last)
    assert ledger.cap_reached is reached


def test_open_request_reserves_the_cap_and_voids_a_sealed_ledger(
    tmp_path: Path, eval_image: str, stub_provider: None
) -> None:
    import time
    from concurrent.futures import ThreadPoolExecutor

    from agent_evals.provider import provider_requests

    from metrics_book.agent_evals import docker as runtime
    from metrics_book.agent_evals.process import KEY_NAMES

    # Remove the containers before joining the held agent's attach thread.
    with (
        ThreadPoolExecutor() as pool,
        runtime.containers(
            eval_image,
            tmp_path,
            "claude",
            send("claude", [dict(mode="hold")]),
            {KEY_NAMES["claude"]: "synthetic"},
        ) as (name, proxy),
    ):
        pool.submit(runtime.run_agent, name, tmp_path, timeout=120)
        deadline = time.monotonic() + 120
        while runtime.setup_command(
            ["docker", "exec", proxy, "test", "-f", "/tmp/provider-ready"],
            tmp_path,
            check=False,
        ).returncode:
            assert time.monotonic() < deadline, "provider never received the request"
            time.sleep(0.05)
        second = runtime.setup_command(
            ["docker", "exec", name, *send("claude", [dict(mode="json")])], tmp_path
        )
        assert len(provider_requests(proxy, tmp_path)) <= 1, (
            "proxy forwarded a refused request"
        )
        assert_policy_outcome(
            json.loads(second.stdout)[0], [429, "eval_token_cap_reserved", "tokens"]
        )
        assert json.loads(second.stdout) == [[429, "eval_token_cap_reserved", "tokens"]]
        ledger = runtime.read_ledger(proxy, tmp_path)
        require_readable_ledger(ledger)
        assert ledger.pending == 1
        # No admitted request followed the reservation refusal: the cap ended the run.
        assert ledger.last_refusal == "eval_token_cap_reserved"
        assert ledger.cap_reached
        with pytest.raises(ValueError, match="incomplete"):
            runtime.proxy_usage(ledger, usage("claude", RESULT))


def wait_in_proxy(proxy: str, tree: Path, condition: str) -> None:
    """Wait until a shell condition holds in the proxy container."""
    import time

    from metrics_book.agent_evals import docker as runtime

    deadline = time.monotonic() + 120
    while runtime.setup_command(
        ["docker", "exec", proxy, "sh", "-c", condition], tree, check=False
    ).returncode:
        assert time.monotonic() < deadline, f"never true in the proxy: {condition}"
        time.sleep(0.05)


ABANDON = """import http.client,sys
connection=http.client.HTTPConnection('eval-proxy:8080')
connection.request('POST','/v1/messages',sys.argv[1],{'content-type':'application/json'})
response=connection.getresponse()
assert response.status==200 and response.read(1)
connection.close()
"""


def test_proxy_voids_a_request_the_agent_abandons(
    tmp_path: Path, eval_image: str, stub_provider: None
) -> None:
    from metrics_book.agent_evals import docker as runtime
    from metrics_book.agent_evals.process import KEY_NAMES

    request = json.dumps(body("claude", mode="abandoned"))
    with runtime.containers(
        eval_image,
        tmp_path,
        "claude",
        ["python", "-c", ABANDON, request],
        {KEY_NAMES["claude"]: "synthetic"},
    ) as (name, proxy):
        result = runtime.run_agent(name, tmp_path, timeout=120)
        assert result.returncode == 0, result.stdout
        # The stub sees the drop only after the proxy settled the request.
        wait_in_proxy(proxy, tmp_path, "test -f /tmp/provider-dropped")
        ledger = runtime.read_ledger(proxy, tmp_path)
        require_readable_ledger(ledger)
    assert ledger.pending == 0
    assert not ledger.valid and ledger.tokens == 0


HOLD = """import sys,threading,urllib.request
def hold(): urllib.request.urlopen(urllib.request.Request(
 'http://eval-proxy:8080/v1/messages',sys.argv[1].encode())).read()
threads=[threading.Thread(target=hold) for _ in range(4)]
[thread.start() for thread in threads];[thread.join() for thread in threads]
"""


def test_proxy_limits_open_requests(
    tmp_path: Path,
    eval_image: str,
    stub_provider: None,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from concurrent.futures import ThreadPoolExecutor

    from agent_evals.provider import provider_requests

    from metrics_book.agent_evals import docker as runtime
    from metrics_book.agent_evals.process import KEY_NAMES

    # High enough that reserving for three open requests admits a fourth.
    monkeypatch.setenv("MB_EVAL_TOKEN_CAP", "1000000000")
    request = json.dumps(body("claude", mode="hold"))
    # The pool exits after the containers, so their removal ends the held agent.
    with (
        ThreadPoolExecutor() as pool,
        runtime.containers(
            eval_image,
            tmp_path,
            "claude",
            ["python", "-c", HOLD, request],
            {KEY_NAMES["claude"]: "synthetic"},
        ) as (name, proxy),
    ):
        pool.submit(runtime.run_agent, name, tmp_path, timeout=120)
        wait_in_proxy(
            proxy, tmp_path, "test $(wc -l < /tmp/provider-requests.jsonl) -ge 4"
        )
        fifth = runtime.setup_command(
            ["docker", "exec", name, *send("claude", [dict(mode="json")])], tmp_path
        )
        assert len(provider_requests(proxy, tmp_path)) <= 4, (
            "proxy forwarded a refused request"
        )
        assert_policy_outcome(
            json.loads(fifth.stdout)[0], [429, "eval_too_many_requests", "requests"]
        )
        assert json.loads(fifth.stdout) == [[429, "eval_too_many_requests", "requests"]]
        ledger = runtime.read_ledger(proxy, tmp_path)
        require_readable_ledger(ledger)
        assert len(provider_requests(proxy, tmp_path)) == 4
    assert ledger.pending == 4
    assert ledger.refused == {"eval_too_many_requests": 1}


@pytest.mark.parametrize(
    "failure,reason",
    [
        (subprocess.TimeoutExpired(["agent"], 1), "timeout"),
        (OSError("agent killed"), "agent_failed"),
        (None, "agent_failed"),
    ],
)
def test_failed_run_keeps_its_ledger_as_a_lower_bound(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    failure: BaseException | None,
    reason: str,
) -> None:
    from contextlib import contextmanager

    from metrics_book.agent_evals import harness

    task = tmp_path / "stack/agent_evals/tasks/probe"
    task.mkdir(parents=True)
    for name in ("task.md", "setup", "grade.py"):
        (task / name).write_text("")
    (tmp_path / "skills.lock.yml").write_text("skills: []\n")
    monkeypatch.setenv("MB_EVAL_ANTHROPIC_API_KEY", "synthetic")
    read: list[str] = []

    @contextmanager
    def containers(*_: object) -> Iterator[tuple[str, str]]:
        yield "agent", "proxy"

    def run_agent(*_: object, **__: object) -> subprocess.CompletedProcess[str]:
        if failure:
            raise failure
        # Killed before it reported a result: exit 0, nothing on stdout.
        return subprocess.CompletedProcess([], 0, "", "")

    def read_ledger(proxy: str, tree: Path) -> Ledger:
        read.append(proxy)
        return Ledger(40, pending=1, valid=True, refused={"eval_token_cap": 1})

    monkeypatch.setattr(harness, "containers", containers)
    monkeypatch.setattr(harness, "run_agent", run_agent)
    monkeypatch.setattr(harness, "read_ledger", read_ledger)
    monkeypatch.setattr(harness, "run_grader", lambda *a: pytest.fail("graded"))
    report, _ = harness.evaluate(tmp_path, "probe", 1, "claude", "off", image="unused")
    row = report["runs"][0]
    assert read == ["proxy"]
    assert row["reasons"] == [reason, "token_cap_reached"]
    assert row["passed"] is False
    assert row["tokens"] == 40 and row["tokens_complete"] is False
    assert report["arms"]["off"]["tokens_complete"] is False
    assert report["token_cap"] == 1_000_000


def test_eval_refuses_without_a_token_cap(monkeypatch: pytest.MonkeyPatch) -> None:
    from metrics_book.agent_evals.process import token_cap
    from metrics_book.output.refusal import RefusalError

    for value in (None, "", "0", "1000000001", "1e6"):
        if value is None:
            monkeypatch.delenv("MB_EVAL_TOKEN_CAP")
        else:
            monkeypatch.setenv("MB_EVAL_TOKEN_CAP", value)
        with pytest.raises(RefusalError) as refused:
            token_cap()
        assert refused.value.refusals[0].code == "check.eval_token_cap"


def test_proxy_settles_each_request_once() -> None:
    # Read the closure directly so a corrupt pending counter remains observable.
    script = """
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
const source = readFileSync(process.argv[1], 'utf8');
const start = source.indexOf('  let settled = false;');
const end = source.indexOf('  const headers =', start);
if (start < 0 || end < 0) throw Error('settlement closure missing');
const ledger = {pending: 1, tokens: 0, valid: true};
runInNewContext(source.slice(start, end) + 'settle(17); settle(17);',
  {ledger, metered: true, MAX_REQUEST_TOKENS: 100000000});
console.log(JSON.stringify(ledger));
"""
    result = subprocess.run(
        [
            "node",
            "--input-type=module",
            "-e",
            script,
            os.environ.get("MB_TEST_EVAL_PROXY") or str(PROXY),
        ],
        capture_output=True,
        text=True,
        check=True,
    )
    ledger = json.loads(result.stdout)
    assert ledger["pending"] == 0, "ledger.pending must settle once"
    assert ledger["tokens"] == 17 and ledger["valid"]
