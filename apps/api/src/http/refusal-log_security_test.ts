import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { answer } from "../admin/routes.js";
import type { AppEnv } from "../app.js";
import { createLogger } from "../log.js";
import { toolResult } from "../mcp/result.js";
import {
  auditedAs,
  ServiceError,
  unavailable,
} from "../services/service-error.js";
import { refusalFields } from "./refusal-log.js";
import { requestLog } from "./request-log.js";

// What a refusal's cause may quote, and what no log line may hold.
const LITERAL = "orders.country == 'DK-7731-SECRET'";
const CONNECTION = "postgres://reader:hunter2@db.example.com:5432/warehouse";
const SECRETS = [LITERAL, "DK-7731-SECRET", CONNECTION, "hunter2", "reader:"];

class EngineRefused extends Error {
  constructor(
    message: string,
    readonly code: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "EngineRefused";
  }
}

/** A 503 whose message, value, rule and causes all quote what must not be logged. */
function refusal() {
  const driver = Object.assign(
    new Error(
      `connect ECONNREFUSED ${CONNECTION}\n    at ${LITERAL} (${CONNECTION})`,
    ),
    { code: "ECONNREFUSED" },
  );
  const engine = new EngineRefused(`filter ${LITERAL} failed`, "plan_check", {
    cause: driver,
  });
  return new ServiceError(
    503,
    "unavailable",
    `The api could not run ${LITERAL}.`,
    5,
    {
      field: "aql",
      value: LITERAL,
      rule: `Every plan is checked; ${CONNECTION} refused.`,
      suggestion: `Remove ${LITERAL}.`,
      cause: engine,
    },
  );
}

const leaked = (text: string) =>
  SECRETS.filter((secret) => text.includes(secret));

describe("a refusal of 500 or more in the log", () => {
  it("names its code, field, causes and frames, and never a value, literal or connection string", () => {
    const fields = refusalFields(auditedAs(refusal(), "audit-1"));
    const text = JSON.stringify(fields);
    expect(leaked(text)).toEqual([]);
    expect(fields).toMatchObject({
      status: 503,
      code: "unavailable",
      field: "aql",
      audit_request_id: "audit-1",
    });
    expect(fields.cause).toMatch(
      /^EngineRefused code=plan_check at .+ \| caused by Error code=ECONNREFUSED at /u,
    );
    expect(fields.where).toContain("refusal");
    // A message that runs over lines that look like frames adds none.
    expect(fields.cause).not.toContain("DK-7731");
  });

  it("drops a header whose message changed, a frame-shaped name and a value-shaped code", () => {
    const fake = `    at ${LITERAL} (${CONNECTION})`;
    // A message cleared, or cut to text the header holds earlier, after the
    // stack was formatted.
    const cleared = new Error(`x\n${fake}`);
    expect(cleared.stack).toBeDefined();
    cleared.message = "";
    const cut = new Error(`Error\n${fake}`);
    expect(cut.stack).toBeDefined();
    cut.message = "Error";
    // A name of frame-shaped text, and codes shaped like a value or a host.
    const named = new Error("plain");
    named.name = `Refused\n${fake}\n    at x (/DK-7731-SECRET.js:1:1)`;
    expect(named.stack).toBeDefined();
    const coded = Object.assign(new Error("plain"), {
      code: "DK-7731-SECRET",
      constraint: "db.example.com",
    });
    for (const cause of [cleared, cut, named, coded]) {
      const fields = refusalFields(unavailable(cause));
      expect(leaked(JSON.stringify(fields)), String(fields.cause)).toEqual([]);
      expect(JSON.stringify(fields)).not.toContain("example.com");
    }
  });

  it("is logged under the HTTP request id and the audit row's, and the answer is unchanged", async () => {
    const lines: string[] = [];
    const logger = createLogger("info", (line) => lines.push(line));
    const app = new Hono<AppEnv>();
    app.use(requestLog(logger));
    app.get("/refused", (c) =>
      answer(c, () => Promise.reject(auditedAs(refusal(), "audit-2"))),
    );
    app.get("/denied", (c) =>
      answer(c, () =>
        Promise.reject(
          new ServiceError(403, "forbidden", `No ${LITERAL}.`, undefined, {
            value: LITERAL,
          }),
        ),
      ),
    );
    const response = await app.request("/refused");
    expect(response.status).toBe(503);
    const body = (await response.json()) as { error: string; field: string };
    expect(body).toMatchObject({ error: "unavailable", field: "aql" });
    const requestId = response.headers.get("x-request-id");
    const refused = lines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((line) => line.msg === "refused");
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatchObject({
      level: "warn",
      request_id: requestId,
      audit_request_id: "audit-2",
      code: "unavailable",
    });
    // A refusal under 500 is the caller's, and is not logged.
    expect((await app.request("/denied")).status).toBe(403);
    expect(lines.filter((line) => line.includes('"refused"'))).toHaveLength(1);
    expect(leaked(lines.join("\n"))).toEqual([]);
  });

  it("is logged the same way for an MCP tool", async () => {
    const lines: string[] = [];
    const logger = createLogger("info", (line) => lines.push(line));
    const result = await toolResult({ logger, requestId: "mcp-1" }, () =>
      Promise.reject(auditedAs(unavailable(refusal().cause), "audit-3")),
    );
    expect(result.isError).toBe(true);
    const [line] = lines.map(
      (each) => JSON.parse(each) as Record<string, unknown>,
    );
    expect(line).toMatchObject({
      msg: "refused",
      request_id: "mcp-1",
      audit_request_id: "audit-3",
      code: "unavailable",
    });
    expect(leaked(lines.join("\n"))).toEqual([]);
  });
});
