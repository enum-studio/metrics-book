import { expect, it } from "vitest";
import { createLogger } from "../log.js";
import { ServiceError } from "../services/query.js";
import { toolResult } from "./result.js";

it("logs unexpected failures by request id without the error or raw request", async () => {
  const lines: string[] = [];
  const logger = createLogger("error", (line) => lines.push(line));
  const cause = Object.assign(new Error("Bearer test-token header-marker"), {
    requestInfo: { headers: { authorization: "Bearer test-token" } },
  });
  const result = await toolResult({ logger, requestId: "request-123" }, () =>
    Promise.reject(cause),
  );
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toMatchObject({ code: "internal" });
  expect(JSON.stringify(result)).toContain("request-123");
  expect(lines).toHaveLength(1);
  expect(JSON.parse(lines[0] ?? "null")).toMatchObject({
    level: "error",
    request_id: "request-123",
  });
  for (const value of [
    "Bearer",
    "test-token",
    "header-marker",
    "requestInfo",
    "headers",
    "authorization",
  ]) {
    expect(lines.join("\n")).not.toContain(value);
    expect(JSON.stringify(result)).not.toContain(value);
  }
});

it("maps all five refusal fields without exposing the cause", async () => {
  const lines: string[] = [];
  const logger = createLogger("error", (line) => lines.push(line));
  const error = new ServiceError(
    400,
    "invalid_limit",
    "Ask for at most 50 rows.",
    undefined,
    {
      field: "limit",
      value: 51,
      rule: "At most 50",
      suggestion: "Use 50",
      cause: new Error("private detail"),
    },
  );
  expect(
    await toolResult({ logger, requestId: "request-456" }, () =>
      Promise.reject(error),
    ),
  ).toEqual({
    isError: true,
    content: [{ type: "text", text: error.message }],
    structuredContent: {
      code: "invalid_limit",
      field: "limit",
      value: 51,
      rule: "At most 50",
      suggestion: "Use 50",
    },
  });
  expect(lines).toEqual([]);
});
