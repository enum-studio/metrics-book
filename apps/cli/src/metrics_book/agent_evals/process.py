import json
import os
import re
import selectors
import signal
import subprocess
import time
from contextlib import suppress
from dataclasses import dataclass
from decimal import Decimal
from pathlib import Path

from metrics_book import lake
from metrics_book.dev.test_resources import owned_arguments
from metrics_book.output import codes
from metrics_book.output.refusal import refuse

PLUGINS = (
    'plugins={"unified-computer-use@openai-bundled"={enabled=false},'
    '"computer-use@openai-bundled"={enabled=false},'
    '"browser@openai-bundled"={enabled=false},'
    '"codex-app-tools@openai-bundled"={enabled=false}}'
)


def clean_environment(home: Path) -> dict[str, str]:
    # The eval image bakes the pinned ducklake into a root-owned folder and runs
    # with no network, so a check in a fresh home reads it from there.
    extensions = os.environ.get(lake.EXTENSION_DIRECTORY_SETTING)
    return {
        **({lake.EXTENSION_DIRECTORY_SETTING: extensions} if extensions else {}),
        "PATH": os.environ.get("PATH", os.defpath),
        "TMPDIR": str(home),
        "PYTHONSAFEPATH": "1",
        "PYTHONNOUSERSITE": "1",
        "HOME": str(home),
        "CODEX_HOME": str(home / ".codex"),
        "CLAUDE_CONFIG_DIR": str(home / ".claude"),
        "XDG_CONFIG_HOME": str(home / ".config"),
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_CONFIG_GLOBAL": os.devnull,
    }


KEY_NAMES = {"claude": "MB_EVAL_ANTHROPIC_API_KEY", "codex": "MB_EVAL_OPENAI_API_KEY"}


def credentials(agent: str) -> dict[str, str]:
    name = KEY_NAMES[agent]
    value = os.environ.get(name)
    if not value:
        raise refuse(
            codes.SECRETS_NOT_SET,
            "eval key is missing",
            field=name,
            suggestion="export a dedicated key with a spend cap",
        )
    return {name: value}


TOKEN_CAP_NAME = "MB_EVAL_TOKEN_CAP"
TOKEN_CAP_LIMIT = 1_000_000_000
# The default model of each pinned CLI. The proxy refuses every other model.
MODELS = {"claude": "claude-opus-5-5", "codex": "gpt-6.1-sol"}


def token_cap() -> int:
    value = os.environ.get(TOKEN_CAP_NAME, "")
    if not re.fullmatch(r"[1-9][0-9]{0,9}", value) or int(value) > TOKEN_CAP_LIMIT:
        raise refuse(
            codes.EVAL_TOKEN_CAP,
            f"{TOKEN_CAP_NAME} must be the tokens one agent run may spend,"
            f" a whole number from 1 to {TOKEN_CAP_LIMIT}",
            field=TOKEN_CAP_NAME,
            value=value,
            suggestion=f"export {TOKEN_CAP_NAME}=5000000",
        )
    return int(value)


def agent_command(agent: str, prompt: str) -> list[str]:
    if agent == "codex":
        command = [
            "codex",
            "exec",
            "--json",
            "--sandbox",
            "danger-full-access",
            "--ephemeral",
            "--ignore-user-config",
        ]
        for setting in (
            PLUGINS,
            f'model="{MODELS[agent]}"',
            'web_search="disabled"',
            "mcp_servers.node_repl.enabled=false",
            'mcp_servers.node_repl.command="false"',
            "notify=[]",
            'approval_policy="never"',
            'model_provider="eval"',
            'model_providers.eval={name="Eval",base_url="http://eval-proxy:8080/v1",env_key="OPENAI_API_KEY",wire_api="responses",supports_websockets=false}',
            "mcp_servers.metrics_book.enabled=false",
            'mcp_servers.metrics_book.command="false"',
        ):
            command += ["-c", setting]
    else:
        tools = "Read,Edit,Write,Glob,Grep,Bash,Skill"
        command = [
            "claude",
            "-p",
            "--output-format",
            "json",
            "--model",
            MODELS[agent],
            "--no-chrome",
            "--bare",
            "--no-session-persistence",
            "--dangerously-skip-permissions",
            "--strict-mcp-config",
        ]
        command += [
            "--tools",
            tools,
            "--allowedTools",
            tools,
            "--mcp-config",
            '{"mcpServers":{}}',
            "--settings",
            '{"sandbox":{"enabled":false}}',
            "--setting-sources",
            "",
        ]
    return [*command, prompt]


class OutputLimitError(ValueError):
    pass


USAGE_PREFIX = re.compile(
    rb'^\s*\{\s*(?:"usage"\s*:|"type"\s*:\s*"(?:result|turn\.|assistant))'
)


def run_command(
    argv: list[str],
    root: Path,
    environment: dict[str, str] | None = None,
    timeout: float = 1800,
    *,
    events: bool = False,
    output_limit: int = 1_048_576,
    completion: bytes | None = None,
) -> subprocess.CompletedProcess[str]:
    if argv and Path(argv[0]).name == "docker":
        argv = [argv[0], *owned_arguments(tuple(argv[1:]))]
    deadline = time.monotonic() + timeout
    buffers = [bytearray(), bytearray()]
    pending = bytearray()
    dropping = complete = False

    def retain(line: bytes | bytearray) -> None:
        try:
            event = json.loads(line)
        except ValueError:
            if re.match(rb'^\s*\{\s*"(?:type|usage)"\s*:', line):
                raise ValueError("unparsable agent usage event") from None
            return
        if (
            isinstance(event, dict)
            and event.get("type") == "item.completed"
            and not isinstance(event.get("item"), dict)
        ):
            raise ValueError("invalid agent item")
        if isinstance(event, dict) and (
            event.get("type")
            in ("result", "turn.completed", "turn.started", "turn.failed", "assistant")
            or "usage" in event
            or (
                event.get("type") == "item.completed"
                and event.get("item", {}).get("type") == "agent_message"
            )
        ):
            buffers[0].extend(line.rstrip() + b"\n")
            if len(buffers[0]) > 1_048_576:
                raise OutputLimitError("retained agent events exceeded 1 MiB")

    with subprocess.Popen(
        argv,
        cwd=root,
        env={**clean_environment(Path.home()), **(environment or {})},
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        start_new_session=True,
    ) as process:
        try:
            with selectors.DefaultSelector() as selector:
                for index, stream in enumerate((process.stdout, process.stderr)):
                    if stream is None:
                        raise RuntimeError("process capture unavailable")
                    selector.register(stream, selectors.EVENT_READ, index)
                while selector.get_map() and not complete:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        raise subprocess.TimeoutExpired(argv, timeout)
                    for key, _ in selector.select(min(remaining, 0.1)):
                        available = output_limit + 1 - sum(map(len, buffers))
                        chunk = os.read(
                            key.fd, 65536 if events else min(65536, available)
                        )
                        if not chunk:
                            selector.unregister(key.fileobj)
                        elif events and key.data == 0:
                            for part in chunk.splitlines(keepends=True):
                                if not dropping:
                                    pending.extend(part)
                                if len(pending) > 1_048_576:
                                    if USAGE_PREFIX.match(pending) or re.match(
                                        rb'^\s*\{\s*"type"\s*:\s*"[^"]*$', pending
                                    ):
                                        raise ValueError("oversized agent usage event")
                                    dropping = True
                                    pending.clear()
                                if part.endswith(b"\n"):
                                    if not dropping:
                                        retain(pending)
                                    pending.clear()
                                    dropping = False
                        elif events:
                            buffers[1].extend(
                                chunk[: max(0, 1_048_576 - len(buffers[1]))]
                            )
                        else:
                            buffers[key.data].extend(chunk)
                            if sum(map(len, buffers)) > output_limit:
                                raise OutputLimitError("child output exceeded limit")
                        if completion is not None and completion in buffers[0]:
                            complete = True
                if events and pending and not dropping:
                    retain(pending)
                status = (
                    0
                    if complete
                    else process.wait(timeout=max(0.001, deadline - time.monotonic()))
                )
        finally:
            # macOS refuses with EPERM, not ESRCH, once only zombies remain.
            with suppress(ProcessLookupError, PermissionError):
                os.killpg(process.pid, signal.SIGKILL)
    return subprocess.CompletedProcess(
        argv,
        status,
        buffers[0].decode(errors="replace"),
        buffers[1].decode(errors="replace"),
    )


@dataclass(frozen=True)
class Usage:
    tokens: int
    cost_micro_usd: int | None
    turns: int


class MissingUsageError(ValueError):
    """The agent stopped without reporting a finished last turn."""


def number(value: object) -> int:
    if type(value) is not int or not 0 <= value <= 1_000_000_000_000:
        raise ValueError("missing or invalid agent counter")
    return value


def usage(agent: str, output: str) -> Usage:
    tokens = turns = 0
    cost: int | None = None
    found = False
    if not output.strip():
        raise MissingUsageError("agent returned no usage event")
    for line in output.rstrip("\n").split("\n"):
        event = json.loads(line)
        if not isinstance(event, dict):
            raise ValueError("invalid agent event")
        if "usage" in event or event.get("type") in (
            "assistant",
            "turn.started",
            "turn.failed",
        ):
            found = False
        if event.get("type") != ("result" if agent == "claude" else "turn.completed"):
            continue
        found = True
        counts = event["usage"]
        if not isinstance(counts, dict):
            raise ValueError("invalid agent usage")
        tokens += number(counts.get("input_tokens")) + number(
            counts.get("output_tokens")
        )
        if agent == "claude":
            tokens += sum(
                number(counts[key])
                for key in ("cache_read_input_tokens", "cache_creation_input_tokens")
                if key in counts
            )
            turns += number(event["num_turns"])
        else:
            turns += 1
        if "total_cost_usd" in event:
            value = event["total_cost_usd"]
            if type(value) not in (int, float):
                raise ValueError("invalid agent cost")
            dollars = Decimal(str(value))
            if not dollars.is_finite() or not 0 <= dollars <= 1_000_000:
                raise ValueError("invalid agent cost")
            cost = (cost or 0) + int((dollars * 1_000_000).to_integral_value())
    if not found:
        raise MissingUsageError("agent returned no usage event")
    return Usage(
        number(tokens), number(cost) if cost is not None else None, number(turns)
    )
