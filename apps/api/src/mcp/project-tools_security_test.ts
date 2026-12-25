import { Hono } from "hono";
import { beforeEach, expect, it } from "vitest";
import { z } from "zod";
import type { AppEnv } from "../app.js";
import { resourcesFor } from "../auth/authenticate.js";
import { createLogger } from "../log.js";
import type {
  AssistantCalls,
  ProjectTool,
} from "../services/assistant-calls.js";
import { ServiceError } from "../services/service-error.js";
import { mcpEndpoint } from "./endpoint.js";

// How the connector serves a project's own tools: beside its own, by the shape their file
// gives, and with one answer for a name that is not there and one that is withheld. Which
// are there is asked in services/assistant-calls.ts.

const BASE = new URL("https://metrics.example.com");
let given: unknown[];
let has: string[];
let opened: string[];
let listings: number;
let broken: Error | undefined;
beforeEach(() => {
  given = [];
  has = ["find_order", "query"];
  opened = [];
  listings = 0;
  broken = undefined;
});
const tool = (name: string): ProjectTool => ({
  name,
  title: "Find an order (The shop)",
  description: "Find one order.",
  reads: true,
  inputSchema: z.strictObject({ number: z.string().max(20) }),
  run: (input) => {
    given.push(input);
    return Promise.resolve({ from: "The shop", result: { state: "open" } });
  },
});
const calls: AssistantCalls = {
  list: () => {
    listings += 1;
    return Promise.resolve(has.map(tool));
  },
  open: (_principal, _request, name) => {
    opened.push(name);
    if (broken) return Promise.reject(broken);
    return Promise.resolve(has.includes(name) ? tool(name) : null);
  },
};
const app = new Hono<AppEnv>();
app.use(async (c, next) => {
  c.set("requestId", "r-1");
  await next();
});
app.all(
  "/api/mcp",
  mcpEndpoint(
    () =>
      Promise.resolve({
        kind: "person",
        id: "u-1",
        roles: [],
        attributes: {},
        via: "mcp",
        client_id: "c-1",
      }),
    resourcesFor(BASE).mcp,
    {
      catalog: {},
      search: {},
      queries: {},
      reports: {},
      links: {},
      logger: createLogger("error"),
      info: { name: "metrics-book", version: "1" },
      assistantCalls: calls,
    } as unknown as Parameters<typeof mcpEndpoint>[2],
  ),
);
type Answer = {
  result?: {
    isError?: boolean;
    structuredContent?: Record<string, unknown>;
    tools?: { name: string; title?: string; inputSchema: object }[];
  };
  error?: { code: number; message: string };
};
async function send(
  body: unknown,
  headers: Record<string, string> = {},
): Promise<Answer> {
  const response = await app.request(`${BASE.origin}/api/mcp`, {
    method: "POST",
    headers: {
      host: BASE.host,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify(body),
  });
  return (await response.json()) as Answer;
}
const rpc = (method: string, params: object = {}) => ({
  jsonrpc: "2.0",
  id: 1,
  method,
  params,
});
const call = (name: string, args: unknown = {}) =>
  send(rpc("tools/call", { name, arguments: args }));

it("lists them beside its own, which keep their names", async () => {
  const { result } = await send(rpc("tools/list"));
  const listed = result?.tools ?? [];
  expect(listed.filter(({ name }) => name === "query")).toHaveLength(1);
  expect(listed.find(({ name }) => name === "query")?.title).toBeUndefined();
  expect(listed.find(({ name }) => name === "find_order")).toMatchObject({
    title: "Find an order (The shop)",
    description: "Find one order.",
    inputSchema: {
      type: "object",
      properties: { number: { type: "string", maxLength: 20 } },
      required: ["number"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  });
});

it("asks which there are for the list alone, and never of a caller at another Host", async () => {
  await send(rpc("ping"));
  await call("find_order", { number: "1" });
  expect(listings).toBe(0);
  await send(rpc("tools/list"), { host: "evil.example" });
  expect(listings).toBe(0);
});

it("counts and answers each call of a batch as one sent alone, also beside a list", async () => {
  const answers = await send([
    rpc("tools/list"),
    ...[2, 3, 4].map((id) => ({
      ...rpc("tools/call", { name: "find_order", arguments: { number: "1" } }),
      id,
    })),
  ]);
  expect(answers).toHaveLength(4);
  expect(listings).toBe(1);
  // What opens a tool counts the call and asks who may use it.
  expect(opened).toEqual(["find_order", "find_order", "find_order"]);
  expect(given).toHaveLength(3);
});

it("calls one with what its file declares, and refuses the rest before it", async () => {
  expect((await call("find_order", { number: "1001" })).result).toMatchObject({
    structuredContent: { from: "The shop", result: { state: "open" } },
  });
  expect(given).toEqual([{ number: "1001" }]);
  for (const wrong of [{}, { number: 7 }, { number: "1", sql: "x" }, [], "x"])
    expect(
      (await call("find_order", wrong)).result,
      JSON.stringify(wrong),
    ).toMatchObject({
      isError: true,
      structuredContent: { code: "invalid_input" },
    });
  expect(given).toHaveLength(1);
});

it("answers a tool that is withheld as one that is not there", async () => {
  has = [];
  const withheld = await call("find_order", { number: "1" });
  expect(withheld.error?.code).toBe(-32602);
  expect(await call("no_such_tool")).toEqual(withheld);
  expect(opened).toEqual(["find_order", "no_such_tool"]);
});

it("answers a check that could not be made in the same words for every name", async () => {
  broken = new ServiceError(503, "unavailable", "Try again in a moment.");
  const one = await call("find_order", { number: "1" });
  expect(one.result).toMatchObject({
    isError: true,
    structuredContent: { code: "unavailable" },
  });
  expect(await call("no_such_tool")).toEqual(one);
});
