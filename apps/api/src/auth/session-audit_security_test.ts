import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { errorLines } from "../../test/log-sink.js";
import { BASE, migrator, send, signIn } from "../../test/mcp-harness.js";
import { signInAudit } from "../../test/sign-in-audit.js";
import { AuditUnavailable } from "../audit/audit-log.js";

// Who ended which browser session is on record, one row for each session that
// was still live. A log that cannot be written never keeps a person signed in.

type Session = { cookie: string; id: string; token: string };
type Person = { id: string; email: string; sessions: Session[] };

afterEach(() => {
  vi.restoreAllMocks();
});

const cookiesOf = (response: Response) =>
  response.headers
    .getSetCookie()
    .map((each) => each.split(";")[0])
    .join("; ");

/** A person signed in on `browsers` browsers. */
async function person(browsers: number): Promise<Person> {
  const { email, cookie } = await signIn();
  const cookies = [cookie];
  while (cookies.length < browsers) {
    const again = await send("/api/auth/dev/sign-in", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email }),
    });
    expect(again.status).toBe(200);
    cookies.push(cookiesOf(again));
  }
  const { rows } = await migrator.query<{
    user_id: string;
    id: string;
    token: string;
  }>(
    `select s.user_id, s.id, s.token from session s join "user" u on u.id = s.user_id
     where lower(u.email) = lower($1)`,
    [email],
  );
  expect(rows).toHaveLength(browsers);
  const sessions = cookies.map((each) => {
    const row = rows.find(({ token }) =>
      decodeURIComponent(each).includes(token),
    );
    if (row === undefined) throw new Error("a cookie has no session");
    return { cookie: each, id: row.id, token: row.token };
  });
  return { id: rows[0]?.user_id ?? "", email, sessions };
}

const end = (path: string, by: Session, body: object = {}, headers = {}) =>
  send(`/api/auth/${path}`, {
    method: "POST",
    headers: {
      cookie: by.cookie,
      origin: BASE,
      "content-type": "application/json",
      ...headers,
    },
    body: JSON.stringify(body),
  });

const recorded = async (who: Person) =>
  (
    await migrator.query<Record<string, unknown>>(
      `select * from audit_event where principal_id = $1
         and action in ('sign_out', 'end_session')`,
      [who.id],
    )
  ).rows;

const live = async (who: Person) =>
  (
    await migrator.query<{ id: string }>(
      "select id from session where user_id = $1",
      [who.id],
    )
  ).rows
    .map(({ id }) => id)
    .sort();

const ids = (sessions: readonly (Session | undefined)[]) =>
  sessions.map((each) => each?.id ?? "missing").sort();

describe("ending a browser session", () => {
  it.each([
    ["sign-out", "sign_out", [0]],
    ["revoke-session", "end_session", [1]],
    ["revoke-other-sessions", "end_session", [1, 2]],
    ["revoke-sessions", "end_session", [0, 1, 2]],
  ] as const)(
    "with %s leaves one row for each session that ended, and no token",
    async (path, action, ends) => {
      const who = await person(3);
      const [own, other] = who.sessions;
      const chosen = randomUUID();
      if (own === undefined || other === undefined)
        throw new Error("no session");
      const response = await end(
        path,
        own,
        path === "revoke-session" ? { token: other.token } : {},
        { "x-request-id": chosen },
      );
      expect(response.status).toBe(200);
      const requestId = response.headers.get("x-request-id");
      expect(requestId).not.toBe(chosen);
      const gone = ids(ends.map((at) => who.sessions[at]));
      expect(await live(who)).toEqual(
        ids(who.sessions).filter((id) => !gone.includes(id)),
      );
      const rows = await recorded(who);
      expect(rows.map((row) => String(row.resource_id)).sort()).toEqual(gone);
      for (const row of rows)
        expect(row).toMatchObject({
          action,
          principal_kind: "person",
          via: "browser",
          roles: ["viewer"],
          session_id: own.id,
          request_id: requestId,
          resource_kind: "session",
          decision: "allow",
          status: "ok",
        });
      const text = JSON.stringify(rows);
      for (const { token } of who.sessions) expect(text).not.toContain(token);
    },
  );

  it.each([
    ["revoke-sessions", 0],
    ["revoke-other-sessions", 1],
  ])(
    "with %s ends and records the live sessions of a person with many old ones",
    async (path, left) => {
      const who = await person(3);
      const [own] = who.sessions;
      if (own === undefined) throw new Error("no session");
      await migrator.query(
        `insert into session (id, token, user_id, expires_at, created_at, updated_at)
         select 'old-' || gen_random_uuid(), gen_random_uuid(), $1, now() - interval '1 day',
           now() - interval '2 days', now() - interval '2 days'
         from generate_series(1, 150)`,
        [who.id],
      );
      // The old ones come first in the table, as they do in life.
      await migrator.query(
        "update session set updated_at = now() where user_id = $1 and expires_at > now()",
        [who.id],
      );
      expect((await end(path, own)).status).toBe(200);
      expect(await recorded(who)).toHaveLength(3 - left);
      expect(
        (await live(who)).filter((id) => !id.startsWith("old-")),
      ).toHaveLength(left);
    },
  );

  it("records nothing where nothing of the person's own ended", async () => {
    const who = await person(1);
    const other = await person(1);
    const [own] = who.sessions;
    const [theirs] = other.sessions;
    if (own === undefined || theirs === undefined)
      throw new Error("no session");
    expect(
      (await end("revoke-session", own, { token: theirs.token })).status,
    ).toBe(200);
    expect((await end("revoke-other-sessions", own)).status).toBe(200);
    expect(await live(other)).toEqual([theirs.id]);
    // One past its end was over already.
    await migrator.query(
      "update session set expires_at = now() - interval '1 minute' where id = $1",
      [own.id],
    );
    expect((await end("sign-out", own)).status).toBe(200);
    expect([...(await recorded(who)), ...(await recorded(other))]).toEqual([]);
  });

  it("signs a person out when the row cannot be written", async () => {
    const who = await person(1);
    const [own] = who.sessions;
    if (own === undefined) throw new Error("no session");
    const failing = vi
      .spyOn(signInAudit, "record")
      .mockRejectedValue(new AuditUnavailable({ cause: "no answer" }));
    expect((await end("sign-out", own)).status).toBe(200);
    expect(failing).toHaveBeenCalledWith(
      expect.objectContaining({ action: "sign_out" }),
    );
    expect(await live(who)).toEqual([]);
    const [logged, ...more] = errorLines();
    expect(more).toEqual([]);
    expect(logged).toContain("A session ended without its audit row");
    expect(logged).toContain(who.id);
    expect(logged).toContain(own.id);
    expect(logged).not.toContain(own.token);
  });
});
