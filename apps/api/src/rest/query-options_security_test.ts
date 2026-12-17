import { Hono } from "hono";
import { expect, it } from "vitest";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import type { QueryService } from "../services/query.js";
import type { QueryResultLinks } from "../services/query-result-links.js";
import { governedInput } from "./query-options.js";
import { queryInput } from "./validation.js";
import { queryRoutes } from "./query.js";

const base = { filters: [], conditions: [], sorts: [], dateDrills: [] };

it("drops the SDK's options when they name what the api already does", () => {
  expect(
    governedInput(
      { ...base, timezone: "Etc/UTC", weekStartDay: "monday", seeds: {} },
      "monday",
    ),
  ).toEqual({ input: base });
  expect(governedInput({ ...base, timezone: "UTC" }, "sunday")).toEqual({
    input: base,
  });
  expect(governedInput(undefined, "monday")).toEqual({ input: undefined });
});

it.each([
  [{ timezone: "Europe/Copenhagen" }, "input.timezone", "Europe/Copenhagen"],
  [{ weekStartDay: "sunday" as const }, "input.weekStartDay", "sunday"],
  [
    { seeds: { referenceTime: "2026-12-13T00:00:30.000Z" } },
    "input.seeds.referenceTime",
    "2026-12-13T00:00:30.000Z",
  ],
])(
  "refuses %j with the field, the value, the rule and a suggestion",
  (option, field, value) => {
    const refused = governedInput({ ...base, ...option }, "monday");
    if (!("refusal" in refused)) throw new Error("Expected a refusal");
    expect(refused.refusal).toMatchObject({ field, value });
    expect(refused.refusal.rule.trim()).not.toBe("");
    expect(refused.refusal.suggestion.trim()).not.toBe("");
  },
);

const resource = { url: "http://localhost/api/v1" } as unknown as Resource;
function route(weekStarts: string) {
  const seen: unknown[] = [];
  const queries = {
    weekStarts,
    queryDataset(_principal: unknown, input: unknown) {
      seen.push(input);
      return Promise.reject(new Error("stop here"));
    },
  } as unknown as QueryService;
  const authenticate = (() =>
    Promise.resolve({ kind: "anonymous" })) as unknown as Authenticate;
  const app = new Hono().route(
    "/api/v1",
    queryRoutes(authenticate, resource, queries, {} as QueryResultLinks),
  );
  const send = (body: string) =>
    app.request("http://localhost/api/v1/query", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "http://localhost",
      },
      body,
    });
  const post = (input: Record<string, unknown>) =>
    send(
      JSON.stringify({
        dataset: "sales",
        aql: "explore { measures { net_sales } }",
        input: { ...base, ...input },
      }),
    );
  return { post, send, seen };
}

it("sends the query service an input with none of the SDK's options", async () => {
  const { post, seen } = route("monday");
  await post({ timezone: "UTC", weekStartDay: "monday", seeds: {} });
  expect(seen).toHaveLength(1);
  expect(seen[0]).toMatchObject({ dataset: "sales", input: base });
  expect(JSON.stringify(seen[0])).not.toMatch(/timezone|weekStartDay|seeds/u);
});

it("answers a refused option as invalid_input and runs nothing", async () => {
  const { post, seen } = route("monday");
  const answer = await post({ timezone: "Asia/Tokyo" });
  expect(answer.status).toBe(400);
  expect(await answer.json()).toMatchObject({
    error: "invalid_input",
    field: "input.timezone",
    value: "Asia/Tokyo",
  });
  expect(seen).toHaveLength(0);
  const seeded = await post({
    seeds: { referenceTime: "2026-12-13T00:00:00.000Z" },
  });
  expect(seeded.status).toBe(400);
  const other = await post({ extra: true });
  expect(other.status).toBe(400);
  expect(seen).toHaveLength(0);
});

it("refuses keys the widened route shape does not name", async () => {
  const { post, send, seen } = route("monday");
  const prototype = await send(
    '{"dataset":"sales","aql":"explore { measures { net_sales } }","input":{"filters":[],"conditions":[],"sorts":[],"dateDrills":[],"__proto__":{"timezone":"Asia/Tokyo"}}}',
  );
  expect(prototype.status).toBe(400);
  expect((await post({ seeds: { foo: 1 } })).status).toBe(400);
  expect((await post({ weekStartDay: "Monday" })).status).toBe(400);
  expect((await post({ TimeZone: "UTC" })).status).toBe(400);
  expect(seen).toHaveLength(0);
});

it("hands the query service an input the strict shape of MCP and page exports accepts", async () => {
  const { post, seen } = route("monday");
  await post({ timezone: "UTC", weekStartDay: "monday", seeds: {} });
  expect(queryInput.safeParse(seen[0]).success).toBe(true);
});

it("leaves the shared query input strict for every other caller", () => {
  for (const option of [
    { timezone: "UTC" },
    { weekStartDay: "monday" },
    { seeds: {} },
  ])
    expect(
      queryInput.safeParse({
        dataset: "sales",
        aql: "explore { measures { net_sales } }",
        input: { ...base, ...option },
      }).success,
    ).toBe(false);
});
