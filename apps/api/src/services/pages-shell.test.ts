import { expect, it } from "vitest";
import type { Authorizer } from "../access/authorize.js";
import type { PageCatalog } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import type { AuditEvent, AuditLog } from "../audit/audit-log.js";
import { createPageService } from "./pages.js";

const principal = {
  kind: "person",
  id: "u1",
  roles: ["viewer"],
  attributes: {},
  via: "browser",
  client_id: null,
} satisfies Principal;

// Only the fields getShell reads; the schema is proved in page-catalog.test.ts.
const overview = {
  path: "overview",
  title: "Overview",
  kind: "dashboard",
  parameter: null,
  parent: null,
  subpages: [],
  audience: "everyone",
  sections: [],
};
const plan = { year: 2026, file: "goals/2026.yml" };

async function shell(
  goals: unknown[],
  home?: { metrics: { metric: string; dataset: string }[] },
  described: string[] = [],
  entry: unknown = "overview",
  ui: unknown = { enabled: true, sections: { off: [] }, links: {} },
) {
  const events: AuditEvent[] = [];
  const audit: AuditLog = {
    record: (event) => {
      events.push(event);
      return Promise.resolve();
    },
  };
  const authorizer = {
    authorize: (
      _who: Principal,
      _action: string,
      resources: { kind: string; id: string }[],
    ) =>
      Promise.resolve(
        resources.map(
          (resource) =>
            resource.kind !== "dataset" || described.includes(resource.id),
        ),
      ),
  } as unknown as Authorizer;
  const pages = {
    shell: {
      groups: [{ name: "Overview", pages: [entry, { app: "goals" }] }],
      filters: [],
      ...(home && { home }),
      exports: [],
      csv: true,
      ui,
    },
    pages: [overview],
    actions: [],
    goals,
  } as unknown as PageCatalog;
  const service = createPageService({
    pages,
    pool: { query: () => Promise.reject(new Error("no query expected")) },
    authorizer,
    catalog: {
      names: () => ["profit", "sales"],
      attributes: () => Promise.resolve({}),
    },
    catalogService: {},
    audit,
  } as unknown as Parameters<typeof createPageService>[0]);
  const answer = await service.getShell(principal);
  return { answer, events };
}

it("counts only project pages in the audited row count, not the goals entry", async () => {
  const { answer, events } = await shell([plan]);
  expect(JSON.stringify(answer.groups)).toContain('"app":"goals"');
  expect(events).toHaveLength(1);
  expect(events[0]?.rows).toBe(1);
});

it("leaves the goals entry out of the shell when no plan is deployed", async () => {
  const { answer, events } = await shell([]);
  expect(JSON.stringify(answer.groups)).not.toContain('"app"');
  expect(JSON.stringify(answer.groups)).toContain('"path":"overview"');
  expect(events[0]?.rows).toBe(1);
});

it("lists the project's key numbers in order, only those the reader may see", async () => {
  const metrics = [
    { metric: "orders", dataset: "sales" },
    { metric: "margin", dataset: "profit" },
    { metric: "net_sales", dataset: "sales" },
  ];
  const { answer } = await shell([], { metrics }, ["sales"]);
  expect(answer.home).toEqual({
    metrics: [
      { metric: "orders", dataset: "sales" },
      { metric: "net_sales", dataset: "sales" },
    ],
  });
});

it("leaves the key numbers out when the project names none", async () => {
  expect((await shell([])).answer).not.toHaveProperty("home");
  expect((await shell([], { metrics: [] })).answer).not.toHaveProperty("home");
});

it("answers with the compiled ui block, the same for every principal", async () => {
  const ui = {
    enabled: true,
    sections: { off: ["goals"] },
    links: { metric: "https://portal.example.com/{dataset}/{name}" },
  };
  expect((await shell([], undefined, [], "overview", ui)).answer.ui).toEqual(
    ui,
  );
  expect((await shell([])).answer.ui).toEqual({
    enabled: true,
    sections: { off: [] },
    links: {},
  });
});

it("carries the icon a shell entry names, and null for an entry that names none", async () => {
  const named = await shell([], undefined, [], {
    page: "overview",
    icon: "handshake",
  });
  expect(named.answer.groups[0]?.pages[0]).toMatchObject({
    path: "overview",
    icon: "handshake",
  });
  const plain = await shell([], undefined, [], "overview");
  expect(plain.answer.groups[0]?.pages[0]).toMatchObject({ icon: null });
});
