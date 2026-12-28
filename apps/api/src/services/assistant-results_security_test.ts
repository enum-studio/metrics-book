import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { alertFixture } from "../../test/alerts-fixture.js";
import {
  fixtureSemanticDigest,
  warmAnfraFixture,
} from "../../test/anfra-fixture.js";
import { tagWithheld } from "../../test/assistant-ceiling.js";
import { serveFlaggedRun } from "../../test/lineage-flags.js";
import { policiesBefore } from "../../test/policies-before.js";
import {
  authorizer as shipped,
  BASE,
  build,
  migrator,
  pool,
  signIn,
} from "../../test/service-account.js";
import { grantTimes } from "../../test/grant-times.js";
import { type Authorizer, createAuthorizer } from "../access/authorize.js";
import type { Connection, Principal } from "../access/principal.js";
import { createLogger } from "../log.js";
import type { SemanticEngine } from "../semantic/engine.js";
import { type KeptAnswerStore, keptAnswerStore } from "./kept-answer-store.js";
import { maskingKey, tagPolicy } from "./masking.js";
import { createQueryService } from "./query.js";
import { queryAnswerCache } from "./query-answers.js";
import { createQueryResultLinks } from "./query-result-links.js";
import { createQueryResultStore } from "./query-results-store.js";
import { createRateLimiter } from "./rate-limit.js";
import { DEFAULT_UI } from "./ui.js";

// The same person asks for the same numbers in their browser and through their
// assistant, on real Postgres, Cerbos and anfra. The project withholds the tag pii
// from assistants (docs/specs/2026-12-23-what-an-assistant-may-do.md). Whoever asks
// first, neither is ever served what was kept for the other.
const dataset = "ecommerce_sales";
const orders = "fct_orders_base__orders";
const TAGGED = `dbt_column:${orders}.customer_id`;
const DIMENSIONS = ["customer_id", "order_id"].map(
  (name) => `dimension:${orders}.${name}`,
);
const key = maskingKey("3c".repeat(32));
const pii = tagPolicy(
  "pii",
  "Identifies or contacts a single person, alone or with other columns.",
  { mask: "sha256", aggregates: "count_only" },
);
const aql = `explore { dimensions { c: ${orders}.customer_id } measures { n: count(${orders}.order_id) } }`;

const policies = policiesBefore({
  withheld: { "assistant.yaml": tagWithheld("pii") },
});
let fixture: Awaited<ReturnType<typeof alertFixture>>;
let engine: SemanticEngine;
let ceiling: Authorizer;
beforeAll(async () => {
  fixture = await alertFixture();
  engine = (await warmAnfraFixture()).engine;
  ceiling = createAuthorizer(policies.url("withheld"));
  await migrator.query(
    "update catalog_node set attrs=jsonb_set(attrs,'{row_scoped}','false'::jsonb) where id=$1",
    [`dataset:${dataset}`],
  );
  await migrator.query(
    `insert into catalog_node (id, kind, layer, name, attrs, datasets)
     values ($1, 'dbt_column', 'mart', 'customer_id', '{"policy_tags":["pii"]}'::jsonb, array[$2])`,
    [TAGGED, dataset],
  );
  await migrator.query(
    `insert into catalog_node (id, kind, layer, name, attrs, datasets)
     select id, 'dimension', 'semantic', split_part(id, '.', 2), '{}'::jsonb, array[$2]
       from unnest($1::text[]) as id`,
    [DIMENSIONS, dataset],
  );
}, 180_000);
afterAll(async () => {
  await migrator.query("delete from catalog_node where id = any($1::text[])", [
    [TAGGED, ...DIMENSIONS],
  ]);
  await fixture.close();
});

/** One api process, with a memory of its own. */
function apiProcess(
  authorizer: Authorizer = ceiling,
  keptAnswers?: KeptAnswerStore,
) {
  return createQueryService({
    ui: DEFAULT_UI,
    pool,
    results: createQueryResultStore(pool),
    catalog: {
      ...fixture.datasets,
      semanticSourceDigest: fixtureSemanticDigest(),
      rowRules: () => [],
      rowJoins: () => [],
    },
    authorizer,
    audit: fixture.audit,
    engine,
    limiter: createRateLimiter(pool, { limit: 1000, windowSeconds: 86400 }),
    publicBaseUrl: new URL(BASE),
    maskingKey: key,
    queryAnswers: queryAnswerCache(),
    ...(keptAnswers && { keptAnswers }),
    tagPolicies: () => Promise.resolve(new Map([[pii.tag, pii]])),
  });
}
type Queries = ReturnType<typeof apiProcess>;

const inBrowser = (id: string, session: string = randomUUID()): Principal => ({
  kind: "person",
  id,
  client_id: null,
  via: "browser",
  roles: ["viewer", "pii_reader"],
  attributes: {},
  connection: { kind: "session", id: session },
});
/** The same person, through a sign-in they gave away. */
const through = (
  person: Principal,
  connection: Connection,
  via: Principal["via"] = "mcp",
): Principal => ({
  ...person,
  via,
  client_id: connection.id,
  connection,
});
const oauth = (id: string, sessionId = "s"): Connection => ({
  kind: "oauth",
  id,
  sessionId,
  ...grantTimes(3_600_000),
});
const DOORS: [string, (person: Principal) => Principal][] = [
  ["the connector", (person) => through(person, oauth("connector"))],
  ["mb", (person) => through(person, oauth("mb-cli"), "api")],
  [
    "a personal api key",
    (person) => through(person, { kind: "api_key", id: "key" }, "api"),
  ],
];

const ask = (queries: Queries, principal: Principal) =>
  queries.queryDataset(principal, { dataset, aql, limit: 20 });
const hash = /^h_[0-9a-f]{16}$/;
function expectClear(answer: Awaited<ReturnType<typeof ask>>) {
  const values = answer.result.records.map(([value]) => value);
  expect(values.length).toBeGreaterThan(0);
  expect(
    values.some((value) => typeof value === "string" && hash.test(value)),
  ).toBe(false);
  expect(answer.masked_fields).toBeUndefined();
}
function expectMasked(
  answer: Pick<Awaited<ReturnType<typeof ask>>, "result" | "masked_fields">,
) {
  const values = answer.result.records.map(([value]) => value);
  expect(values.length).toBeGreaterThan(0);
  for (const value of values) if (value !== null) expect(value).toMatch(hash);
  // The answer says what it holds back, as for a person without the right.
  expect(answer.masked_fields).toEqual([
    expect.objectContaining({ field: "c", tag: "pii", mask: "sha256" }),
  ]);
}
const refusal = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (error: unknown) => error,
  );
const csv = async (iterable: AsyncIterable<Uint8Array>) => {
  const chunks: string[] = [];
  for await (const chunk of iterable)
    chunks.push(Buffer.from(chunk).toString("utf8"));
  return chunks.join("").trim().split("\r\n");
};
const CHANGED = { status: 403, code: "stored_result_masking_changed" };

describe.each(DOORS)("a person and their assistant through %s", (_, door) => {
  it("get the same answer while the project's ceiling is the shipped one", async () => {
    const queries = apiProcess(shipped);
    const person = inBrowser(randomUUID());
    expectClear(await ask(queries, person));
    expectClear(await ask(queries, door(person)));
  });

  it("are each answered for themselves in memory, whoever asks first", async () => {
    const served = await serveFlaggedRun(migrator);
    try {
      const person = inBrowser(randomUUID());
      const first = apiProcess();
      expectClear(await ask(first, person));
      expectMasked(await ask(first, door(person)));
      expectClear(await ask(first, person));
      const other = apiProcess();
      expectMasked(await ask(other, door(person)));
      expectClear(await ask(other, person));
      expectMasked(await ask(other, door(person)));
    } finally {
      await served.drop();
    }
  });

  it("read a result by its id only as each may", async () => {
    const queries = apiProcess();
    const person = inBrowser(randomUUID());
    const clear = await ask(queries, person);
    for (const read of [
      () => queries.readQueryPage(door(person), clear.result_id, {}),
      () => queries.downloadQueryResult(door(person), clear.result_id),
    ])
      expect(await refusal(read())).toMatchObject(CHANGED);
    // What the assistant asked for was stored masked, and stays so for its person.
    const masked = await ask(queries, door(person));
    expectMasked(await queries.readQueryPage(person, masked.result_id, {}));
    expectMasked(
      await queries.readQueryPage(door(person), masked.result_id, {}),
    );
  });
});

describe("answers kept in the database", () => {
  beforeEach(async () => {
    await migrator.query("delete from kept_answer");
  });
  const store = () =>
    keptAnswerStore({
      pool,
      compiler: () => Promise.resolve("anfra test; week 1"),
      maskingKey: key,
      logger: createLogger("error", () => undefined),
    });

  it.each(["the person", "the assistant"])(
    "are never the other's when %s asked before a restart",
    async (first) => {
      const served = await serveFlaggedRun(migrator);
      try {
        const person = inBrowser(randomUUID());
        const assistant = through(person, oauth("connector"));
        const both = [
          { who: person, expected: expectClear },
          { who: assistant, expected: expectMasked },
        ];
        const order = first === "the person" ? both : both.toReversed();
        for (const { who, expected } of order) {
          // Each in a process of its own, so only the database is shared.
          const kept = store();
          expected(await ask(apiProcess(ceiling, kept), who));
          await kept.flush();
        }
        for (const { who, expected } of order)
          expected(await ask(apiProcess(ceiling, store()), who));
        // Nothing in the clear is kept at rest for either.
        const { rows } = await migrator.query<{ body: unknown }>(
          "select body from kept_answer where kind = 'rows'",
        );
        expect(rows).toHaveLength(1);
      } finally {
        await served.drop();
      }
    },
  );
});

describe("a CSV link an assistant was given", () => {
  const built = build([]);
  const clients: string[] = [];
  afterAll(async () => {
    await migrator.query("delete from oauth_client where client_id = any($1)", [
      clients,
    ]);
  });

  /** A person with a browser session, and a connector they gave their consent. */
  async function connected() {
    const cookie = await signIn(built, ["viewer", "pii_reader"]);
    const session = await built.auth.api.getSession({
      headers: new Headers({ cookie }),
    });
    if (!session) throw new Error("Missing test session");
    const person = inBrowser(session.user.id, session.session.id);
    const client = `assistant_${randomUUID()}`;
    clients.push(client);
    await migrator.query(
      "insert into oauth_client (id, client_id, redirect_uris) values ($1, $1, '{}')",
      [client],
    );
    await migrator.query(
      "insert into oauth_consent (id, client_id, user_id, scopes, created_at, updated_at) values ($1,$1,$2,'{metrics:read}',now(),now())",
      [client, person.id],
    );
    const connection = oauth(client, session.session.id);
    const links = createQueryResultLinks({ pool, auth: built.auth });
    const assistant = through(person, connection);
    return {
      person,
      assistant,
      /** Whoever opens the link the assistant was given for this result. */
      opened: async (result: string) => {
        const { url } = await links.mint(result, assistant, connection);
        const token = url.split("/").at(-1)?.slice(0, -4) ?? "";
        const found = await links.resolve(token);
        if (!found) throw new Error("The link does not resolve");
        expect(found.principal.connection).toEqual(connection);
        return found.principal;
      },
    };
  }

  it("is masked, and never opens the person's own result", async () => {
    const queries = apiProcess();
    const { person, assistant, opened } = await connected();
    const masked = await ask(queries, assistant);
    const [header, ...lines] = await csv(
      await queries.downloadQueryResult(
        await opened(masked.result_id),
        masked.result_id,
      ),
    );
    expect(header).toBe("c,n");
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(line).toMatch(/^(h_[0-9a-f]{16})?,\d+$/);

    const clear = await ask(queries, person);
    expect(
      await refusal(
        queries.downloadQueryResult(
          await opened(clear.result_id),
          clear.result_id,
        ),
      ),
    ).toMatchObject(CHANGED);
  });

  it("is refused once the ceiling is lower than when it was made", async () => {
    const { assistant, opened } = await connected();
    const before = await ask(apiProcess(shipped), assistant);
    expectClear(before);
    const reader = await opened(before.result_id);
    expect(
      await csv(
        await apiProcess(shipped).downloadQueryResult(reader, before.result_id),
      ),
    ).not.toHaveLength(0);
    expect(
      await refusal(apiProcess().downloadQueryResult(reader, before.result_id)),
    ).toMatchObject(CHANGED);
  });
});
