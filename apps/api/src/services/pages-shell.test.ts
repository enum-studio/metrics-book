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

async function shell(goals: unknown[]) {
  const events: AuditEvent[] = [];
  const audit: AuditLog = {
    record: (event) => {
      events.push(event);
      return Promise.resolve();
    },
  };
  const authorizer = {
    authorize: (_who: Principal, _action: string, resources: unknown[]) =>
      Promise.resolve(resources.map(() => true)),
  } as unknown as Authorizer;
  const pages = {
    shell: {
      groups: [{ name: "Overview", pages: ["overview", { app: "goals" }] }],
      filters: [],
      exports: [],
      csv: true,
    },
    pages: [overview],
    goals,
  } as unknown as PageCatalog;
  const service = createPageService({
    pages,
    pool: { query: () => Promise.reject(new Error("no query expected")) },
    authorizer,
    catalog: { names: () => [], attributes: () => Promise.resolve(null) },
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
