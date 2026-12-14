import { readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Principal } from "../access/principal.js";
import {
  AnfraError,
  CompiledColumnsChanged,
  createAnfraSender,
  createAnfraStreamSender,
  createSemanticEngine,
  SemanticRefusal,
} from "./engine.js";
import {
  canonicalJson,
  hasLimitDirective,
  planOutputNames,
  RunnableSql,
  type CompiledColumn,
} from "./runnable-sql.js";

// AGENTS.md rule 4's one exception (docs/specs/2026-12-13-run-compiled-sql.md):
// the only SQL that leaves the api is SQL anfra compiled for the same request,
// handed over as a RunnableSql, on the served data source, with nothing else
// in the body. A stand-in anfra answers, so every refusal below is the api's.

const SQL = `select "c"."country" as "country", sum("o"."net") as "net_sales" from marts.o`;
const asked = {
  dataset: "ecommerce_sales",
  aql: "explore { dimensions { country: c.country } measures { net_sales } }",
  input: undefined,
};
const column = (name: string, isMeasure: boolean): CompiledColumn => ({
  name,
  fieldName: isMeasure ? "total_net_sales" : "shipping_country",
  modelId: "orders",
  label: isMeasure ? "Net sales" : "Country",
  adhoc: false,
  isMeasure,
  ...(isMeasure && { aggregation: "sum" }),
  semantic_type: isMeasure ? "number" : "text",
});
const COLUMNS = [column("country", false), column("net_sales", true)];

/** What anfra says of a SQL run's column: its name and types, nothing else. */
const bare = (name: string, arrow: string) => ({
  name,
  fieldName: name,
  label: name,
  adhoc: true,
  isMeasure: false,
  arrow_type: { type: arrow, label: arrow },
  db_type: "T",
});
const header = {
  type: "header",
  fields: ["country", "net_sales"],
  columns: [bare("country", "utf8"), bare("net_sales", "floating_point")],
};
const compiledEvent = { type: "compiled", sql: SQL };
const rest = [
  { type: "rows", records: [["DK", "12.5"]] },
  { type: "summary", has_more: false, timings: { steps: [], end_ms: 1 } },
  { type: "end", status: "succeeded" },
];

const received: { url: string; body: Record<string, unknown> }[] = [];
let events: unknown[];
let refusal: { status: number; body: unknown } | undefined;
const anfra = createServer((request, response) => {
  let text = "";
  request.on("data", (chunk: Buffer) => (text += chunk.toString()));
  request.on("end", () => {
    received.push({
      url: request.url ?? "",
      body: JSON.parse(text) as Record<string, unknown>,
    });
    if (refusal !== undefined) {
      response.writeHead(refusal.status, {
        "content-type": "application/json",
      });
      response.end(JSON.stringify(refusal.body));
      return;
    }
    if (request.url === "/api/core.query.compile") {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ sql: SQL, aql: "", columns: COLUMNS }));
      return;
    }
    response.setHeader("content-type", "application/x-ndjson");
    response.end(events.map((event) => JSON.stringify(event)).join("\n"));
  });
});
let options: Parameters<typeof createSemanticEngine>[0];
beforeAll(async () => {
  await new Promise<void>((listening) =>
    anfra.listen(0, "127.0.0.1", listening),
  );
  const address = anfra.address();
  if (address === null || typeof address === "string")
    throw new Error("the stand-in anfra did not open a port");
  options = {
    anfraUrl: new URL(`http://127.0.0.1:${String(address.port)}`),
    timeoutMs: 2000,
    weekStarts: "monday",
  };
});
afterAll(() => {
  anfra.closeAllConnections();
  anfra.close();
});
beforeEach(() => {
  received.length = 0;
  refusal = undefined;
  events = [compiledEvent, header, ...rest];
});

const principal: Principal = {
  kind: "person",
  id: "user_1",
  roles: ["viewer"],
  attributes: {},
  via: "api",
  client_id: null,
};

/** One run, and everything of it a caller could have seen. */
async function run(
  sql: unknown,
  over: {
    aql?: string;
    dataset?: string;
    input?: object;
    rowScoped?: boolean;
    verifyPlan?: ((sql: string) => Promise<void>) | undefined;
  } = {},
) {
  const { runCompiled } = createSemanticEngine(options);
  if (runCompiled === undefined) throw new Error("runCompiled is missing");
  const seen = { headers: 0, rows: [] as unknown[], verified: [] as string[] };
  const { rowScoped = false, ...request } = over;
  const answer = await runCompiled(
    principal,
    {
      ...asked,
      limit: 100,
      maxBytes: 1024 * 1024,
      signal: AbortSignal.timeout(2000),
      verifyPlan: (text: string) => {
        seen.verified.push(text);
        return Promise.resolve();
      },
      onHeader: () => {
        seen.headers += 1;
        return Promise.resolve();
      },
      ...request,
      rowScoped,
      run: sql as RunnableSql,
    } as Parameters<typeof runCompiled>[1],
    (batch) => {
      seen.rows.push(...batch);
      return Promise.resolve();
    },
  ).then(
    (value) => ({ value, error: undefined }),
    (error: unknown) => ({ value: undefined, error }),
  );
  return { ...answer, seen };
}
const fromAnfra = () => RunnableSql.fromCompile(asked, SQL, COLUMNS);

describe("the one body that carries SQL", () => {
  it("holds anfra's own compile on the served data source and nothing else", async () => {
    const engine = createSemanticEngine(options);
    const compiled = await engine.compile(asked);
    received.length = 0;
    const { value, seen } = await run(compiled.run);
    expect(received).toEqual([
      {
        url: "/api/core.query",
        body: { query: SQL, lang: "sql", data_source: "serve" },
      },
    ]);
    expect(value?.sql).toBe(SQL);
    expect(seen.verified).toEqual([SQL]);
    expect(seen.rows).toEqual([["DK", "12.5"]]);
  });

  it("takes no copy, look-alike or string, and sends nothing for one", async () => {
    const real = fromAnfra();
    const evil = "select secret from marts.other";
    const prototype = Object.getPrototypeOf(real) as object;
    const copies: unknown[] = [
      evil,
      { sql: evil, columns: COLUMNS, origin: "compiled" },
      Object.assign({}, real, {
        sql: evil,
        compiledFor: () => true,
        origin: "compiled",
      }),
      Object.create(prototype),
      Object.create(real, { sql: { value: evil } }),
      new Proxy(real, { get: (_, name) => (name === "sql" ? evil : true) }),
      structuredClone({ sql: evil }),
      null,
      undefined,
    ];
    for (const copy of copies) {
      const { error } = await run(copy);
      expect(error, typeof copy).toBeInstanceOf(Error);
      expect(RunnableSql.is(copy)).toBe(false);
    }
    expect(received).toEqual([]);
    expect(RunnableSql.is(real)).toBe(true);
  });

  it("holds SQL nothing can change after it was made", () => {
    const columns = COLUMNS.map((each) => ({ ...each }));
    const real = RunnableSql.fromCompile(asked, SQL, columns);
    const [first] = columns;
    if (first === undefined) throw new Error("no column");
    first.name = "renamed";
    expect(real.columns[0]?.name).toBe("country");
    expect(() => {
      (real as unknown as { sql: string }).sql = "select 2";
    }).toThrow(TypeError);
    expect(() => {
      (real.columns[0] as { name: string }).name = "renamed";
    }).toThrow(TypeError);
    expect(real.sql).toBe(SQL);
    // A log line or an error body never holds the SQL.
    expect(JSON.stringify({ real })).not.toContain("select");
  });

  it("runs SQL only for the dataset, AQL and input it was compiled for", async () => {
    for (const other of [
      { dataset: "ecommerce_profit" },
      { aql: `${asked.aql} ` },
      {
        input: {
          filters: [{ field: "o.country", operator: "is", values: ["DK"] }],
        },
      },
    ]) {
      const { error } = await run(fromAnfra(), other);
      expect(error).toBeInstanceOf(SemanticRefusal);
    }
    expect(received).toEqual([]);
  });

  it("refuses SQL read back from Postgres for a reader with row rules", async () => {
    const stored = RunnableSql.fromStore(asked, SQL, COLUMNS);
    const { error } = await run(stored, { rowScoped: true });
    expect(error).toBeInstanceOf(SemanticRefusal);
    expect(received).toEqual([]);
    expect((await run(stored)).error).toBeUndefined();
    expect((await run(fromAnfra(), { rowScoped: true })).error).toBeUndefined();
  });

  it("refuses a run with no proof of its plan, and one with a limit: directive", async () => {
    expect(
      (await run(fromAnfra(), { verifyPlan: undefined })).error,
    ).toBeInstanceOf(SemanticRefusal);
    const limited = { ...asked, aql: `${asked.aql} limit: 5` };
    expect(
      (
        await run(RunnableSql.fromCompile(limited, SQL, COLUMNS), {
          aql: limited.aql,
        })
      ).error,
    ).toBeInstanceOf(SemanticRefusal);
    expect(received).toEqual([]);
  });

  it("refuses AQL the AQL run would refuse, such as a constant too wide for a row", async () => {
    const wide = {
      ...asked,
      aql: `explore { dimensions { d: '${"x".repeat(20_000)}' } measures { net_sales } }`,
    };
    const { error } = await run(RunnableSql.fromCompile(wide, SQL, COLUMNS), {
      aql: wide.aql,
    });
    expect(error).toBeInstanceOf(SemanticRefusal);
    expect(received).toEqual([]);
  });

  it("leaves every other way to anfra refusing SQL and a data source", async () => {
    for (const body of [
      { dataset: "ecommerce_sales", query: SQL, lang: "sql" },
      { query: SQL, lang: "sql", data_source: "serve" },
      {
        dataset: "ecommerce_sales",
        query: "explore {}",
        lang: "aql",
        data_source: "serve",
      },
    ]) {
      await expect(
        createAnfraSender(options)("/core.query", body),
      ).rejects.toBeInstanceOf(SemanticRefusal);
      await expect(
        createAnfraStreamSender(options)("/core.query", body, 10),
      ).rejects.toBeInstanceOf(SemanticRefusal);
      await expect(
        createAnfraSender(options)("/core.query.compile", body),
      ).rejects.toBeInstanceOf(SemanticRefusal);
    }
    expect(received).toEqual([]);
  });
});

describe("an answer to compiled SQL", () => {
  it("reads as the AQL run's does: the compile's columns, the run's types", async () => {
    const { value } = await run(fromAnfra());
    expect(value?.queryColumns).toEqual([
      {
        ...COLUMNS[0],
        arrow_type: { type: "utf8", label: "utf8" },
        db_type: "T",
      },
      {
        ...COLUMNS[1],
        arrow_type: { type: "floating_point", label: "floating_point" },
        db_type: "T",
      },
    ]);
    expect(value?.columns).toEqual([
      { name: "country", type: "string" },
      { name: "net_sales", type: "number" },
    ]);
  });

  it("is refused before its header or a row is read when a name, the order or the count differs", async () => {
    const [country, net] = header.columns;
    for (const changed of [
      { fields: ["net_sales", "country"], columns: [net, country] },
      { fields: ["country", "Net_sales"], columns: header.columns },
      {
        fields: header.fields,
        columns: [country, { ...net, name: "customer_id" }],
      },
      { fields: ["country"], columns: [country] },
      {
        fields: [...header.fields, "email"],
        columns: [...header.columns, bare("email", "utf8")],
      },
    ]) {
      events = [compiledEvent, { ...header, ...changed }, ...rest];
      const { error, seen } = await run(fromAnfra());
      expect(error).toBeInstanceOf(CompiledColumnsChanged);
      expect(seen).toMatchObject({ headers: 0, rows: [] });
    }
  });

  it("is refused before a row when anfra says it runs other SQL, or the proof refuses", async () => {
    events = [{ ...compiledEvent, sql: `${SQL} limit 1` }, header, ...rest];
    const other = await run(fromAnfra());
    expect(other.error).toBeInstanceOf(Error);
    expect(other.seen).toMatchObject({ headers: 0, rows: [] });
    events = [compiledEvent, header, ...rest];
    const refused = await run(fromAnfra(), {
      verifyPlan: () => Promise.reject(new Error("unproved")),
    });
    expect(refused.error).toMatchObject({ message: "unproved" });
    expect(refused.seen).toMatchObject({ headers: 0, rows: [] });
  });

  it("never echoes the SQL in an error as if the caller had sent it", async () => {
    refusal = {
      status: 422,
      body: {
        error: {
          code: "query_failed",
          message: `Conversion Error: could not read 'ZZ' near ${SQL}`,
          request_id: "req_1",
        },
      },
    };
    // 'ZZ' is a literal of the SQL alone: no caller sent it.
    const { error } = await run(
      RunnableSql.fromCompile(asked, `${SQL} where 'ZZ' <> ''`, COLUMNS),
    );
    if (!(error instanceof AnfraError)) throw new Error("expected a refusal");
    const told = JSON.stringify([error, String(error), error.detail()]);
    expect(error.detail()).toBeDefined();
    expect(told).not.toContain("ZZ");
    expect(told).not.toContain("sum(");
  });
});

describe("where SQL that may run is made and sent", () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const sources = readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter(
      (file) =>
        /\.tsx?$/u.test(file) &&
        !/(?:\.test|_security_test|\.d)\.tsx?$/u.test(file),
    )
    .map((file) => ({ file, text: readFileSync(`${root}${file}`, "utf8") }));
  const holding = (pattern: RegExp) =>
    sources
      .filter(({ text }) => pattern.test(text))
      .map(({ file }) => file)
      .sort();

  it("is one module each: anfra's compile answer, the checked row, the one sender", () => {
    expect(holding(/RunnableSql\s*\.\s*fromCompile\b/u)).toEqual([
      "semantic/engine.ts",
    ]);
    expect(holding(/RunnableSql\s*\.\s*fromStore\b/u)).toEqual([
      "services/compiled-sql-store.ts",
    ]);
    expect(holding(/lang:\s*["'`]sql["'`]/u)).toEqual(["semantic/engine.ts"]);
    expect(holding(/\bdata_source:\s*SERVED_DATA_SOURCE/u)).toEqual([
      "semantic/engine.ts",
      "services/compiled-sql-store.ts",
    ]);
    // Called by the governed read alone; timing.ts only measures it.
    expect(holding(/\brunCompiled\b/u)).toEqual([
      "http/timing.ts",
      "semantic/engine.ts",
      "semantic/runnable-sql.ts",
      "services/query.ts",
    ]);
  });
});

describe("what decides that SQL may run", () => {
  it("reads anfra's limit: directive as anfra reads it", () => {
    for (const aql of [
      "explore { measures { n } } limit: 5",
      "explore { measures { n } }\n  limit: 10",
      "explore { measures { n } } limit:",
    ])
      expect(hasLimitDirective(aql), aql).toBe(true);
    expect(hasLimitDirective("explore { measures { limit: count(x) } }")).toBe(
      false,
    );
  });

  it("reads a plan's output names in order, and none it is unsure of", async () => {
    expect(await planOutputNames(SQL)).toEqual(["country", "net_sales"]);
    expect(
      await planOutputNames(
        `with a as (select 1 as x) select a.x, "Y" from a union all select 1, 2`,
      ),
    ).toEqual(["x", "Y"]);
    for (const unsure of [
      "select * from marts.o",
      "select o.* from marts.o",
      "select count(1) from marts.o",
      "select 1 as a; select 2 as b",
      "update marts.o set a = 1",
      "select from",
    ])
      expect(await planOutputNames(unsure), unsure).toBeUndefined();
  });

  it("reads a value the same whatever order its keys came in", () => {
    expect(canonicalJson({ b: [{ d: 1, c: 2 }], a: undefined })).toBe(
      canonicalJson({ b: [{ c: 2, d: 1 }] }),
    );
    expect(canonicalJson({ a: ["1", "2"] })).not.toBe(
      canonicalJson({ a: ["2", "1"] }),
    );
  });
});
