import http from "node:http";
import https from "node:https";
import net from "node:net";
import { StringDecoder } from "node:string_decoder";

const anthropic = Boolean(process.env.MB_EVAL_ANTHROPIC_API_KEY);
const host = anthropic ? "api.anthropic.com" : "api.openai.com";
const key = anthropic
  ? process.env.MB_EVAL_ANTHROPIC_API_KEY
  : process.env.MB_EVAL_OPENAI_API_KEY;
if (!key) throw new Error("eval proxy key missing");
const model = process.env.MB_EVAL_MODEL;
if (!model) throw new Error("eval proxy model missing");
if (!/^[1-9][0-9]{0,9}$/.test(process.env.MB_EVAL_TOKEN_CAP ?? ""))
  throw new Error("eval proxy token cap missing or invalid");
const tokenCap = Number(process.env.MB_EVAL_TOKEN_CAP);
if (tokenCap > 1e9) throw new Error("eval proxy token cap above 1000000000");

const MAX_IN_FLIGHT = 4;
const MAX_BODY_BYTES = 32 * 1024 * 1024;
const MAX_OUTPUT_TOKENS = 128_000;
// Context window plus output for the pinned model, the most one request can bill.
// Admission reserves this for every open request, so a run ends below cap + this.
const MAX_REQUEST_TOKENS =
  (anthropic ? 1_000_000 : 1_050_000) + MAX_OUTPUT_TOKENS;
// What the pinned Claude Code sends on every turn; a beta can turn on billed features.
// It adds fallback-credit-2026-06-01 to the retry after a safety refusal and to
// its own compaction request. That one stays refused (docs/security/threat_model.md).
const BETAS = new Set([
  "claude-code-20250219",
  "context-management-2025-06-27",
  "effort-2025-11-24",
  "interleaved-thinking-2025-05-14",
  "per-turn-control-2026-07-01",
  "thinking-token-count-2026-05-13",
]);
const CLEARING_EDITS = new Set([
  "clear_tool_uses_20250919",
  "clear_thinking_20251015",
]);
// Request options that change the price or bill work outside the token counts.
const PAID_OPTIONS = anthropic
  ? ["container", "inference_geo", "mcp_servers", "service_tier", "speed"]
  : ["background", "conversation", "prompt", "service_tier"];
// Only Anthropic documents unbilled failures: invalid requests, rate limits,
// internal errors and overloads (503 and 529). OpenAI documents none for this tier.
const UNBILLED_ERRORS = anthropic
  ? {
      400: "invalid_request_error",
      429: "rate_limit_error",
      500: "api_error",
      503: "overloaded_error",
      529: "overloaded_error",
    }
  : {};

const ledger = {
  tokens: 0,
  pending: 0,
  valid: true,
  provider_errors: 0,
  refused: {},
  // Cleared by each admitted request, so it names a refusal that ended the run.
  last_refusal: null,
};
let sealed = false;
let inFlight = 0;
// Only a host exec in this container can seal and read the ledger.
net
  .createServer((socket) => {
    sealed = true;
    socket.end(JSON.stringify(ledger));
  })
  .listen("/tmp/usage.sock");

const number = (value) => {
  if (!Number.isSafeInteger(value) || value < 0 || value > 1e12)
    throw new Error("invalid provider usage");
  return value;
};
const refuseHostedUse = (counts) => {
  for (const used of Object.values(counts.server_tool_use ?? {}))
    if (number(used) > 0) throw new Error("hosted tool billed");
};
const entryTokens = (counts) => {
  let tokens = number(counts.input_tokens) + number(counts.output_tokens);
  if (anthropic) {
    for (const field of [
      "cache_read_input_tokens",
      "cache_creation_input_tokens",
    ])
      if (field in counts) tokens += number(counts[field]);
    refuseHostedUse(counts);
  }
  return tokens;
};
const billedTokens = (counts) => {
  let tokens = entryTokens(counts);
  // Top level usage covers "message" entries only; advisor and compaction runs
  // are reported nowhere else.
  for (const entry of counts.iterations ?? [])
    if (entry.type !== "message") tokens += entryTokens(entry);
  if ((counts.service_tier ?? "standard") !== "standard")
    throw new Error("unexpected service tier");
  return number(tokens);
};
const refuseHostedItem = (item) => {
  if (
    item?.type?.endsWith("_call") &&
    !["function_call", "custom_tool_call"].includes(item.type)
  )
    throw new Error("hosted tool billed");
};
const refuseHostedResponse = (document) => {
  if ((document.service_tier ?? "default") !== "default")
    throw new Error("unexpected service tier");
  for (const item of document.output ?? []) refuseHostedItem(item);
};

// A namespace holds tools but no namespace, so checking a request is never deep.
const hostedTool = (tools, nested = false) =>
  !Array.isArray(tools) ||
  tools.some((tool) => {
    if (anthropic) return (tool?.type ?? "custom") !== "custom";
    if (tool?.type === "namespace" && !nested)
      return hostedTool(tool.tools, true);
    return !["function", "custom"].includes(tool?.type);
  });
// The field a request may not use, or null when it may reach the provider.
const policyViolation = (request, body, metered) => {
  if (anthropic)
    for (const beta of (request.headers["anthropic-beta"] ?? "").split(","))
      if (beta.trim() && !BETAS.has(beta.trim())) return "anthropic-beta";
  if (request.headers["content-encoding"]) return "content-encoding";
  if (body === null || typeof body !== "object" || Array.isArray(body))
    return "body";
  if (body.model !== model) return "model";
  for (const option of PAID_OPTIONS) if (option in body) return option;
  // Server compaction can bill a second context window in the same request.
  const context = body.context_management;
  const clearing = anthropic
    ? context !== null &&
      typeof context === "object" &&
      !Array.isArray(context) &&
      Object.keys(context).length === 1 &&
      Object.hasOwn(context, "edits") &&
      Array.isArray(context.edits) &&
      context.edits.every(
        (edit) =>
          edit !== null &&
          typeof edit === "object" &&
          !Array.isArray(edit) &&
          typeof edit.type === "string" &&
          CLEARING_EDITS.has(edit.type) &&
          Object.keys(edit).every((key) =>
            (edit.type === "clear_thinking_20251015"
              ? ["type", "keep"]
              : ["type", "trigger", "keep", "clear_at_least", "exclude_tools"]
            ).includes(key),
          ),
      )
    : false;
  if ("context_management" in body && !clearing) return "context_management";
  if (hostedTool(body.tools ?? [])) return "tools";
  if (!anthropic) {
    if (!Array.isArray(body.input ?? [])) return "input";
    for (const item of body.input ?? [])
      if (item?.type === "additional_tools" && hostedTool(item.tools))
        return "tools";
  }
  const output = anthropic ? body.max_tokens : body.max_output_tokens;
  const required = anthropic && metered;
  if (
    (required || output !== undefined) &&
    (!Number.isSafeInteger(output) || output < 1 || output > MAX_OUTPUT_TOKENS)
  )
    return anthropic ? "max_tokens" : "max_output_tokens";
  return null;
};

const refuse = (response, status, code, field) => {
  ledger.refused[code] = (ledger.refused[code] ?? 0) + 1;
  ledger.last_refusal = code;
  response.writeHead(status, {
    "content-type": "application/json",
    ...(status === 429 ? { "retry-after": "1" } : {}),
  });
  response.end(
    JSON.stringify({
      type: "error",
      error: {
        type: code,
        code,
        field,
        message: `eval proxy refused: ${code}`,
      },
    }),
  );
};
// Refusal for a request that passed policy, or null when it may start now.
const admission = (metered) => {
  if (sealed) return [403, "eval_sealed", "ledger"];
  if (!ledger.valid) return [403, "eval_ledger_invalid", "ledger"];
  if (!metered) return null;
  if (ledger.tokens >= tokenCap) return [403, "eval_token_cap", "tokens"];
  if (ledger.tokens + ledger.pending * MAX_REQUEST_TOKENS >= tokenCap)
    return [429, "eval_token_cap_reserved", "tokens"];
  return null;
};

const forward = (request, response, data, metered) => {
  const compact =
    !anthropic && request.url.split("?")[0] === "/v1/responses/compact";
  if (metered) {
    ledger.pending++;
    ledger.last_refusal = null;
  }
  let settled = false;
  const settle = (tokens) => {
    if (settled) return;
    settled = true;
    if (!metered) return;
    ledger.pending--;
    if (tokens === null || tokens > MAX_REQUEST_TOKENS) ledger.valid = false;
    // A voided request still billed what it reported: the total stays a lower bound.
    if (tokens !== null) ledger.tokens += tokens;
  };
  const headers = {
    "content-type": "application/json",
    accept: "text/event-stream",
  };
  if (anthropic) {
    headers["x-api-key"] = key;
    headers["anthropic-version"] = "2023-06-01";
    if (request.headers["anthropic-beta"])
      headers["anthropic-beta"] = request.headers["anthropic-beta"];
  } else headers.authorization = `Bearer ${key}`;
  const upstream = https.request(
    { hostname: host, port: 443, path: request.url, method: "POST", headers },
    (incoming) => {
      response.writeHead(incoming.statusCode, {
        "content-type": incoming.headers["content-type"] || "application/json",
      });
      const streaming =
        incoming.headers["content-type"]?.includes("text/event-stream");
      const decoder = new StringDecoder("utf8");
      let pending = "",
        counts = {},
        completed = {},
        terminal = false,
        valid = true;
      const event = (value) => {
        if (value.usage || value.message?.usage || value.response?.usage)
          terminal = false;
        if (value.type === "message_start") {
          completed = value.message;
          counts = completed.usage;
        } else if (value.type === "message_delta")
          Object.assign(counts, value.usage);
        else if (value.type === "response.output_item.done")
          refuseHostedItem(value.item);
        // An incomplete response (output limit, content filter) bills like a complete one.
        else if (
          value.type === "response.completed" ||
          value.type === "response.incomplete"
        ) {
          completed = value.response;
          counts = completed.usage;
          terminal = true;
        } else if (value.type === "message_stop") terminal = true;
        else if (value.type === "error") valid = false;
      };
      incoming.on("data", (chunk) => {
        pending += decoder.write(chunk);
        try {
          if (pending.length > 1_048_576)
            throw new Error("provider event too large");
          if (streaming) {
            for (
              let end = pending.search(/\r?\n\r?\n/);
              end >= 0;
              end = pending.search(/\r?\n\r?\n/)
            ) {
              const block = pending.slice(0, end);
              pending = pending.slice(end).replace(/^\r?\n\r?\n/, "");
              const data = block
                .split(/\r?\n/)
                .filter((line) => line.startsWith("data:"))
                .map((line) => line.slice(5).trimStart())
                .join("\n");
              if (data && data !== "[DONE]") event(JSON.parse(data));
            }
          }
        } catch {
          valid = false;
          pending = "";
        }
      });
      incoming.on("end", () => {
        try {
          pending += decoder.end();
          if (incoming.statusCode !== 200) {
            const failure = JSON.parse(pending);
            if (
              streaming ||
              !valid ||
              "usage" in failure ||
              failure.error?.type !== UNBILLED_ERRORS[incoming.statusCode]
            )
              throw new Error("possibly billed provider error");
            if (metered) ledger.provider_errors++;
            settle(0);
            return;
          }
          if (!streaming) {
            completed = JSON.parse(pending);
            counts = completed.usage;
            terminal = true;
          }
          if (!valid || !terminal || (streaming && pending.trim()))
            throw new Error("incomplete provider usage");
          if (!anthropic) refuseHostedResponse(completed);
          const responseModel = completed.model;
          const datedModel =
            !anthropic &&
            typeof responseModel === "string" &&
            responseModel.startsWith(model) &&
            /^-\d{4}-\d{2}-\d{2}$/.test(responseModel.slice(model.length));
          if (responseModel !== model && !datedModel) {
            // The documented compact response omits model; other responses must name it.
            if (!(compact && responseModel === undefined))
              throw new Error("unexpected model");
          }
          settle(billedTokens(counts));
        } catch {
          settle(null);
        }
      });
      incoming.on("close", () => settle(null));
      incoming.on("error", () => response.destroy());
      incoming.pipe(response);
    },
  );
  upstream.on("error", () => {
    settle(null);
    if (!response.headersSent) response.writeHead(502);
    response.end();
  });
  upstream.setTimeout(300000, () => upstream.destroy());
  response.on("close", () => {
    settle(null);
    upstream.destroy();
  });
  upstream.end(data);
};

http
  .createServer((request, response) => {
    const paths = anthropic
      ? ["/v1/messages", "/v1/messages/count_tokens"]
      : ["/v1/responses", "/v1/responses/compact"];
    // The per-run --internal network is the boundary; host Docker access already exposes the proxy key, so this source check is defence in depth.
    if (
      sealed ||
      request.socket.remoteAddress !== process.env.MB_EVAL_AGENT_ADDRESS ||
      request.method !== "POST" ||
      ![host, "eval-proxy:8080"].includes(request.headers.host) ||
      !paths.includes(request.url.split("?")[0]) ||
      (request.url.includes("?") && request.url.split("?")[1] !== "beta=true")
    ) {
      response.writeHead(403).end();
      return;
    }
    if (inFlight >= MAX_IN_FLIGHT) {
      refuse(response, 429, "eval_too_many_requests", "requests");
      request.resume();
      return;
    }
    inFlight++;
    response.on("close", () => inFlight--);
    const metered = !request.url.startsWith("/v1/messages/count_tokens");
    const chunks = [];
    let size = 0;
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size <= MAX_BODY_BYTES) chunks.push(chunk);
      else chunks.length = 0;
    });
    request.on("end", () => {
      if (size > MAX_BODY_BYTES) {
        refuse(response, 413, "eval_request_refused", "body");
        return;
      }
      const data = Buffer.concat(chunks);
      let body, field, judged;
      // A request the policy cannot judge is refused, never a crashed proxy.
      try {
        body = JSON.parse(data.toString("utf8"));
        try {
          field = policyViolation(request, body, metered);
        } catch (error) {
          console.error(error instanceof Error ? error.name : "Error");
          refuse(response, 400, "eval_request_refused", "internal");
          return;
        }
        // The provider gets what the policy read, not bytes it may parse otherwise.
        if (!field) {
          // Codex omits this limit; the reservation still needs a bounded output.
          if (
            !anthropic &&
            request.url.split("?")[0] === "/v1/responses" &&
            body.max_output_tokens === undefined
          )
            body.max_output_tokens = MAX_OUTPUT_TOKENS;
          judged = JSON.stringify(body);
        }
      } catch {
        refuse(response, 400, "eval_request_refused", "body");
        return;
      }
      if (field) {
        refuse(response, 403, "eval_request_refused", field);
        return;
      }
      // Checked only now: reading the body can outlast a seal or a settled request.
      const refusal = admission(metered);
      if (refusal) refuse(response, ...refusal);
      else forward(request, response, judged, metered);
    });
  })
  .listen(8080, "0.0.0.0");
