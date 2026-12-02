"""Prove each eval proxy check matters: remove it and the tests that cover it fail.

Run from the repository root; it needs Docker and spends nothing:

    uv run python apps/cli/tests/agent_evals/proxy_mutants.py

It first runs every named test on the real proxy, which must pass. Then, per
mutant, it mounts a proxy with one check removed and requires each named test
to fail with its expected policy assertion. `--check` confirms edits and test names.
"""

import os
import signal
import subprocess
import sys
import tempfile
import time
from concurrent.futures import FIRST_EXCEPTION, ThreadPoolExecutor, wait
from contextlib import suppress
from pathlib import Path

import defusedxml.ElementTree

from metrics_book.dev.test_resources import cleanup_resources

ROOT = Path(__file__).resolve().parents[4]
PROXY = ROOT / "stack/agent_evals/proxy.mjs"
TESTS = "apps/cli/tests/agent_evals/usage_security_test.py::test_"
LEDGER = TESTS + "proxy_ledger_counts_or_voids"
REFUSED = TESTS + "proxy_refuses_billed_options_before_the_provider"
UPSTREAM_ERROR = 'upstream.on("error", () => {'
RESPONSE_CLOSE = 'response.on("close", () => {'
CAP = '[403, "eval_token_cap", "tokens"]'
CLEARING = "CLEARING_EDITS.has(edit.type)"
STARTUP = TESTS + "proxy_refuses_to_start_without_a_valid_token_cap"
# The refused betas and paid options of usage_security_test.py; --check finds drift.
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
]
PAID_OPTIONS = {
    "claude": ["container", "inference_geo", "mcp_servers", "speed"],
    "codex": ["background", "conversation", "prompt"],
}

# Name, edits, killers and the policy assertion their failures must contain.
Mutant = tuple[str, list[tuple[str, str]], list[str], str | list[str]]
MUTANTS: list[Mutant] = [
    (
        "iterations not counted",
        [('if (entry.type !== "message")', "if (false)")],
        [LEDGER + "[claude-iterations-454-0]"],
        ".tokens",
    ),
    (
        "message_delta ignored",
        [('else if (value.type === "message_delta")', "else if (false)")],
        [LEDGER + "[claude-iterations-454-0]"],
        ".tokens",
    ),
    (
        "hosted tool use accepted",
        [("    refuseHostedUse(counts);\n", "")],
        [
            LEDGER + "[claude-server-tool-None-0]",
            LEDGER + "[claude-iteration-server-tool-None-0]",
        ],
        ".valid",
    ),
    (
        "paid service tier accepted",
        [('if ((counts.service_tier ?? "standard") !== "standard")', "if (false)")],
        [LEDGER + "[claude-priority-tier-None-0]"],
        ".valid",
    ),
    (
        "OpenAI hosted output and tier accepted",
        [("if (!anthropic) refuseHostedResponse(completed);", "")],
        [
            LEDGER + "[codex-hosted-output-None-0]",
            LEDGER + "[codex-priority-tier-None-0]",
        ],
        ".valid",
    ),
    (
        "SSE error event ignored",
        [('else if (value.type === "error") valid = false;', "")],
        [
            LEDGER + "[claude-stream-error-None-0]",
            LEDGER + "[codex-stream-error-None-0]",
        ],
        ".valid",
    ),
    (
        "torn tail accepted",
        [(" || (streaming && pending.trim())", "")],
        [LEDGER + "[claude-partial-None-0]", LEDGER + "[codex-partial-None-0]"],
        ".valid",
    ),
    (
        "terminal not reset by later usage",
        [
            (
                "if (value.usage || value.message?.usage || value.response?.usage)\n"
                "          terminal = false;",
                "",
            )
        ],
        [
            LEDGER + "[claude-late-usage-None-0]",
            LEDGER + "[codex-late-usage-None-0]",
        ],
        ".valid",
    ),
    (
        "1 MiB event limit removed",
        [("pending.length > 1_048_576", "false")],
        [LEDGER + "[claude-oversized-event-None-0]"],
        ".valid",
    ),
    (
        "counters not validated",
        [("!Number.isSafeInteger(value) || value < 0 || value > 1e12", "false")],
        [LEDGER + "[claude-bad-counter-None-0]"],
        ".valid",
    ),
    (
        "per request limit removed",
        [("tokens === null || tokens > MAX_REQUEST_TOKENS", "tokens === null")],
        [LEDGER + "[claude-above-request-limit-None-0]"],
        ".valid",
    ),
    (
        "voided request's tokens dropped",
        [
            (
                "if (tokens !== null) ledger.tokens",
                "if (tokens !== null && tokens <= MAX_REQUEST_TOKENS) ledger.tokens",
            )
        ],
        [TESTS + "proxy_keeps_a_request_above_the_limit_as_a_lower_bound"],
        ".tokens",
    ),
    (
        "incomplete OpenAI response not counted",
        [(' ||\n          value.type === "response.incomplete"', "")],
        [LEDGER + "[codex-incomplete-10-0]"],
        ".valid",
    ),
    (
        "non 200 accepted",
        [("if (incoming.statusCode !== 200) {", "if (false) {")],
        [LEDGER + "[claude-error-400-usage-None-0]"],
        ".valid",
    ),
    (
        "billed error counted as unbilled",
        [("failure.error?.type !== UNBILLED_ERRORS[incoming.statusCode]", "false")],
        [LEDGER + "[claude-error-402-None-0]", LEDGER + "[codex-error-400-None-0]"],
        ".provider_errors",
    ),
    (
        "429 rate limit counted as billed",
        [('      429: "rate_limit_error",\n', "")],
        [LEDGER + "[claude-error-429-0-2]"],
        ".provider_errors",
    ),
    (
        "529 overload counted as billed",
        [('      529: "overloaded_error",\n', "")],
        [LEDGER + "[claude-error-529-0-2]"],
        ".provider_errors",
    ),
    (
        "error with usage counted as unbilled",
        [('"usage" in failure ||', "")],
        [LEDGER + "[claude-error-400-usage-None-0]"],
        ".provider_errors",
    ),
    (
        "streamed error counted as unbilled",
        [("              streaming ||\n", "")],
        [LEDGER + "[claude-error-503-stream-None-0]"],
        ".provider_errors",
    ),
    (
        "damaged error counted as unbilled",
        [("              !valid ||\n", "")],
        [LEDGER + "[claude-error-503-oversized-None-0]"],
        ".provider_errors",
    ),
    (
        # The three paths back each other up, so only removing all of them matters.
        "client abort, upstream close and upstream error leave the request open",
        [
            ('incoming.on("close", () => settle(null));', ""),
            (UPSTREAM_ERROR + "\n    settle(null);", UPSTREAM_ERROR),
            (RESPONSE_CLOSE + "\n    settle(null);", RESPONSE_CLOSE),
        ],
        [
            LEDGER + "[claude-reset-None-0]",
            LEDGER + "[claude-close-None-0]",
            TESTS + "proxy_voids_a_request_the_agent_abandons",
        ],
        ".pending",
    ),
    (
        "invalid ledger still admits requests",
        [('  if (!ledger.valid) return [403, "eval_ledger_invalid", "ledger"];\n', "")],
        [LEDGER + "[claude-stream-error-None-0]"],
        "proxy forwarded a refused request",
    ),
    (
        "sealing does not stop requests",
        [
            ("      sealed ||\n", ""),
            ('  if (sealed) return [403, "eval_sealed", "ledger"];\n', ""),
        ],
        [TESTS + "proxy_counts_tool_requests[json-claude]"],
        "sealed proxy forwarded a late request",
    ),
    (
        "count_tokens metered",
        [
            # Its policy kill requires the exemption to use the mutated flag.
            (
                "const required = anthropic && metered;",
                "const required = anthropic && metered;",
            ),
            (
                "field = policyViolation(request, body, metered);",
                "field = policyViolation(request, body, metered);",
            ),
            (
                'const metered = !request.url.startsWith("/v1/messages/count_tokens");',
                "const metered = true;",
            ),
        ],
        [TESTS + "proxy_does_not_meter_token_counting"],
        "proxy required an output limit for token counting",
    ),
    (
        "token cap not enforced",
        [("  if (ledger.tokens >= tokenCap) return " + CAP + ";\n", "")],
        [TESTS + "proxy_stops_at_the_token_cap"],
        "wrong proxy policy outcome",
    ),
    (
        "open requests not reserved",
        [("ledger.tokens + ledger.pending * MAX_REQUEST_TOKENS >= tokenCap", "false")],
        [TESTS + "open_request_reserves_the_cap_and_voids_a_sealed_ledger"],
        "proxy forwarded a refused request",
    ),
    (
        "last refusal not recorded",
        [("  ledger.last_refusal = code;\n", "")],
        [TESTS + "open_request_reserves_the_cap_and_voids_a_sealed_ledger"],
        ".last_refusal",
    ),
    (
        "last refusal not cleared by an admitted request",
        [("    ledger.last_refusal = null;\n", "")],
        [TESTS + "proxy_clears_the_last_refusal_on_an_admitted_request"],
        ".last_refusal",
    ),
    (
        "cache read tokens not counted",
        [('      "cache_read_input_tokens",\n', "")],
        [LEDGER + "[claude-iterations-454-0]"],
        ".tokens",
    ),
    (
        "cache creation tokens not counted",
        [('      "cache_creation_input_tokens",\n', "")],
        [LEDGER + "[claude-iterations-454-0]"],
        ".tokens",
    ),
    (
        "output limit unbounded",
        [("output > MAX_OUTPUT_TOKENS", "false")],
        [REFUSED + "[claude-128001]", REFUSED + "[codex-128001]"],
        "proxy forwarded a refused request",
    ),
    (
        "zero output limit forwarded",
        [("output < 1 ||", "")],
        [REFUSED + "[claude-0]", REFUSED + "[codex-0]"],
        "proxy forwarded a refused request",
    ),
    (
        "non-integer output limit forwarded",
        [("!Number.isSafeInteger(output) ||", "")],
        [REFUSED + "[codex-string]", REFUSED + "[codex-fraction]"],
        "proxy forwarded a refused request",
    ),
    (
        "streamed hosted item accepted",
        [("          refuseHostedItem(value.item);\n", "          null;\n")],
        [LEDGER + "[codex-hosted-item-None-0]"],
        ".valid",
    ),
    (
        "encoded body forwarded",
        [('if (request.headers["content-encoding"]) return "content-encoding";', "")],
        [REFUSED + "[claude-content-encoding]"],
        "proxy forwarded a refused request",
    ),
    (
        "non-object body forwarded",
        [
            (
                "if (body === null || typeof body !== "
                '"object" || Array.isArray(body))\n    return "body";',
                'if (false)\n    return "body";',
            )
        ],
        [REFUSED + f"[claude-body-{raw}]" for raw in ("[]", "null", '"text"')],
        # Without the body-type guard, null throws at body.model.
        [
            "wrong proxy policy outcome",
            "proxy failed inside the policy",
            "wrong proxy policy outcome",
        ],
    ),
    (
        "32 MiB body limit removed",
        [("if (size > MAX_BODY_BYTES) {", "if (false) {")],
        [TESTS + "proxy_refuses_a_body_over_32_mib"],
        "wrong proxy policy outcome",
    ),
    (
        "proxy starts without a valid cap",
        [
            (
                '  throw new Error("eval proxy token cap missing or invalid");',
                "  null;",
            )
        ],
        [STARTUP + f"[{cap}]" for cap in ("unset", "empty", "0", "01", "1e6", "-5")],
        "proxy reached listeners with an invalid cap",
    ),
    (
        "proxy starts with a cap above one billion",
        [("if (tokenCap > 1e9) throw", "if (false) throw")],
        [STARTUP + "[1000000001]"],
        "proxy reached listeners with an invalid cap",
    ),
    (
        "a settled request settles again",
        [("    if (settled) return;\n", "")],
        [
            TESTS + "proxy_settles_each_request_once",
            LEDGER + "[claude-iterations-454-0]",
        ],
        [".pending", "invalid agent counter"],
    ),
    (
        "open requests not limited",
        [("if (inFlight >= MAX_IN_FLIGHT) {", "if (false) {")],
        [TESTS + "proxy_limits_open_requests"],
        "proxy forwarded a refused request",
    ),
    (
        "any beta header forwarded",
        [("!BETAS.has(beta.trim())", "false")],
        [
            REFUSED + "[claude-fields0-anthropic-beta]",
            *[REFUSED + f"[claude-beta-{beta}]" for beta in REFUSED_BETAS],
        ],
        "proxy forwarded a refused request",
    ),
    (
        "any model forwarded",
        [('if (body.model !== model) return "model";', "")],
        [REFUSED + "[claude-fields3-model]", REFUSED + "[codex-fields8-model]"],
        "proxy forwarded a refused request",
    ),
    (
        "hosted tools forwarded",
        [('if (hostedTool(body.tools ?? [])) return "tools";', "")],
        [REFUSED + "[claude-fields1-tools]", REFUSED + "[codex-fields6-tools]"],
        "proxy forwarded a refused request",
    ),
    (
        "paid options forwarded",
        [("for (const option of PAID_OPTIONS) if (option in body) return option;", "")],
        [
            REFUSED + "[claude-fields4-service_tier]",
            REFUSED + "[codex-fields7-service_tier]",
        ],
        "proxy forwarded a refused request",
    ),
    (
        "namespace contents not checked",
        [("return hostedTool(tool.tools, true);", "return false;")],
        [REFUSED + "[codex-fields10-tools]"],
        "proxy forwarded a refused request",
    ),
    (
        "namespace nesting unlimited",
        [(" && !nested)", ")")],
        [
            REFUSED + "[codex-fields11-tools]",
            TESTS + "proxy_refuses_deep_namespaces_and_keeps_serving",
        ],
        # Removing the nesting bound makes the deep policy recurse to overflow.
        ["proxy forwarded a refused request", "proxy failed inside the policy"],
    ),
    (
        "namespace refused whole",
        [('if (tool?.type === "namespace" && !nested)', "if (false)")],
        [TESTS + "proxy_admits_function_tools_in_a_namespace"],
        "proxy refused an allowed request",
    ),
    (
        "additional_tools not checked",
        [
            (
                'if (item?.type === "additional_tools" && hostedTool(item.tools))',
                "if (false)",
            )
        ],
        [REFUSED + "[codex-fields12-tools]"],
        "proxy forwarded a refused request",
    ),
    (
        "raw request bytes forwarded",
        [
            (
                "forward(request, response, judged, metered)",
                "forward(request, response, data, metered)",
            )
        ],
        [
            TESTS + "proxy_forwards_the_body_it_checked[claude]",
            TESTS + "proxy_forwards_the_body_it_checked[codex]",
        ],
        "['model'] == []",
    ),
    (
        "request re-encoded outside the try",
        [
            ("          judged = JSON.stringify(body);\n", ""),
            (
                "forward(request, response, judged, metered)",
                "forward(request, response, JSON.stringify(body), metered)",
            ),
        ],
        [TESTS + "proxy_refuses_deep_namespaces_and_keeps_serving"],
        # Re-encoding the deep body outside the try ends the proxy process.
        "proxy stopped on a deep body",
    ),
    (
        "response model not checked",
        [("if (responseModel !== model && !datedModel)", "if (false)")],
        [
            LEDGER + "[claude-other-model-None-0]",
            LEDGER + "[claude-json-other-model-None-0]",
            LEDGER + "[codex-other-model-None-0]",
            TESTS + "proxy_checks_openai_response_model[other-json]",
            TESTS + "proxy_checks_openai_response_model[other-stream]",
        ],
        ".valid",
    ),
    (
        "dated OpenAI response model refused",
        [
            (
                "if (responseModel !== model && !datedModel)",
                "if (responseModel !== model)",
            )
        ],
        [
            TESTS + f"proxy_checks_openai_response_model[dated-{mode}]"
            for mode in ("json", "stream")
        ],
        ".valid",
    ),
    (
        "dated OpenAI model suffix unchecked",
        [(r"/^-\d{4}-\d{2}-\d{2}$/.test(responseModel.slice(model.length))", "true")],
        [
            TESTS + f"proxy_checks_openai_response_model[{suffix}-{mode}]"
            for suffix in ("other", "extended", "short", "non-numeric", "newline")
            for mode in ("json", "stream")
        ],
        ".valid",
    ),
    (
        "dated response model prefix unchecked",
        [("            responseModel.startsWith(model) &&\n", "")],
        [
            TESTS
            + "proxy_refuses_dated_response_from_another_model_or_provider"
            + f"[different-model-{mode}]"
            for mode in ("json", "stream")
        ],
        "proxy forwarded a refused request",
    ),
    (
        "dated Anthropic response accepted",
        [("const datedModel =\n            !anthropic &&\n", "const datedModel =\n")],
        [
            TESTS
            + "proxy_refuses_dated_response_from_another_model_or_provider"
            + f"[anthropic-{mode}]"
            for mode in ("json", "stream")
        ],
        "proxy forwarded a refused request",
    ),
    (
        "Anthropic context management branch unchecked",
        [("? context !== null &&", "? true || context !== null &&")],
        [
            TESTS + "proxy_context_policy[context17-claude]",
            *[
                REFUSED + f"[claude-{edit}-{label}]"
                for edit in ("compact_20260112", "compact", "compact_future")
                for label in ("no-beta", "allowed-betas")
            ],
        ],
        [
            "proxy accepted refused context",
            *(["proxy forwarded a refused request"] * 6),
        ],
    ),
    (
        "OpenAI server compaction forwarded",
        [("    : false;", "    : true;")],
        [
            REFUSED + "[codex-compaction]",
            REFUSED + "[codex-context-shape-4]",
            REFUSED + "[codex-compaction-trimmed]",
            REFUSED + "[codex-compaction-case]",
        ],
        "proxy forwarded a refused request",
    ),
    (
        "unknown context edit keys accepted",
        [(".includes(key)", '.includes("type")')],
        [
            TESTS + "proxy_context_policy[context18-claude]",
            REFUSED + "[claude-context-shape-18]",
        ],
        ["proxy accepted refused context", "proxy forwarded a refused request"],
    ),
    (
        "whitespace compaction type accepted",
        [(CLEARING, f"(edit.type.trim() !== edit.type || {CLEARING})")],
        [REFUSED + "[claude-compaction-trimmed]"],
        "proxy forwarded a refused request",
    ),
    (
        "uppercase compaction type accepted",
        [(CLEARING, f"(edit.type.toLowerCase() !== edit.type || {CLEARING})")],
        [REFUSED + "[claude-compaction-case]"],
        "proxy forwarded a refused request",
    ),
    (
        "only one Anthropic compaction edit refused",
        [(CLEARING, 'edit.type !== "compact_20260112"')],
        [
            REFUSED + f"[claude-compact_future-{label}]"
            for label in ("no-beta", "allowed-betas")
        ],
        "proxy forwarded a refused request",
    ),
    (
        "non-compacting context edits refused",
        [(CLEARING, "false")],
        [TESTS + "proxy_allows_context_clearing_without_compaction"],
        "proxy refused an allowed request",
    ),
    (
        "OpenAI output limit injected on compact",
        [('request.url.split("?")[0] === "/v1/responses" &&', "")],
        [TESTS + "proxy_counts_openai_compact_response[exact]"],
        "'max_output_tokens' not in",
    ),
    (
        "compact response model required",
        [("compact && responseModel === undefined", "false")],
        [TESTS + "proxy_counts_openai_compact_response[documented]"],
        ".valid",
    ),
    (
        "missing response model accepted on every path",
        [("compact && responseModel === undefined", "responseModel === undefined")],
        [LEDGER + "[codex-json-no-model-None-0]"],
        ".valid",
    ),
    (
        "missing OpenAI output limit not injected",
        [
            (
                "            body.max_output_tokens = MAX_OUTPUT_TOKENS;",
                "            null;",
            )
        ],
        [TESTS + "proxy_bounds_openai_output_before_forwarding[None]"],
        "'max_output_tokens' in",
    ),
    (
        "missing max_tokens forwarded",
        [("const required = anthropic && metered;", "const required = false;")],
        [REFUSED + "[claude-fields9-max_tokens]"],
        "proxy forwarded a refused request",
    ),
]
MUTANTS += [
    (
        f"{option} forwarded",
        [(f'"{option}"', '"unused"')],
        [REFUSED + f"[{agent}-{option}]"],
        "proxy forwarded a refused request",
    )
    for agent, options in PAID_OPTIONS.items()
    for option in options
]


def mutate(source: str, edits: list[tuple[str, str]]) -> str:
    for old, new in edits:
        if source.count(old) != 1:
            raise SystemExit(f"edit does not apply once: {old!r}")
        source = source.replace(old, new)
    return source


def stop_group(child: subprocess.Popen[str], grace: float = 10) -> tuple[str, str]:
    """Stop the child's whole process group: SIGTERM, then SIGKILL after grace."""
    held = subprocess.TimeoutExpired(child.args, grace)
    for stop in (signal.SIGTERM, signal.SIGKILL):
        # macOS answers EPERM for a group that holds only zombies.
        with suppress(ProcessLookupError, PermissionError):
            os.killpg(child.pid, stop)
        try:
            return child.communicate(timeout=grace)
        except subprocess.TimeoutExpired as error:
            held = error
    # A process outside the group still holds the pipes: keep what was read.
    child.wait()
    for pipe in (child.stdout, child.stderr):
        if pipe is not None:
            pipe.close()
    return read_so_far(held.output), read_so_far(held.stderr)


def read_so_far(part: str | bytes | None) -> str:
    return part.decode(errors="replace") if isinstance(part, bytes) else part or ""


def pytest(
    tests: list[str],
    proxy: Path | None,
    label: str = "real proxy",
    *,
    timeout: float = 300,
    expected: dict[str, str] | None = None,
) -> set[str]:
    environment = dict(os.environ)
    environment["MB_TEST_EVAL_PROXY"] = str(proxy or PROXY)
    state = ROOT / ".metrics_book/state"
    state.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=state) as directory:
        report = Path(directory) / "report.xml"
        started = time.monotonic()
        command = [sys.executable, "-m", "pytest", "-q", "-p", "no:cacheprovider"]
        command += [
            "--junitxml=" + str(report),
            "--basetemp=" + str(Path(directory) / "pytest"),
        ]
        command += ["-n", "8"] if len(tests) > 3 and not proxy else []
        # Its own session lets a timeout reach xdist workers and Docker clients.
        child = subprocess.Popen(
            [*command, *tests],
            cwd=ROOT,
            env=environment,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            start_new_session=True,
        )
        try:
            stdout, stderr = child.communicate(timeout=timeout)
        except subprocess.TimeoutExpired:
            stdout, stderr = stop_group(child)
            kept = cleanup_resources(ROOT)
            raise RuntimeError(
                f"pytest timed out for {label} after {timeout}s"
                + (f"; kept Docker objects: {', '.join(kept)}" if kept else "")
                + f"\nstdout:\n{stdout}\nstderr:\n{stderr}"
            ) from None
        result = subprocess.CompletedProcess(
            child.args, child.returncode, stdout, stderr
        )
        problem = RuntimeError("pytest failed:\n" + result.stdout + result.stderr)
        if result.returncode not in (0, 1) or not report.exists():
            raise problem
        if "Docker run leaked objects:" in result.stdout:
            raise problem
        tree = defusedxml.ElementTree.parse(report)
        cases = tree.findall(".//testcase")
        names = {test.rsplit("::", 1)[1]: test for test in tests}
        reported = {case.attrib["name"] for case in cases}
        if len(cases) != len(tests) or reported != names.keys():
            raise problem
        failed = set()
        failures = 0
        for case in cases:
            failure = case.find("failure")
            if any(case.find(tag) is not None for tag in ("error", "skipped")):
                raise problem
            if failure is not None:
                failures += 1
                message = failure.attrib["message"]
                assertion = message == "AssertionError" or message.startswith(
                    ("assert ", "AssertionError:")
                )
                if (
                    expected is not None
                    and expected[names[case.attrib["name"]]] == "invalid agent counter"
                    and message == "RuntimeError: proxy ledger unreadable"
                    and (
                        "eval proxy ledger unreadable: ValueError: "
                        "missing or invalid agent counter"
                    )
                    in result.stdout
                ):
                    failed.add(names[case.attrib["name"]])
                    continue
                if not assertion or any(
                    text in message
                    for text in ("never true in the proxy:", "monotonic")
                ):
                    raise problem
                if expected is None or expected[names[case.attrib["name"]]] in message:
                    failed.add(names[case.attrib["name"]])
        if result.returncode != bool(failures):
            raise problem
        elapsed = time.monotonic() - started
        calls = sum(float(case.attrib["time"]) for case in cases)
        containers = sum(
            float(prop.attrib["value"])
            for prop in tree.findall(".//property[@name='container_seconds']")
        )
        print(
            f"{label}: wall={elapsed:.2f}s container={containers:.2f}s "
            f"tests/fixtures={calls - containers:.2f}s "
            + (f"process={elapsed - calls:.2f}s" if proxy else "parallel baseline"),
            flush=True,
        )
        return failed


def run_mutant(mutant: Mutant) -> str | None:
    name, edits, named, expected = mutant
    messages = [expected] * len(named) if isinstance(expected, str) else expected
    with tempfile.TemporaryDirectory(prefix="mutant-") as directory:
        # Every live Docker bind must keep its own immutable inode.
        Path(directory).chmod(0o755)
        proxy = Path(directory) / "proxy.mjs"
        proxy.write_text(mutate(PROXY.read_text(), edits))
        proxy.chmod(0o644)
        failed = pytest(
            named, proxy, name, expected=dict(zip(named, messages, strict=True))
        )
    print(f"{name}: {len(failed)} of {len(named)} matched", flush=True)
    return name if len(failed) != len(named) else None


def run_mutants(
    mutants: list[Mutant],
    *,
    max_workers: int = 8,
) -> list[str]:
    workers = ThreadPoolExecutor(max_workers=max_workers)
    try:
        completed, _ = wait(
            [workers.submit(run_mutant, mutant) for mutant in mutants],
            return_when=FIRST_EXCEPTION,
        )
        return [name for future in completed if (name := future.result())]
    finally:
        workers.shutdown(cancel_futures=True)


def main() -> int:
    started = time.monotonic()
    source = PROXY.read_text()
    tests = sorted({test for _, _, named, _ in MUTANTS for test in named})
    for _, edits, named, expected in MUTANTS:
        messages = [expected] * len(named) if isinstance(expected, str) else expected
        if (
            len(messages) != len(named)
            or not messages
            or not all(message.strip() for message in messages)
        ):
            raise ValueError("a mutant needs an expected policy failure")
        mutate(source, edits)
    if sys.argv[1:] == ["--check"]:
        listed = subprocess.run(
            [sys.executable, "-m", "pytest", "-q", "--collect-only", *tests],
            cwd=ROOT,
            capture_output=True,
            text=True,
            check=False,
        )
        missing = [test for test in tests if test not in listed.stdout.splitlines()]
        print(f"{len(MUTANTS)} mutants, {len(tests)} tests, missing: {missing}")
        return 1 if missing or listed.returncode else 0
    if failed := pytest(tests, None):
        print(f"the real proxy fails: {sorted(failed)}")
        return 1
    survivors = run_mutants(MUTANTS)
    print(f"{len(MUTANTS) - len(survivors)} of {len(MUTANTS)} mutants killed")
    print(f"wall={time.monotonic() - started:.2f}s")
    return 1 if survivors else 0


if __name__ == "__main__":
    sys.exit(main())
