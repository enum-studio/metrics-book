import { expect, it } from "vitest";
import type { Principal } from "../access/principal.js";
import { createEntityLookup } from "./entity-lookup.js";
import type { QueryAnswer, QueryInput, QueryService } from "./query.js";
import type { RateLimiter } from "./rate-limit.js";
import { notFound, ServiceError } from "./service-error.js";

const reader = {
  kind: "person",
  id: "u1",
  roles: ["viewer"],
  attributes: {},
  via: "browser",
  client_id: null,
} satisfies Principal;
const key = {
  dataset: "sales",
  dimension: "products.product",
  value: "SKU-1",
};

/** A query service whose page query answers `answer`, and what it was asked. */
function queries(
  answer: () => Promise<Partial<QueryAnswer<string | null>>>,
  allowed = true,
) {
  const asked: { principal: Principal; input: QueryInput; options: object }[] =
    [];
  const service = {
    queryDataset: () => Promise.reject(new Error("stores a result")),
    queryPageDataset: (
      principal: Principal,
      input: QueryInput,
      options: object,
    ) => {
      asked.push({ principal, input, options });
      return answer();
    },
  } as unknown as Pick<QueryService, "queryDataset" | "queryPageDataset">;
  const taken: unknown[][] = [];
  const limiter = {
    take: (...asked: unknown[]) => {
      taken.push(asked.slice(1));
      return Promise.resolve(
        allowed ? { allowed } : { allowed, retryAfter: 30 },
      );
    },
  } as unknown as RateLimiter;
  return { lookup: createEntityLookup(() => service, limiter), asked, taken };
}
const rows =
  (records: unknown[][], masked: string[] = []) =>
  () =>
    Promise.resolve({
      result: { fields: ["entity_key"], records },
      ...(masked.length > 0 && {
        masked_fields: masked.map((field) => ({ field })),
      }),
    } as unknown as Partial<QueryAnswer<string | null>>);

it("looks the key up as the reader, alone: no period and no other filter, one row", async () => {
  const { lookup, asked } = queries(rows([["SKU-1"]]));
  expect(await lookup(reader, key, "request-1")).toBe(true);
  expect(asked).toEqual([
    {
      principal: reader,
      input: {
        dataset: "sales",
        aql: "explore { dimensions { entity_key: products.product } }",
        limit: 1,
        page_size: 1,
        input: {
          filters: [
            { field: "products.product", operator: "is", values: ["SKU-1"] },
          ],
          conditions: [],
          sorts: [],
          dateDrills: [],
        },
      },
      options: {
        prepaid: expect.anything() as unknown,
        requestId: "request-1",
      },
    },
  ]);
});

// The lookup pays as a page read does, never a token of its own per query.
it("pays a browser session's lookup, a hover prefetch's too, from the browser bucket, and anyone else's from the query bucket", async () => {
  const session = {
    ...reader,
    connection: { kind: "session", id: "s1" },
  } as const;
  const prefetch = { ...session, prefetch: { id: "p1" } };
  for (const [principal, bucket] of [
    [reader, ["query", "dataset_query"]],
    [session, ["browser_read", undefined]],
    [prefetch, ["browser_read", "prefetch"]],
  ] as const) {
    const { lookup, taken } = queries(rows([["SKU-1"]]));
    expect(await lookup(principal, key)).toBe(true);
    expect(taken).toEqual([bucket]);
  }
});

// Its place on the list of files that pay ahead (goals_security_test.ts) rests
// on this: it holds no receipt before a token is paid.
it("refuses a reader with no tokens left, before any query", async () => {
  const session = {
    ...reader,
    connection: { kind: "session", id: "s1" },
  } as const;
  for (const principal of [reader, session]) {
    const { lookup, asked, taken } = queries(rows([["SKU-1"]]), false);
    await expect(lookup(principal, key)).rejects.toMatchObject({
      status: 429,
      code: "rate_limited",
    });
    expect(taken).toHaveLength(1);
    expect(asked).toEqual([]);
  }
});

it("finds no entity where no row comes back, as a key no row has and a key a row rule hides both do", async () => {
  const { lookup } = queries(rows([]));
  expect(await lookup(reader, key)).toBe(false);
});

it("finds no entity whose key the reader sees only masked", async () => {
  const { lookup } = queries(rows([["9f2c"]], ["entity_key"]));
  expect(await lookup(reader, key)).toBe(false);
});

it("finds no entity where the lookup is refused, and passes on a failure that says nothing of the key", async () => {
  for (const refusal of [
    notFound("not_found"),
    new ServiceError(403, "forbidden", "Refused."),
    new ServiceError(400, "invalid_query", "Not a value of the field."),
  ]) {
    const { lookup } = queries(() => Promise.reject(refusal));
    expect(await lookup(reader, key), refusal.code).toBe(false);
  }
  for (const failure of [
    new ServiceError(503, "engine_unavailable", "Down."),
    new ServiceError(429, "rate_limited", "Slow down.", 30),
    new Error("socket hang up"),
  ]) {
    const { lookup } = queries(() => Promise.reject(failure));
    await expect(lookup(reader, key)).rejects.toBe(failure);
  }
});
