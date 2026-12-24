/**
 * What an assistant asks to write to our own records: the approval saves it in the
 * transaction that marks the request, so it is saved once and as it was shown.
 */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { budgetBatchFixture } from "../../test/budget-batches.js";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import { logger } from "../../test/log-sink.js";
import { noLimit } from "../../test/no-limit.js";
import { createAuthorizer } from "../access/authorize.js";
import type { Principal } from "../access/principal.js";
import { createAuditLog } from "../audit/audit-log.js";
import type { RequestView } from "./assistant-request-shapes.js";
import { createAssistantRequests } from "./assistant-requests.js";
import { notFound } from "./service-error.js";

const fixture = budgetBatchFixture();
const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
beforeAll(() => fixture.setup());
beforeEach(() => fixture.owner.query("delete from assistant_request"));
afterAll(async () => {
  await fixture.owner.query("delete from assistant_request");
  await auditPool.end();
  await fixture.close();
});

const requests = createAssistantRequests({
  pool: fixture.api,
  audit: createAuditLog(auditPool, fixture.api),
  logger,
  authorizer: createAuthorizer(cerbosUrl()),
  catalog: { names: () => ["orders"], attributes: () => Promise.resolve(null) },
  pages: {
    actions: fixture.actions,
    connections: [],
    record_types: fixture.types,
  },
  apps: [],
  access: {
    mayAsk: () => Promise.resolve(null),
    toolOf: () => ({ switches: ["records"], about: "Our records" }),
  } as never,
  press: fixture.service.forRequest,
  status: fixture.service.status,
  history: () => Promise.reject(notFound("record_type_not_found")),
  digestKey: Buffer.alloc(32, 3),
  baseUrl: new URL("https://metrics.example.com"),
  most: 20,
  calls: noLimit,
});
const [setBudget] = fixture.actions;
async function asked(raw: unknown) {
  if (setBudget === undefined) throw new Error("no action");
  const person = fixture.principal();
  const mb: Principal = {
    ...person,
    via: "api",
    client_id: "mb-cli",
    connection: {
      kind: "oauth",
      id: "mb-cli",
      sessionId: null,
      issuedAt: 0,
      expiresAt: 0,
    },
  };
  const answer = await requests.ask(
    mb,
    randomUUID(),
    setBudget,
    raw,
    new Date(),
  );
  expect(answer).toMatchObject({ status: "waiting", record: null });
  return answer.request?.id ?? "";
}
const shownOf = async (id: string) =>
  (await requests.read(fixture.principal(), randomUUID(), id)) as RequestView;
const approve = async (id: string, digest: string | undefined) =>
  requests.approve(
    fixture.principal(),
    randomUUID(),
    id,
    digest ?? "",
    new Date(),
  );

it("shows each target with what it holds now, and saves the batch once", async () => {
  const items = [fixture.item("100", "03"), fixture.item("200", "04")];
  const before = await fixture.count();
  const id = await asked({ items });
  expect(await fixture.count()).toBe(before);
  const { shown, asked_by } = await shownOf(id);
  expect(asked_by).toMatchObject({ kind: "cli", name: "mb" });
  expect(shown?.periods).toMatchObject([
    { metric: fixture.sales, old: null, new: "100" },
    { metric: fixture.sales, old: null, new: "200" },
  ]);
  const both = await Promise.all([
    approve(id, shown?.digest),
    approve(id, shown?.digest),
  ]);
  expect(both.map(({ answered }) => answered).sort()).toEqual([false, true]);
  expect(await fixture.count()).toBe(before + 2);
});

it("saves nothing where a target was set by somebody else meanwhile", async () => {
  const id = await asked({ items: [fixture.item("100", "05")] });
  const { shown } = await shownOf(id);
  await fixture.service.run(
    fixture.principal(),
    randomUUID(),
    "set_budget",
    { items: [fixture.item("150", "05")] },
    false,
  );
  const before = await fixture.count();
  const answer = await approve(id, shown?.digest);
  expect(answer.answered).toBe(false);
  expect(answer.request.shown).toMatchObject({
    changed: ["targets"],
    periods: [{ old: "150", new: "100" }],
  });
  expect(await fixture.count()).toBe(before);
  expect((await approve(id, answer.request.shown?.digest)).answered).toBe(true);
});

it("saves one new target, and declines another", async () => {
  const id = await asked(fixture.item("300", "06"));
  const { shown } = await shownOf(id);
  expect(shown).toMatchObject({
    metric: fixture.sales,
    fields: [{ name: "value", value: "300" }],
  });
  const before = await fixture.count();
  expect(await approve(id, shown?.digest)).toMatchObject({
    answered: true,
    request: { state: "approved", sent: { id: null, status: "done" } },
  });
  expect(await fixture.count()).toBe(before + 1);
  const other = await asked(fixture.item("400", "07"));
  expect(
    await requests.decline(fixture.principal(), randomUUID(), other),
  ).toMatchObject({ answered: true, request: { state: "declined" } });
  expect(await fixture.count()).toBe(before + 1);
});
