import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  auth,
  json,
  migrator,
  pool,
  send,
  signIn,
} from "../../test/mcp-harness.js";
import { DEFAULT_PAGE, MAX_PAGE } from "./audit-read.js";

type Event = {
  id: string;
  at: string;
  principal_id: string;
  decision: string;
  dataset: string | null;
  status: string | null;
};
type Page = { events: Event[]; next_cursor: string | null };

const read = async (cookie: string, query: Record<string, string> = {}) =>
  send(`/api/v1/admin/audit?${new URLSearchParams(query).toString()}`, {
    headers: { cookie },
  });

const page = async (cookie: string, query: Record<string, string> = {}) => {
  const answer = await read(cookie, query);
  expect(answer.status).toBe(200);
  return (await json(answer)) as unknown as Page;
};

/** Events of one made-up principal, so no other test's rows are in the way. */
async function seed(
  principal: string,
  rows: { at: string; decision?: string; dataset?: string; status?: string }[],
) {
  for (const row of rows)
    await migrator.query(
      `insert into audit_event (at, principal_kind, principal_id, via, request_id,
         action, resource_kind, resource_id, decision, dataset, status)
       values ($1, 'service_account', $2, 'api', $3, 'query', 'dataset', 'orders',
         $4, $5, $6)`,
      [
        row.at,
        principal,
        randomUUID(),
        row.decision ?? "allow",
        row.dataset ?? null,
        row.status ?? "ok",
      ],
    );
}

const SEEDED = [
  { at: "2026-01-01T10:00:00Z", dataset: "orders", status: "decided" },
  { at: "2026-01-01T10:00:00Z", dataset: "orders", status: "ok" },
  {
    at: "2026-01-02T10:00:00Z",
    decision: "deny",
    dataset: "refunds",
    status: "forbidden",
  },
  { at: "2026-01-03T10:00:00Z", dataset: "orders", status: "ok" },
  { at: "2026-01-04T10:00:00Z", dataset: "refunds", status: "ok" },
];

describe("reading the audit log", () => {
  it("filters by principal, decision, dataset, status and a time range", async () => {
    const { cookie } = await signIn(["admin"]);
    const principal = `reader-${randomUUID()}`;
    await seed(principal, SEEDED);
    const of = async (query: Record<string, string>) =>
      (await page(cookie, { principal, ...query })).events;

    expect(await of({})).toHaveLength(5);
    expect((await of({ decision: "deny" })).map((e) => e.dataset)).toEqual([
      "refunds",
    ]);
    expect(await of({ dataset: "orders" })).toHaveLength(3);
    expect(await of({ status: "ok" })).toHaveLength(3);
    // from is inclusive and to is not.
    expect(
      (
        await of({ from: "2026-01-02T10:00:00Z", to: "2026-01-04T10:00:00Z" })
      ).map((e) => e.at),
    ).toEqual(["2026-01-03T10:00:00.000000Z", "2026-01-02T10:00:00.000000Z"]);
    expect(
      await of({ dataset: "orders", status: "ok", decision: "allow" }),
    ).toHaveLength(2);
    expect(await of({ principal: "nobody" })).toEqual([]);
  });

  it("pages newest first by time and id, and a page boundary neither repeats nor skips an event, even as new events arrive", async () => {
    const { cookie } = await signIn(["admin"]);
    const principal = `pager-${randomUUID()}`;
    await seed(principal, SEEDED);
    const seen: Event[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const next: Page = await page(cookie, {
        principal,
        limit: "2",
        ...(cursor !== null && { cursor }),
      });
      seen.push(...next.events);
      cursor = next.next_cursor;
      pages += 1;
      // Written while the admin is paging: newer than everything, so it is not on a later page.
      if (pages === 1) await seed(principal, [{ at: "2026-02-01T00:00:00Z" }]);
    } while (cursor !== null);
    expect(pages).toBe(3);
    expect(seen).toHaveLength(5);
    expect(new Set(seen.map((e) => e.id)).size).toBe(5);
    // The two events of one instant are told apart by id, the newer id first.
    const tied = seen.filter((e) => e.at === "2026-01-01T10:00:00.000000Z");
    expect(tied.map((e) => e.status)).toEqual(["ok", "decided"]);
    expect(seen.map((e) => e.at)).toEqual(
      [...seen.map((e) => e.at)].sort().reverse(),
    );
    expect(Number(tied[0]?.id)).toBeGreaterThan(Number(tied[1]?.id));
  });

  it("refuses a filter outside the allowlist, and a bad value, with a code that names the field", async () => {
    const { cookie } = await signIn(["admin"]);
    const refusal = async (query: Record<string, string>) => {
      const answer = await read(cookie, query);
      expect(answer.status).toBe(400);
      return json(answer);
    };
    const unknown = await refusal({ action: "query" });
    expect(unknown).toMatchObject({ error: "unknown_filter" });
    expect(String(unknown.message)).toContain("action");
    expect(await refusal({ decision: "maybe" })).toMatchObject({
      error: "invalid_decision",
    });
    expect(await refusal({ from: "yesterday" })).toMatchObject({
      error: "invalid_from",
    });
    expect(await refusal({ to: "2026-01-01" })).toMatchObject({
      error: "invalid_to",
    });
    expect(await refusal({ cursor: "not-a-cursor" })).toMatchObject({
      error: "invalid_cursor",
    });
    for (const limit of ["0", "abc", "-1", String(MAX_PAGE + 1)])
      expect(await refusal({ limit })).toMatchObject({
        error: "invalid_limit",
      });
    // A filter given twice is not read as one of them.
    const twice = await send(
      "/api/v1/admin/audit?decision=allow&decision=deny",
      {
        headers: { cookie },
      },
    );
    expect(twice.status).toBe(400);
    expect(await json(twice)).toMatchObject({ error: "invalid_decision" });
  });

  it("holds a page to the default size, and the cap is the most a caller may ask", async () => {
    const { cookie } = await signIn(["admin"]);
    const principal = `many-${randomUUID()}`;
    await migrator.query(
      `insert into audit_event (principal_kind, principal_id, via, request_id,
         action, resource_kind, resource_id, decision)
       select 'service_account', $1, 'api', gen_random_uuid(), 'query', 'dataset', 'orders', 'allow'
       from generate_series(1, $2::int)`,
      [principal, MAX_PAGE + 5],
    );
    const first = await page(cookie, { principal });
    expect(first.events).toHaveLength(DEFAULT_PAGE);
    expect(first.next_cursor).not.toBeNull();
    const biggest = await page(cookie, { principal, limit: String(MAX_PAGE) });
    expect(biggest.events).toHaveLength(MAX_PAGE);
  });

  it("refuses a date that does not exist, as invalid_from or invalid_to, and takes a leap day", async () => {
    const { cookie } = await signIn(["admin"]);
    for (const [field, value] of [
      ["from", "2026-02-30T00:00:00Z"],
      ["to", "2026-04-31T00:00:00Z"],
      ["from", "2026-02-29T00:00:00Z"],
      ["to", "2026-13-01T00:00:00Z"],
      ["from", "2026-00-10T00:00:00Z"],
      ["to", "2026-06-15T24:30:00Z"],
    ]) {
      const refused = await read(cookie, {
        [field as string]: value as string,
      });
      expect([field, value, refused.status]).toEqual([field, value, 400]);
      expect(await json(refused)).toMatchObject({
        error: `invalid_${String(field)}`,
      });
    }
    expect((await read(cookie, { from: "2028-02-29T00:00:00Z" })).status).toBe(
      200,
    );
  });

  it("records the filters it knows by name, and only how many it did not, never what the caller typed", async () => {
    const { cookie } = await signIn(["admin"]);
    const session = await auth.api.getSession({
      headers: new Headers({ cookie }),
    });
    const refused = await read(cookie, {
      principal: "someone",
      "mb_sk_typed-a-key-here": "1",
      "another-typed-name": "2",
    });
    expect(refused.status).toBe(400);
    const { rows } = await pool.query<Record<string, string>>(
      `select reason from audit_event
       where action = 'read_audit' and principal_id = $1 and status = 'decided'`,
      [session?.user.id],
    );
    expect(rows).toEqual([{ reason: "filters principal; 2 unknown" }]);
  });

  it("writes a decided row and a result row for each read, naming the filters and never their values", async () => {
    const { cookie } = await signIn(["admin"]);
    const session = await auth.api.getSession({
      headers: new Headers({ cookie }),
    });
    const admin = session?.user.id;
    await page(cookie, { principal: "secret-looking-value", limit: "1" });
    const { rows } = await pool.query<Record<string, string>>(
      `select decision, status, reason, request_id from audit_event
       where action = 'read_audit' and principal_id = $1 order by id`,
      [admin],
    );
    expect(rows.map((row) => [row.decision, row.status])).toEqual([
      ["allow", "decided"],
      ["allow", "ok"],
    ]);
    expect(rows[0]?.request_id).toBe(rows[1]?.request_id);
    expect(rows[0]?.reason).toBe("filters limit,principal");
    expect(rows[1]?.reason).toBe("0 events");
  });

  it("is refused to a person without read_audit, and the refusal is audited", async () => {
    const { cookie } = await signIn();
    const session = await auth.api.getSession({
      headers: new Headers({ cookie }),
    });
    const refused = await read(cookie);
    expect(refused.status).toBe(403);
    expect(await json(refused)).toMatchObject({ error: "forbidden" });
    const { rows } = await pool.query<Record<string, string>>(
      `select decision, status, reason from audit_event
       where action = 'read_audit' and principal_id = $1`,
      [session?.user.id],
    );
    expect(rows).toEqual([
      { decision: "deny", status: "forbidden", reason: "policy" },
    ]);
  });
});

it.each(["alert_check", "alert_test"])(
  "lets an admin filter alert audit rows by %s",
  async (via) => {
    const { cookie } = await signIn(["admin"]);
    const session = await auth.api.getSession({
      headers: new Headers({ cookie }),
    });
    if (!session) throw new Error("Missing preview admin");
    const principal = randomUUID();
    const actor = via === "alert_test" ? session.user.id : null;
    await migrator.query(
      "insert into audit_event(principal_kind,principal_id,via,request_id,action,resource_kind,resource_id,decision,status,preview_actor_id) values('person',$1,$3,$2,'query','dataset','orders','allow','ok',$4)",
      [principal, randomUUID(), via, actor],
    );
    const result = await read(cookie, { principal, via });
    expect(result.status).toBe(200);
    expect(await json(result)).toMatchObject({
      events: [
        {
          principal_id: principal,
          via,
          preview_actor_id: actor,
          actor_person_id: null,
        },
      ],
    });
  },
);
