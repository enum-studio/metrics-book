import { DEFAULT_UI } from "./ui.js";
import { createQueryResultStore } from "./query-results-store.js";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import { createAuditLog } from "../audit/audit-log.js";
import { type Authorizer, createAuthorizer } from "../access/authorize.js";
import { loadDatasetCatalog } from "../access/catalog.js";
import type { Principal } from "../access/principal.js";
import type { SemanticEngine } from "../semantic/engine.js";
import { createQueryService, ServiceError } from "./query.js";
import { createRateLimiter } from "./rate-limit.js";
import { CHUNK, visibleDatasets } from "./visibility.js";
import {
  datasetAttributes,
  writeProjectCatalog,
} from "../../test/project-catalog.js";

vi.setConfig({ testTimeout: 60_000 });

const PREFIX = `visibility-test-${randomUUID()}-`;
const api = new pg.Pool({ connectionString: roleUrl("api_rw") });
const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const migrator = new pg.Pool({ connectionString: roleUrl("migrator") });
afterAll(async () => {
  // Neither api_rw nor audit_writer may delete these; the migrator owns them.
  for (const statement of [
    "delete from audit_event where principal_id like $1",
    "delete from query_rate where principal_id like $1",
  ])
    await migrator.query(statement, [`${PREFIX}%`]);
  await Promise.all([api.end(), auditPool.end(), migrator.end()]);
});

type Kind = "open" | "restricted" | "untagged";
const TAGS: Record<Kind, string[]> = {
  open: ["domain:sales"],
  // The project declares finance restricted.
  restricted: ["domain:finance"],
  untagged: [],
};

// Three real kinds of dataset, then 120 more so the list spans three chunks.
const KINDS = new Map<string, Kind>([
  ["open_sales", "open"],
  ["restricted_finance", "restricted"],
  ["untagged", "untagged"],
]);
const ORDER: Kind[] = ["open", "restricted", "untagged"];
for (let index = 0; index < 120; index++)
  KINDS.set(`fake_${String(index).padStart(3, "0")}`, ORDER[index % 3] as Kind);

const project = mkdtempSync(join(tmpdir(), "mb-visibility-"));
writeProjectCatalog(
  project,
  {
    datasets: [...KINDS].map(([name, kind]) => ({
      name,
      tags: TAGS[kind],
      template: "ecommerce@1",
    })),
  },
  ["finance"],
);
const catalog = loadDatasetCatalog(project);
const cerbos = createAuthorizer(cerbosUrl());

beforeAll(async () => {
  // Fails here, naming the cause, if the policy server is not up.
  await cerbos.authorize(person(["admin"]), "describe", [
    { kind: "dataset", id: "x", attr: {} },
  ]);
});

function person(roles: string[]): Principal {
  return {
    kind: "person",
    id: `${PREFIX}${randomUUID()}`,
    roles,
    attributes: {},
    via: "cli",
    client_id: "mb-cli",
  };
}
/** The same person at their own browser. Through `mb` it is their assistant that asks. */
const atBrowser = (roles: string[]): Principal => ({
  ...person(roles),
  via: "browser",
  client_id: null,
  connection: { kind: "session", id: "visibility-session" },
});
const named = (...kinds: Kind[]) =>
  [...KINDS]
    .filter(([, kind]) => kinds.includes(kind))
    .map(([name]) => name)
    .sort();

// What the default policies (examples/ecommerce/access/policies) let each role
// describe: the same table the authorizer's own security test holds.
const VISIBLE: [string[], string[]][] = [
  [["viewer"], named("open")],
  [["sales_viewer"], named("open")],
  [["finance_viewer"], named("restricted")],
  [["unassigned"], []],
  [["viewer", "unassigned"], named("open")],
  [["ops_reader"], []],
  [[], []],
  [["admin"], named("open", "restricted", "untagged")],
];

describe("visibleDatasets, against Cerbos with the example policies", () => {
  // An assistant asks a second question beside each, so of the largest calls it takes
  // twice the places in the queue (docs/decisions/auth.md).
  it.each([
    ["a person", 369, atBrowser],
    ["an assistant", 184, person],
  ] as const)(
    "answers the concurrent calls of %s, %i of them, like serial calls for every role",
    async (_who, calls, asking) => {
      for (const [roles] of VISIBLE) {
        const principal = asking(roles);
        const resources = await Promise.all(
          [...KINDS.keys()].map(async (id) => ({
            kind: "dataset" as const,
            id,
            attr: (await catalog.attributes(id)) ?? {},
          })),
        );
        const chunks = [0, 1, 2].map((chunk) =>
          resources.slice(chunk * CHUNK, (chunk + 1) * CHUNK),
        );
        // Each batch is its own array, as when callers build their lists apart.
        const batches = Array.from({ length: calls }, (_, index) => [
          ...(chunks[index % 3] ?? []),
        ]);
        // The batches repeat three chunks, so one serial answer per chunk is
        // the serial answer of every batch built from it.
        const byChunk: boolean[][] = [];
        for (const chunk of chunks)
          byChunk.push(await cerbos.authorize(principal, "describe", chunk));
        const serial = batches.map((_, index) => byChunk[index % 3]);
        expect(
          await Promise.all(
            batches.map((batch) =>
              cerbos.authorize(principal, "describe", batch),
            ),
          ),
        ).toEqual(serial);
      }
    },
    120_000,
  );

  it.each(VISIBLE)(
    "lists for roles %j what they may describe",
    async (roles, expected) => {
      expect(await visibleDatasets(cerbos, catalog, person(roles))).toEqual(
        expected,
      );
    },
  );

  // Three calls for each dataset. A person describes all 123 at once, the largest burst.
  // An assistant is asked about twice, so it describes them in groups that fit the queue.
  it.each([
    ["a person", 123, atBrowser],
    ["an assistant", 40, person],
  ] as const)(
    "lists to %s exactly the datasets describeDataset lets through, %i at a time, for every role",
    async (_who, together, asking) => {
      const unused = () =>
        Promise.reject(new Error("the test does not use this"));
      const engine: SemanticEngine = {
        timeoutMs: 30_000,
        weekStarts: "monday",
        show: () =>
          Promise.resolve({
            object: { kind: "dataset" as const, fqn: "d", name: "d" },
            diagnostics: [],
          }),
        query: unused,
        queryRows: unused,
        compile: unused,
        lineage: unused,
        search: unused,
        validate: unused,
        status: unused,
      };
      const service = createQueryService({
        ui: DEFAULT_UI,
        pool: api,
        results: createQueryResultStore(api),
        catalog,
        authorizer: cerbos,
        engine,
        audit: createAuditLog(auditPool, api),
        limiter: createRateLimiter(api, {
          limit: 10_000,
          windowSeconds: 86400,
        }),
        publicBaseUrl: new URL("https://metrics.example.com"),
      });
      for (const [roles] of VISIBLE) {
        const principal = asking(roles);
        const listed = new Set(
          await visibleDatasets(cerbos, catalog, principal),
        );
        const names = [...KINDS.keys()];
        const described: boolean[] = [];
        for (let from = 0; from < names.length; from += together)
          described.push(
            ...(await Promise.all(
              names.slice(from, from + together).map((name) =>
                service.describeDataset(principal, name).then(
                  () => true,
                  (error: unknown) => {
                    if (
                      !(error instanceof ServiceError) ||
                      error.status !== 404
                    )
                      throw error;
                    return false;
                  },
                ),
              ),
            )),
          );
        expect(described).toHaveLength(names.length);
        names.forEach((name, index) => {
          expect(listed.has(name), `${roles.join("+")} ${name}`).toBe(
            described[index],
          );
        });
      }
    },
  );

  it("asks Cerbos in three batches of at most 50, once each", async () => {
    const batches: number[] = [];
    const counting: Authorizer = {
      hasAdminPermission: createAuthorizer(cerbosUrl()).hasAdminPermission,
      authorize: (principal, action, resources) => {
        expect(action).toBe("describe");
        batches.push(resources.length);
        return cerbos.authorize(principal, action, resources);
      },
    };
    const listed = await visibleDatasets(counting, catalog, person(["admin"]));
    // The batches run together, so they arrive in no fixed order.
    expect(batches.sort((a, b) => b - a)).toEqual([
      CHUNK,
      CHUNK,
      KINDS.size - 2 * CHUNK,
    ]);
    expect(listed).toHaveLength(KINDS.size);
  });

  it("returns the names sorted whatever order the catalog keeps them in", async () => {
    const listed = await visibleDatasets(cerbos, catalog, person(["admin"]));
    expect(listed).toEqual([...listed].sort());
  });
});

describe("visibleDatasets fails closed", () => {
  const UNAVAILABLE = {
    status: 503,
    code: "unavailable",
  };
  async function refusal(call: Promise<unknown>) {
    const error: unknown = await call.then(
      (listed) => {
        throw new Error(`answered ${JSON.stringify(listed)}, not refused`);
      },
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(ServiceError);
    return error as ServiceError;
  }

  it("answers 503 when Cerbos is down, and lists nothing", async () => {
    const closed = await new Promise<number>((resolve) => {
      const server = createServer();
      server.listen(0, "127.0.0.1", () => {
        const { port } = server.address() as { port: number };
        server.close(() => {
          resolve(port);
        });
      });
    });
    const down = createAuthorizer(
      new URL(`http://127.0.0.1:${String(closed)}`),
    );
    const error = await refusal(
      visibleDatasets(down, catalog, person(["admin"])),
    );
    expect(error).toMatchObject(UNAVAILABLE);
  });

  it("answers 503, not a short list, when Cerbos fails after the first batch", async () => {
    let calls = 0;
    const failing: Authorizer = {
      hasAdminPermission: createAuthorizer(cerbosUrl()).hasAdminPermission,
      authorize: (principal, action, resources) => {
        calls += 1;
        if (calls === 2) return Promise.reject(new Error("cerbos went away"));
        return cerbos.authorize(principal, action, resources);
      },
    };
    expect(
      await refusal(visibleDatasets(failing, catalog, person(["admin"]))),
    ).toMatchObject(UNAVAILABLE);
  });

  it("submits batches together, so their delays overlap before admission", async () => {
    let inFlight = 0;
    let most = 0;
    const slow: Authorizer = {
      hasAdminPermission: createAuthorizer(cerbosUrl()).hasAdminPermission,
      authorize: async (principal, action, resources) => {
        inFlight += 1;
        most = Math.max(most, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 300));
        inFlight -= 1;
        return cerbos.authorize(principal, action, resources);
      },
    };
    const listed = await visibleDatasets(slow, catalog, person(["admin"]));
    expect(listed).toHaveLength(KINDS.size);
    expect(most).toBe(3);
  });

  it("refuses a name listed twice, even across batches, and never lists it twice", async () => {
    const names = [
      "a",
      ...Array.from({ length: CHUNK - 1 }, (_, index) => `n${String(index)}`),
      "a",
    ];
    const repeating = {
      names: () => names,
      attributes: () => Promise.resolve(datasetAttributes(["domain:sales"])),
    };
    const asked = vi.fn((...args: Parameters<Authorizer["authorize"]>) =>
      cerbos.authorize(...args),
    );
    expect(
      await refusal(
        visibleDatasets(
          {
            hasAdminPermission:
              createAuthorizer(cerbosUrl()).hasAdminPermission,
            authorize: asked,
          },
          repeating,
          person(["admin"]),
        ),
      ),
    ).toMatchObject(UNAVAILABLE);
    expect(asked).not.toHaveBeenCalled();
  });

  it("answers 503 when the catalog cannot give a dataset's attributes", async () => {
    const broken = {
      names: () => ["a"],
      attributes: () => Promise.reject(new Error("catalog gone")),
    };
    expect(
      await refusal(visibleDatasets(cerbos, broken, person(["admin"]))),
    ).toMatchObject(UNAVAILABLE);
  });

  it("never lists a dataset whose attributes the catalog lacks", async () => {
    const lacking = {
      names: () => ["ghost"],
      attributes: () => Promise.resolve(null),
    };
    expect(await visibleDatasets(cerbos, lacking, person(["admin"]))).toEqual(
      [],
    );
  });
});
