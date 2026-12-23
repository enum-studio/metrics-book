import { afterEach, describe, expect, it, vi } from "vitest";
import {
  API,
  BASE,
  consentPageFor,
  formPostHeaders,
  json,
  migrator,
  register,
  send,
  signIn,
} from "../../test/mcp-harness.js";
import { signInAudit } from "../../test/sign-in-audit.js";
import { AuditUnavailable } from "../audit/audit-log.js";

// Who let which client in, and with what, is on record: one row for each
// answer on the consent page and the device page, written before the answer
// takes effect. An answer that cannot be recorded changes nothing.

const ACTION = "approve_connection";
const SCOPE = "metrics:read offline_access";
type Answer = "yes" | "no";
type Person = { id: string; cookie: string; session: string };

afterEach(() => {
  vi.restoreAllMocks();
});

const form = (
  path: string,
  fields: Record<string, string>,
  headers: Record<string, string>,
) =>
  send(path, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      ...headers,
    },
    body: new URLSearchParams(fields).toString(),
  });

async function person(): Promise<Person> {
  const { email, cookie } = await signIn();
  const { rows } = await migrator.query<{ id: string; session: string }>(
    `select u.id, s.id as session from "user" u join session s on s.user_id = u.id
     where lower(u.email) = lower($1)`,
    [email],
  );
  const [row] = rows;
  if (row === undefined || rows.length !== 1)
    throw new Error("expected one session for the person");
  return { ...row, cookie };
}

/** Every column of the rows about this person's answers, oldest first. */
const recorded = async (who: Person) =>
  (
    await migrator.query<Record<string, unknown>>(
      "select * from audit_event where principal_id = $1 and action = $2 order by at, id",
      [who.id, ACTION],
    )
  ).rows;

/** What an answer could leave behind for this person: consents, tokens, codes and sessions. */
const held = async (who: Person) =>
  (
    await migrator.query<Record<string, unknown>>(
      `select
         (select count(*)::int from oauth_consent where user_id = $1) as consents,
         (select count(*)::int from oauth_refresh_token where user_id = $1) as refresh_tokens,
         (select count(*)::int from oauth_access_token where user_id = $1) as access_tokens,
         (select count(*)::int from verification where value like '%' || $1 || '%') as codes,
         (select jsonb_agg(to_jsonb(s) order by s.id) from session s where user_id = $1) as sessions,
         (select jsonb_agg(to_jsonb(d) order by d.id) from device_code d where user_id = $1) as device_codes`,
      [who.id],
    )
  ).rows[0];

/** A connector's request, up to the consent page, and the person's answer to it. */
async function consentFlow(who: Person) {
  const client = await register();
  const { consent, page } = await consentPageFor(client, who.cookie, SCOPE);
  if (page === undefined) throw new Error("the person was not asked");
  const query = consent.search.slice(1);
  return {
    client,
    secrets: [query, consent.searchParams.get("sig") ?? query],
    answer: (answer: Answer, by = who, oauth_query = query) =>
      form(
        "/consent",
        { decision: answer === "yes" ? "allow" : "deny", oauth_query },
        { cookie: by.cookie, ...formPostHeaders(page) },
      ),
  };
}

/** The command line's request, its code typed by the person, and their answer to it. */
async function deviceFlow(who: Person) {
  const started = await json(
    await form(
      "/api/auth/device/code",
      { client_id: "mb-cli", scope: SCOPE, resource: API },
      {},
    ),
  );
  const user_code = String(started.user_code);
  const post = (by: Person, fields: Record<string, string>) =>
    form("/device", fields, { cookie: by.cookie, origin: BASE });
  expect((await post(who, { user_code })).status).toBe(200);
  return {
    client: "mb-cli",
    secrets: [user_code, String(started.device_code)],
    answer: (answer: Answer, by = who) =>
      post(by, { user_code, decision: answer === "yes" ? "approve" : "deny" }),
  };
}

const FLOWS = [
  ["the consent page", consentFlow, 303],
  ["the device page", deviceFlow, 200],
] as const;

describe.each(FLOWS)("an answer on %s", (_name, flow, answered) => {
  it.each([
    ["yes", "allow"],
    ["no", "deny"],
  ] as const)(
    "of %s is recorded with the client, the scopes and the session, and no secret",
    async (answer, decision) => {
      const who = await person();
      const { client, secrets, answer: give } = await flow(who);
      const response = await give(answer);
      expect(response.status).toBe(answered);
      const rows = await recorded(who);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        principal_kind: "person",
        via: "browser",
        session_id: who.session,
        resource_kind: "oauth_client",
        resource_id: client,
        decision,
        reason: `scopes: ${SCOPE}`,
        roles: ["viewer"],
      });
      const code = new URL(
        response.headers.get("location") ?? "/",
        BASE,
      ).searchParams.get("code");
      const text = JSON.stringify(rows);
      for (const secret of [
        ...secrets,
        ...(code === null ? [] : [code]),
        who.cookie.slice(who.cookie.indexOf("=") + 1),
      ])
        expect(text).not.toContain(secret);
    },
  );

  it.each(["yes", "no"] as const)(
    "of %s changes nothing when its row cannot be written, and can be given again",
    async (answer) => {
      const who = await person();
      const { answer: give } = await flow(who);
      const before = await held(who);
      const record = signInAudit.record.bind(signInAudit);
      const failing = vi
        .spyOn(signInAudit, "record")
        .mockImplementation((event) =>
          event.action === ACTION
            ? Promise.reject(new AuditUnavailable({ cause: "no answer" }))
            : record(event),
        );
      const refused = await give(answer);
      expect(failing).toHaveBeenCalledWith(
        expect.objectContaining({ action: ACTION }),
      );
      expect(refused.status).toBe(503);
      expect(refused.headers.get("location")).toBeNull();
      const text = await refused.text();
      expect(text).toContain("did not work");
      expect(text).toContain("try again");
      expect(text).not.toMatch(/audit|log\b|record/i);
      expect(await held(who)).toEqual(before);
      expect(await recorded(who)).toEqual([]);

      failing.mockRestore();
      expect((await give(answer)).status).toBe(answered);
      expect(await recorded(who)).toHaveLength(1);
    },
  );
});

it("records no answer the person was not asked for", async () => {
  const who = await person();
  const other = await person();
  const { answer: give } = await deviceFlow(who);
  expect((await give("yes", other)).status).toBeGreaterThanOrEqual(400);
  const consent = await consentFlow(who);
  const altered = await consent.answer("yes", who, "client_id=x&sig=y");
  expect(altered.status).toBe(400);
  expect(await recorded(other)).toEqual([]);
  expect(await recorded(who)).toEqual([]);
});
