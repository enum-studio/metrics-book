import { grantAccess } from "../../test/database-grants.js";
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { z } from "zod";
import { build, from, migrator, signIn } from "../../test/service-account.js";
import { signInAudit } from "../../test/sign-in-audit.js";

it("labels audit principals while refusing viewers the labelled audit rows", async () => {
  const built = build([]);
  const admin = await signIn(built, ["admin"]);
  const viewer = await signIn(built, ["viewer"]);
  const session = await built.auth.api.getSession({
    headers: new Headers({ cookie: admin }),
  });
  if (session === null) throw new Error("No test session");
  const missing = randomUUID();
  for (const [kind, id, label] of [
    ["person", session.user.id, session.user.email],
    ["person", missing, missing],
    ["service_account", "display_robot", "display_robot"],
    ["service_account", session.user.id, session.user.id],
  ] as const) {
    await signInAudit.record({
      principal: {
        kind,
        id,
        roles: [],
        attributes: {},
        via: "browser",
        client_id: null,
      },
      requestId: randomUUID(),
      action: "display_fixture",
      resource: { kind: "admin", id: "display_fixture" },
      decision: "deny",
      status: "forbidden",
    });
    const response = await from(
      built.app,
      `/api/v1/admin/audit?principal=${encodeURIComponent(id)}`,
      { headers: { cookie: admin } },
    );
    expect(response.status).toBe(200);
    const page = z
      .object({
        events: z.array(
          z.object({ principal_id: z.string(), principal_label: z.string() }),
        ),
      })
      .parse(await response.json());
    expect(
      page.events.some(
        (event) => event.principal_id === id && event.principal_label === label,
      ),
    ).toBe(true);
  }
  const refused = await from(built.app, "/api/v1/admin/audit", {
    headers: { cookie: viewer },
  });
  expect(refused.status).toBe(403);
  expect(await refused.text()).not.toContain(session.user.email);
});

it("records matched rule definitions and labels only unchanged sign-in rules", async () => {
  const built = build([]);
  const admin = await signIn(built, ["admin"]);
  const subject = await signIn(built, ["viewer"]);
  const session = await built.auth.api.getSession({
    headers: new Headers({ cookie: subject }),
  });
  if (session === null) throw new Error("No test subject");
  built.access.assignments.unshift(
    ...built.access.assignments.splice(
      built.access.assignments.findIndex(
        (rule) => rule.email === session.user.email,
      ),
      1,
    ),
  );
  const index = built.access.assignments.findIndex(
    (rule) => rule.email === session.user.email,
  );
  const original = built.access.assignments[index];
  if (original === undefined) throw new Error("No subject rule");
  const latest = await migrator.query<{ reason: string }>(
    "select reason from audit_event where action = 'sign_in' and principal_id = $1 order by at desc, id desc limit 1",
    [session.user.email],
  );
  const recorded = z
    .object({
      rules: z.array(z.number()),
      rule_definitions: z.array(z.unknown()),
    })
    .parse(JSON.parse(latest.rows[0]?.reason ?? "null"));
  expect(recorded.rule_definitions).toEqual([original]);
  const page = async () => {
    let cursor: string | null = null;
    do {
      const parameters = new URLSearchParams({ limit: "200" });
      if (cursor !== null) parameters.set("cursor", cursor);
      const response = await from(
        built.app,
        `/api/v1/admin/people?${parameters.toString()}`,
        {
          headers: { cookie: admin },
        },
      );
      expect(response.status).toBe(200);
      const answer = z
        .object({
          next_cursor: z.string().nullable(),
          people: z.array(
            z.object({
              email: z.string(),
              rule_matches: z.array(
                z.object({
                  rule: z.number(),
                  matcher: z.record(z.string(), z.string()).nullable(),
                }),
              ),
            }),
          ),
        })
        .parse(await response.json());
      const person = answer.people.find(
        (person) => person.email === session.user.email,
      );
      if (person !== undefined) return person;
      cursor = answer.next_cursor;
    } while (cursor !== null);
    return undefined;
  };
  expect((await page())?.rule_matches).toEqual([
    { rule: index, matcher: { email: session.user.email } },
  ]);
  try {
    for (const replacement of [
      { email: "changed@example.com", roles: ["viewer"] },
      { ...original, roles: ["admin"] },
    ]) {
      built.access.assignments[index] = replacement;
      await grantAccess(built.access.assignments);
      expect((await page())?.rule_matches).toEqual([
        { rule: index, matcher: null },
      ]);
    }
    built.access.assignments.splice(index, 1);
    await grantAccess(built.access.assignments);
    expect((await page())?.rule_matches).toEqual([
      { rule: index, matcher: null },
    ]);
  } finally {
    built.access.assignments[index] = original;
    await grantAccess(built.access.assignments);
  }
  await migrator.query(
    "update audit_event set reason = $1 where action = 'sign_in' and principal_id = $2",
    [JSON.stringify({ rules: [index], roles: ["viewer"] }), session.user.email],
  );
  expect((await page())?.rule_matches).toEqual([
    { rule: index, matcher: null },
  ]);
  const extra = built.access.assignments.length;
  const domain = { domain: "example.com", roles: ["viewer"] };
  const group = { idp_group: "finance", provider: "okta", roles: ["viewer"] };
  Object.assign(domain, { provider: "dev" });
  built.access.assignments.push(domain, group);
  await grantAccess(built.access.assignments);
  try {
    await signInAudit.record({
      principal: {
        kind: "person",
        id: session.user.email,
        roles: ["viewer"],
        attributes: {},
        via: "browser",
        client_id: null,
      },
      requestId: randomUUID(),
      action: "sign_in",
      resource: { kind: "person", id: "sign_in" },
      decision: "allow",
      status: "ok",
      reason: JSON.stringify({
        rules: [index, extra, extra + 1],
        rule_definitions: [original, domain, group],
        roles: ["viewer"],
      }),
    });
    expect((await page())?.rule_matches).toEqual([
      { rule: index, matcher: { email: session.user.email } },
      { rule: extra, matcher: { domain: "example.com" } },
      { rule: extra + 1, matcher: { idp_group: "finance", provider: "okta" } },
    ]);
  } finally {
    built.access.assignments.splice(extra);
    await grantAccess(built.access.assignments);
  }
  await migrator.query(
    "update audit_event set reason=$1 where action='sign_in' and principal_id=$2",
    [
      JSON.stringify({
        rules: [index],
        rule_definitions: [{ email: session.user.email, roles: ["viewer"] }],
      }),
      session.user.email,
    ],
  );
  expect((await page())?.rule_matches).toEqual([
    { rule: index, matcher: null },
  ]);
});
