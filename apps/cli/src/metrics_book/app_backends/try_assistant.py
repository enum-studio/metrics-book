"""`mb assistants try`: an assistant of a dev person on this checkout's development
stack, connected as any client is. It lists the tools and calls each with sample values.

Everything goes through the doors a real assistant has: it registers as a client, the
person allows it and switches the tools on, and it calls the connector with its own
token. The connection is ended before the command answers."""

import base64
import hashlib
import json
import secrets
from collections.abc import Iterator, Mapping, Sequence
from contextlib import closing, contextmanager
from dataclasses import dataclass
from datetime import date
from pathlib import Path
from typing import Any, Final
from urllib.parse import parse_qs, urlsplit

import httpx

from metrics_book.app_backends.local_delivery import marked_stack
from metrics_book.app_backends.preview import ADMIN, holder, sign_in
from metrics_book.app_backends.try_operation import local_address
from metrics_book.dev.process import Executor
from metrics_book.dev.workspace import Workspace
from metrics_book.output import codes
from metrics_book.output.refusal import Refusal, RefusalError, refuse
from metrics_book.project.action_tests import key_of, read_tests
from metrics_book.project.assistant_tools import AssistantTool, assistant_tools
from metrics_book.remote.display import cell
from metrics_book.semantic_rules.writes import nearest

CLIENT: Final = "mb assistants try"
SCOPES: Final = "metrics:read apps:use"
# Nothing listens there and nothing opens it: the code is read from the answer.
REDIRECT: Final = "http://127.0.0.1:9/callback"
ROW_KEY: Final = "entity_key"


@dataclass(frozen=True)
class Try:
    """One tool as the client got it, and what became of the call."""

    tool: AssistantTool
    listed: Mapping[str, Any] | None
    outcome: str
    """`answered`, `waiting`, `refused`, `not_called` or `not_listed`."""
    arguments: Mapping[str, Any] | None = None
    sample: str | None = None
    """`test` for the values of the action's first test, else `made_up`."""
    answer: object = None
    why: str | None = None

    def document(self) -> dict[str, object]:
        listed = self.listed or {}
        return {
            "tool": self.tool.name,
            "level": self.tool.level,
            "title": listed.get("title"),
            "description": listed.get("description"),
            "input_schema": listed.get("inputSchema"),
            "outcome": self.outcome,
            "arguments": self.arguments,
            "sample": self.sample,
            "answer": self.answer,
            "why": self.why,
        }


def tools_in(root: Path, name: str) -> list[AssistantTool]:
    """The tools a person switches on under one name: an app, a service or @records."""
    served = [each for each in assistant_tools(root) if each.level is not None]
    found = [each for each in served if name in each.switches]
    if found:
        return found
    known = sorted({switch for each in served for switch in each.switches})
    raise refuse(
        codes.ASSISTANTS_TOOL_UNKNOWN,
        f"No action and no read of {name} says assistants: look or ask",
        field="app",
        value=name,
        suggestion=nearest(
            name, known, "Write assistants: look on a read: mb help assistants."
        ),
    )


def stack_address(workspace: Workspace, executor: Executor) -> str:
    """The development stack of this checkout, on this machine, or a refusal."""
    stack = marked_stack(
        workspace,
        executor,
        not_local=codes.DEV_REFUSED,
        unanswered="Read mb dev logs api, then run it again.",
        stopped="mb dev up",
    )
    if local_address(stack.url) is None:
        raise refuse(
            codes.DEV_REFUSED,
            "the running stack's address is not one of this machine",
            field="stack",
            suggestion="Start it with mb dev up.",
        )
    return stack.url


def _broke(what: str) -> RefusalError:
    return refuse(
        codes.DEV_REFUSED,
        f"The development stack did not {what}.",
        field="stack",
        suggestion="Read mb dev logs api, then run it again.",
    )


def _asked(what: str, answer: httpx.Response, *statuses: int) -> httpx.Response:
    if answer.status_code not in statuses:
        raise _broke(f"{what}, and answered {answer.status_code}")
    return answer


def _registered(person: httpx.Client) -> str:
    registered = _asked(
        "register a client",
        person.post(
            "/api/auth/oauth2/register",
            json={
                "client_name": CLIENT,
                "redirect_uris": [REDIRECT],
                "token_endpoint_auth_method": "none",
                "grant_types": ["authorization_code"],
                "response_types": ["code"],
                # What a client on this machine is: a web client may not name an
                # address of the machine to come back to.
                "application_type": "native",
            },
        ),
        200,
        201,
    )
    return str(registered.json()["client_id"])


def _token(
    person: httpx.Client, url: str, client: str, switches: Mapping[str, str]
) -> str:
    """The client asks, the person allows it, and it redeems its code."""
    verifier = secrets.token_urlsafe(32)
    digest = hashlib.sha256(verifier.encode()).digest()
    resource = f"{url}/api/mcp"
    asked = _asked(
        "ask the person to allow it",
        person.get(
            "/api/auth/oauth2/authorize",
            params={
                "response_type": "code",
                "client_id": client,
                "redirect_uri": REDIRECT,
                "scope": SCOPES,
                "state": secrets.token_urlsafe(8),
                "resource": resource,
                "code_challenge": base64.urlsafe_b64encode(digest)
                .rstrip(b"=")
                .decode(),
                "code_challenge_method": "S256",
            },
        ),
        302,
        303,
    )
    consent = urlsplit(asked.headers.get("location", ""))
    if consent.path != "/consent":
        raise _broke("ask the person to allow it")
    allowed = _asked(
        "connect it",
        person.post(
            "/consent",
            data={
                "decision": "allow",
                "oauth_query": consent.query,
                **{f"app:{name}": level for name, level in switches.items()},
            },
        ),
        302,
        303,
    )
    code = parse_qs(urlsplit(allowed.headers.get("location", "")).query).get("code")
    if not code:
        raise _broke("connect it")
    token = _asked(
        "give it a token",
        person.post(
            "/api/auth/oauth2/token",
            data={
                "grant_type": "authorization_code",
                "client_id": client,
                "redirect_uri": REDIRECT,
                "code": code[0],
                "code_verifier": verifier,
                "resource": resource,
            },
        ),
        200,
    )
    return str(token.json()["access_token"])


@contextmanager
def connected(
    person: httpx.Client, url: str, switches: Mapping[str, str]
) -> Iterator[str]:
    """The token of an assistant that the person allowed, with each app at its level.
    The connection is ended after, whatever happened."""
    try:
        client = _registered(person)
    except (httpx.HTTPError, KeyError, ValueError):
        raise _broke("register a client") from None
    try:
        try:
            token = _token(person, url, client, switches)
        except (httpx.HTTPError, KeyError, ValueError):
            raise _broke("connect an assistant") from None
        yield token
    finally:
        _disconnect(person, client)


def _disconnect(person: httpx.Client, client: str) -> None:
    try:
        found = _asked(
            "list its connections", person.get("/api/v1/me/connections"), 200
        ).json()["connections"]
        for each in found:
            if each["client"]["id"] == client:
                _asked(
                    "end the connection",
                    person.delete(f"/api/v1/me/connections/{each['id']}"),
                    200,
                    204,
                )
    except (httpx.HTTPError, KeyError, ValueError):
        raise _broke("end the connection") from None


class Connector:
    """The connector, spoken to as an assistant does: its token and nothing else."""

    def __init__(self, client: httpx.Client, token: str) -> None:
        self.client = client
        self.headers = {
            "accept": "application/json, text/event-stream",
            "authorization": f"Bearer {token}",
        }
        self.asked = 0

    def ask(self, method: str, parameters: Mapping[str, object]) -> dict[str, Any]:
        self.asked += 1
        try:
            answer = self.client.post(
                "/api/mcp",
                headers=self.headers,
                json={
                    "jsonrpc": "2.0",
                    "id": self.asked,
                    "method": method,
                    "params": parameters,
                },
            )
            said: dict[str, Any] = _asked(f"answer {method}", answer, 200).json()
        except (httpx.HTTPError, ValueError):
            raise _broke(f"answer {method}") from None
        if "error" in said:
            message = said["error"].get("message", "")
            return {"isError": True, "content": [{"type": "text", "text": message}]}
        result: dict[str, Any] = said["result"]
        return result

    def tools(self) -> dict[str, dict[str, Any]]:
        listed = self.ask("tools/list", {})
        if "tools" not in listed:
            raise _broke("list the tools")
        return {str(each["name"]): each for each in listed["tools"]}


def _said(result: Mapping[str, Any]) -> object:
    """What the tool answered: its structured content, else its text."""
    if "structuredContent" in result:
        return result["structuredContent"]
    text = "\n".join(
        str(each["text"]) for each in result.get("content", []) if "text" in each
    )
    try:
        return json.loads(text)
    except ValueError:
        return text


def made_up(schema: Mapping[str, Any]) -> object:
    """A value that fits the schema a client reads, and says that it is a sample."""
    for choice in ("anyOf", "oneOf"):
        if choice in schema:
            return made_up(
                next(each for each in schema[choice] if each.get("type") != "null")
            )
    if "const" in schema:
        return schema["const"]
    if schema.get("enum"):
        return schema["enum"][0]
    kind = schema.get("type")
    if kind in {"integer", "number"}:
        least = schema.get("minimum", schema.get("exclusiveMinimum", 0) + 1)
        return min(max(1, least), schema.get("maximum", max(1, least)))
    if kind == "boolean":
        return False
    if kind == "array":
        return [made_up(schema.get("items", {}))] * max(1, schema.get("minItems", 1))
    if kind == "object":
        properties = schema.get("properties", {})
        return {name: made_up(properties[name]) for name in schema.get("required", [])}
    if schema.get("format") == "date":
        return date.today().isoformat()
    return "Sample"[: schema.get("maxLength", 6)]


def arguments_of(
    root: Path, tool: AssistantTool, schema: Mapping[str, Any], key: str | None
) -> tuple[dict[str, object], str]:
    """The values of the action's first test that is not refused, else made-up ones for
    what the tool needs. `key` stands for the row in either."""
    values: dict[str, object] | None = None
    if tool.kind == "action":
        try:
            cases = read_tests(root, tool.thing)
        except RefusalError:
            cases = []
        case = next(
            (each for each in cases if each["expect"].get("outcome") != "refused"), None
        )
        if case is not None:
            row = key_of(case)
            values = {
                **({} if row is None else {ROW_KEY: row}),
                **case.get("fields", {}),
            }
    sample = "made_up" if values is None else "test"
    if values is None:
        found = made_up({"type": "object", **schema})
        assert isinstance(found, dict)
        values = {name: each for name, each in found.items() if name != ROW_KEY}
    if key is not None and ROW_KEY in schema.get("properties", {}):
        values[ROW_KEY] = key
    return values, sample


def called(
    connector: Connector,
    root: Path,
    tool: AssistantTool,
    listed: Mapping[str, Any] | None,
    *,
    key: str | None,
    changes: bool,
) -> Try:
    if listed is None:
        return Try(
            tool,
            None,
            "not_listed",
            why="this person's assistant does not get it: mb assistants can "
            f"{tool.name} --as <address> says why",
        )
    schema = listed.get("inputSchema", {})
    arguments, sample = arguments_of(root, tool, schema, key)
    if ROW_KEY in schema.get("required", []) and ROW_KEY not in arguments:
        why = "it starts from a row: name one with --entity-key"
        return Try(tool, listed, "not_called", arguments, sample, why=why)
    if tool.level == "ask" and not changes:
        why = "it asks for a change: --changes calls it too"
        return Try(tool, listed, "not_called", arguments, sample, why=why)
    result = connector.ask("tools/call", {"name": tool.name, "arguments": arguments})
    answer = _said(result)
    if result.get("isError"):
        outcome = "refused"
    elif isinstance(answer, dict) and answer.get("status") == "waiting":
        outcome = "waiting"
    else:
        outcome = "answered"
    return Try(tool, listed, outcome, arguments, sample, answer)


def try_tools(
    root: Path,
    tools: Sequence[AssistantTool],
    person: httpx.Client,
    assistant: httpx.Client,
    url: str,
    *,
    key: str | None = None,
    changes: bool = False,
) -> list[Try]:
    """Connect an assistant of the person, list its tools and call each."""
    switches: dict[str, str] = {}
    for tool in tools:
        for name in tool.switches:
            if switches.get(name) != "ask":
                switches[name] = str(tool.level)
    with connected(person, url, switches) as token:
        connector = Connector(assistant, token)
        listed = connector.tools()
        return [
            called(
                connector, root, tool, listed.get(tool.name), key=key, changes=changes
            )
            for tool in tools
        ]


def try_app(
    root: Path,
    name: str,
    workspace: Workspace,
    executor: Executor,
    *,
    role: str | None,
    key: str | None,
    changes: bool,
) -> tuple[str, list[Try]]:
    """The dev person it was tried as, and what became of each tool."""
    tools = tools_in(root, name)
    url = stack_address(workspace, executor)
    email = ADMIN
    if role is not None:
        with closing(sign_in(url, ADMIN)) as admin:
            email = holder(admin, role, url)
    with (
        # It has signed in already, and httpx opens a used client no second time.
        closing(sign_in(url, email)) as person,
        # No cookie of the person's: a client has its token alone.
        httpx.Client(base_url=url, timeout=60, trust_env=False) as assistant,
    ):
        return email, try_tools(
            root, tools, person, assistant, url, key=key, changes=changes
        )


def refusals(tried: Sequence[Try]) -> tuple[Refusal, ...]:
    """A tool that refused the call it got, and a list with none of the tools."""
    if all(each.outcome == "not_listed" for each in tried):
        return (
            Refusal(
                codes.ASSISTANTS_TRY_FAILED,
                "app",
                None,
                "The assistant of this person got none of the tools",
                "Try it as somebody who may use them with --role, or ask "
                "mb assistants can.",
            ),
        )
    return tuple(
        Refusal(
            codes.ASSISTANTS_TRY_FAILED,
            each.tool.name,
            cell(json.dumps(each.answer, ensure_ascii=False)),
            "The tool refused the call",
            "Read what it said. Give the action a test with values that fit, or name "
            "a row with --entity-key.",
        )
        for each in tried
        if each.outcome == "refused"
    )


def text(tried: Sequence[Try], email: str) -> str:
    """Each tool as a client sees it, what it was called with and what it said."""
    lines = [f"As an assistant of {email}"]
    for each in tried:
        lines.append(f"\n{each.tool.name}, {each.tool.level}: {each.outcome}")
        if each.listed is not None:
            lines.append(f"  {cell(each.listed.get('description', ''))}")
        if each.outcome in {"answered", "refused", "waiting"}:
            given = json.dumps(each.arguments, ensure_ascii=False)
            made = " (made up)" if each.sample == "made_up" else ""
            lines.append(f"  Called with {cell(given)}{made}")
            lines.append(f"  {cell(json.dumps(each.answer, ensure_ascii=False))}")
        elif each.why is not None:
            lines.append(f"  {each.why[:1].upper()}{each.why[1:]}")
    return "\n".join(lines)
