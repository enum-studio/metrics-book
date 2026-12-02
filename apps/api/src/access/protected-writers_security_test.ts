import pg from "pg";
import { expect, it } from "vitest";
import {
  createCliDatabase,
  superuserUrl,
  type Role,
} from "../../test/database.js";

async function withDatabase(
  role: Role,
  work: (
    blocker: pg.Client,
    writer: pg.Client,
    observer: pg.Client,
  ) => Promise<void>,
  superuser = false,
) {
  const isolated = await createCliDatabase();
  const blockerUrl = new URL(
    superuser ? superuserUrl() : isolated.url("migrator"),
  );
  if (superuser)
    blockerUrl.pathname = new URL(isolated.url("migrator")).pathname;
  const blocker = new pg.Client({ connectionString: blockerUrl.href });
  const writer = new pg.Client({
    connectionString: isolated.url(role),
    statement_timeout: 30_000,
  });
  const observer = new pg.Client({
    connectionString: isolated.url("migrator"),
  });
  try {
    await blocker.connect();
    await writer.connect();
    await observer.connect();
    await work(blocker, writer, observer);
  } finally {
    await Promise.all([blocker.end(), writer.end(), observer.end()]);
    await isolated.close();
  }
}

async function waitsForState(
  blocker: pg.Client,
  writer: pg.Client,
  statement: string,
  values: unknown[],
  beforeRelease: () => Promise<unknown>,
  expectedError?: { code: string; constraint?: string; message: string },
  afterRelease?: () => Promise<unknown>,
) {
  const backend = (
    await writer.query<{ pid: number }>("select pg_backend_pid() as pid")
  ).rows[0];
  const holder = (
    await blocker.query<{ pid: number }>("select pg_backend_pid() as pid")
  ).rows[0];
  if (!backend || !holder) throw new Error("Missing lock-test backend");
  // Observe the actual blocker instead of treating elapsed time as proof of waiting.
  const pending = writer.query(statement, values).then(
    (result) => result,
    (error: unknown) => error,
  );
  try {
    let waiting = false;
    const deadline = Date.now() + 10_000;
    while (!waiting && Date.now() < deadline) {
      waiting =
        (
          await blocker.query<{ waiting: boolean }>(
            "select $1::int = any(pg_blocking_pids($2)) as waiting",
            [holder.pid, backend.pid],
          )
        ).rows[0]?.waiting === true;
      if (!waiting) await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(waiting).toBe(true);
    await beforeRelease();
    await blocker.query("commit");
    await afterRelease?.();
  } finally {
    await blocker.query("rollback");
    // Drain the writer even on assertion failure, before dropping its database.
    expect(await pending).toMatchObject(expectedError ?? { rowCount: 1 });
  }
}

const rows = <T extends pg.QueryResultRow>(
  client: pg.Client,
  sql: string,
  values: unknown[] = [],
) => client.query<T>(sql, values).then((result) => result.rows);

const PERSON = `insert into "user"(id,name,email,provider,email_verified_at_sign_in)
  values($1,'Protected writer',$2,'oidc',true)`;

it.each([
  [
    "email",
    "update \"user\" set email='changed@example.com' where id=$1 returning email as value",
    "changed@example.com",
    "api_rw",
  ],
  [
    "provider",
    "update \"user\" set provider='other_oidc' where id=$1 returning provider as value",
    "other_oidc",
    "api_rw",
  ],
  [
    "domain_verified",
    'update "user" set domain_verified=true where id=$1 returning domain_verified as value',
    true,
    "api_rw",
  ],
  [
    "groups",
    "update \"user\" set groups='{finance}' where id=$1 returning groups as value",
    ["finance"],
    "api_rw",
  ],
  [
    "ban_reason",
    "update \"user\" set ban_reason='Review' where id=$1 returning ban_reason as value",
    "Review",
    "migrator",
  ],
  [
    "delete",
    'delete from "user" where id=$1 returning id as value',
    "person",
    "migrator",
  ],
] satisfies [string, string, unknown, Role][])(
  "reserves state before the %s writer locks the person",
  async (field, statement, value, role) => {
    await withDatabase(role, async (blocker, writer) => {
      await blocker.query(PERSON, ["person", "person@example.com"]);
      if (field === "ban_reason")
        await blocker.query(
          "update \"user\" set banned=true,ban_reason='Initial suspension' where id='person'",
        );
      await blocker.query("begin");
      await blocker.query("select lock_access_state()");
      await waitsForState(blocker, writer, statement, ["person"], async () => {
        expect(
          await rows(
            blocker,
            'select id from "user" where id=$1 for update nowait',
            ["person"],
          ),
        ).toEqual([{ id: "person" }]);
      });
      if (field === "delete") {
        expect(await rows(blocker, 'select id from "user"')).toEqual([]);
      } else {
        const changed = await rows(
          blocker,
          `select email,provider,domain_verified,groups,ban_reason from "user" where id=$1`,
          ["person"],
        );
        expect(changed).toEqual([expect.objectContaining({ [field]: value })]);
      }
    });
  },
);

const START = `insert into access_impersonation(id,actor_person_id,target_person_id,actor_session_id,target_session_id,expires_at)
  values('00000000-0000-0000-0000-000000000001','actor','target','actor-session','target-session',now()+interval '5 minutes')`;
const END =
  "update access_impersonation set ended_at=clock_timestamp(),end_reason='return' where id=$1";
const CONTEXT_ID = "00000000-0000-0000-0000-000000000001";

it.each([
  ["table start", START, [], false, "migrator"],
  ["table end", END, [CONTEXT_ID], true, "migrator"],
  [
    "function start",
    "select impersonation_start('actor-session','target-session',gen_random_uuid())",
    [],
    false,
    "api_rw",
  ],
  [
    "function end",
    "select impersonation_end($1,'return',gen_random_uuid())",
    [CONTEXT_ID],
    true,
    "api_rw",
  ],
] satisfies [string, string, unknown[], boolean, Role][])(
  "serializes impersonation %s and refuses starts after suspension or revocation",
  async (name, statement, values, ending, role) => {
    for (const rival of ["suspension", "revocation"]) {
      const provesSuspension =
        name === "function start" && rival === "suspension";
      await withDatabase(
        role,
        async (blocker, writer) => {
          await blocker.query(PERSON, ["actor", "actor@example.com"]);
          await blocker.query(PERSON, ["target", "target@example.com"]);
          await blocker.query(`insert into session(id,user_id,token,updated_at,expires_at,impersonated_by)
          values('actor-session','actor','synthetic-actor',now(),now()+interval '1 day',null),
          ('target-session','target','synthetic-target',now(),now()+interval '5 minutes',null)`);
          await blocker.query(
            "insert into access_assignment(domain,provider,roles,created_by) values('example.com','oidc','{viewer}','operator')",
          );
          if (name === "function start") {
            await blocker.query(`insert into access_assignment(email,provider,roles,created_by,accepted_user_id,accepted_at)
            values('actor@example.com','oidc','{admin}','operator','actor',clock_timestamp())`);
          }
          if (ending) {
            await blocker.query(
              "update session set impersonated_by='actor' where id='target-session'",
            );
            await blocker.query(START);
          }
          await blocker.query("begin");
          await blocker.query("select lock_access_state()");
          if (provesSuspension) {
            const suspension = await blocker.query<{
              result: { person: { id: string; banned: boolean } };
            }>(
              "select access_apply('actor','actor-session','web','test',gen_random_uuid(),$1) as result",
              [
                JSON.stringify({
                  kind: "suspend",
                  person_id: "target",
                  reason: "Lock test",
                }),
              ],
            );
            expect(suspension.rows[0]?.result).toEqual({
              person: { id: "target", banned: true },
            });
            expect(
              await rows(
                blocker,
                "select id from session where id='target-session'",
              ),
            ).toEqual([]);
            expect(
              await rows(
                blocker,
                "select banned from \"user\" where id='target'",
              ),
            ).toEqual([{ banned: true }]);
          } else if (rival === "suspension") {
            await blocker.query(
              "update \"user\" set banned=true,ban_reason='Test suspension' where id='target'",
            );
          } else {
            await blocker.query(
              "update access_assignment set state='revoked',revoked_at=now() where accepted_user_id is distinct from 'actor'",
            );
          }
          await waitsForState(
            blocker,
            writer,
            statement,
            values,
            async () => {
              expect(
                await rows(
                  blocker,
                  "select ended_at from access_impersonation for update nowait",
                ),
              ).toEqual(ending ? [{ ended_at: null }] : []);
            },
            name === "function start"
              ? { code: "42501", message: "insufficient_privilege" }
              : undefined,
          );
          expect(
            await rows(
              blocker,
              "select ended_at is not null as ended,end_reason from access_impersonation",
            ),
          ).toEqual(
            name === "function start"
              ? []
              : [{ ended: ending, end_reason: ending ? "return" : null }],
          );
          expect(
            await rows(
              blocker,
              "select banned from \"user\" where id='target'",
            ),
          ).toEqual([{ banned: rival === "suspension" }]);
          expect(
            await rows(
              blocker,
              "select state from access_assignment order by state",
            ),
          ).toEqual([
            ...(name === "function start" ? [{ state: "active" }] : []),
            { state: rival === "revocation" ? "revoked" : "active" },
          ]);
        },
        provesSuspension,
      );
    }
  },
);

it.each([false, true])(
  "checks local claim state before reservation when initialized=%s",
  async (initialized) => {
    await withDatabase(
      "migrator",
      async (blocker, writer, observer) => {
        if (initialized) {
          await blocker.query(PERSON, ["anchor", "anchor@example.com"]);
          await blocker.query(`insert into access_assignment(email,provider,roles,created_by,accepted_user_id,accepted_at)
        values('anchor@example.com','oidc','{admin}','operator','anchor',now())`);
          expect(
            await rows(
              blocker,
              "select initialized,access_has_anchor() as anchor from access_state",
            ),
          ).toEqual([{ initialized: true, anchor: true }]);
        }
        const expected = initialized
          ? {
              code: "23514",
              constraint: "access_last_admin_check",
              message: "Restore valid initialized state",
            }
          : {
              code: "23514",
              constraint: "access_bootstrap_pending_check",
              message: "Bootstrap is already pending",
            };
        await blocker.query("begin");
        if (initialized) {
          await blocker.query("set local session_replication_role='replica'");
        }
        await blocker.query("select lock_access_state()");
        if (initialized) {
          await blocker.query(
            "update \"user\" set banned=true,ban_reason='Test suspension' where id='anchor'",
          );
        } else {
          await blocker.query(
            "select access_local_claim('rival@example.com','oidc','operator','Lock test')",
          );
        }
        await waitsForState(
          blocker,
          writer,
          "select access_local_claim('claim@example.com','oidc','operator','Lock test')",
          [],
          async () => {
            if (initialized) {
              expect(
                await rows(
                  blocker,
                  `select u.banned,access_has_anchor() as anchor from "user" u cross join access_state where u.id='anchor'`,
                ),
              ).toEqual([{ banned: true, anchor: false }]);
            } else {
              expect(
                await rows(
                  blocker,
                  "select id from access_assignment where email='rival@example.com'",
                ),
              ).toHaveLength(1);
            }
          },
          expected,
          initialized
            ? async () => {
                expect(
                  await rows(
                    observer,
                    `select u.banned,access_has_anchor() as anchor from "user" u cross join access_state where u.id='anchor'`,
                  ),
                ).toEqual([{ banned: true, anchor: false }]);
              }
            : undefined,
        );
        expect(
          await rows(
            blocker,
            "select email,state,claim_kind from access_assignment where claim_kind in ('local','recovery')",
          ),
        ).toEqual(
          initialized
            ? []
            : [
                {
                  email: "rival@example.com",
                  state: "pending",
                  claim_kind: "local",
                },
              ],
        );
        expect(
          await rows(
            blocker,
            "select action from audit_event where principal_id='operator'",
          ),
        ).toEqual(initialized ? [] : [{ action: "access_bootstrap" }]);
      },
      initialized,
    );
  },
);
