import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CatalogRecordType } from "../access/page-catalog.js";
import { createCliDatabase } from "../../test/database.js";
import { RECORD_TYPES } from "../../test/records.js";
import { CONNECTOR_SECONDS } from "../auth/oauth.js";
import { deployRecordTypes } from "./migrate.js";

// A connector a person allowed (Claude, ChatGPT) outlives the browser session
// that approved it, so the database takes its live grant as the credential
// for a write: connector_grant_live (drizzle/0118). The browser and the CLI
// still write only on a live session. These cases talk to Postgres as api_rw
// with no api in front, so a check that moved into TypeScript fails them.

let isolated: Awaited<ReturnType<typeof createCliDatabase>>;
let owner: pg.Pool;
let api: pg.Pool;

const INSUFFICIENT_PRIVILEGE = "42501";
const CONNECTOR = "connector-claude";
const DISABLED = "connector-disabled";
const followUp: CatalogRecordType = {
  name: "metric_follow_up",
  attach: { metrics: "any", date: "point", narrow_by: [] },
  fields: [
    {
      name: "status",
      type: "choice",
      options: ["open", "done"],
      required: true,
    },
    { name: "assignee", type: "person" },
  ],
  edit: "role",
};

type Grant = {
  /** Seconds since the sign-in that connected the client. */
  signedInSecondsAgo?: number;
  expired?: boolean;
  revoked?: boolean;
  impersonated?: boolean;
};

/**
 * A person whose browser session has ended, and the grant they gave a client
 * as Better Auth stores it: a consent and a refresh token. Better Auth's
 * timestamps are UTC wall times.
 */
async function connectorPerson(
  client = CONNECTOR,
  grant: Grant = {},
): Promise<{ id: string; session: string }> {
  const id = `connector_${randomUUID().replaceAll("-", "")}`;
  const session = `session_${id}`;
  await owner.query(
    `insert into "user"(id,name,email,provider,email_verified_at_sign_in,updated_at)
      values ($1,'Connector test',$2,'oidc',true,now())`,
    [id, `${id}@example.com`],
  );
  await owner.query(
    `insert into session(id,user_id,token,expires_at,updated_at,impersonated_by)
      values ($1,$2,$1,now()-interval '1 minute',now(),$3)`,
    [session, id, grant.impersonated ? id : null],
  );
  await owner.query(
    `insert into oauth_consent(id,client_id,user_id,scopes,created_at,updated_at)
      values ($1,$2,$3,'{metrics:read,alerts:write,offline_access}',now() at time zone 'UTC',now() at time zone 'UTC')`,
    [randomUUID(), client, id],
  );
  await addRefreshToken(id, client, session, grant);
  return { id, session };
}

async function addRefreshToken(
  person: string,
  client: string,
  session: string | null,
  { signedInSecondsAgo = 86_400, expired = false, revoked = false }: Grant = {},
) {
  await owner.query(
    `insert into oauth_refresh_token(id,token,client_id,session_id,user_id,expires_at,created_at,revoked,auth_time,scopes)
      values ($1,$1,$2,$3,$4,
        (now() at time zone 'UTC') + case when $5 then interval '-1 minute' else interval '29 days' end,
        now() at time zone 'UTC',
        case when $6 then now() at time zone 'UTC' end,
        (now() at time zone 'UTC') - make_interval(secs => $7::int),
        '{metrics:read,alerts:write,offline_access}')`,
    [
      randomUUID(),
      client,
      session,
      person,
      expired,
      revoked,
      signedInSecondsAgo,
    ],
  );
}

type PgError = { code?: string; constraint?: string };

async function failure(work: Promise<unknown>): Promise<PgError> {
  const error: unknown = await work.then(
    () => null,
    (caught: unknown) => caught,
  );
  if (error === null) throw new Error("expected Postgres to refuse");
  return error as PgError;
}

/** record_apply as the api calls it for a person after Cerbos allowed. */
function write(
  person: string,
  credential: [kind: string, id: string | null],
  client: string | null,
  request = randomUUID(),
  channel = "mcp",
) {
  return api.query<{ result: { id: string; version: number } }>(
    `select record_apply('person',$1,'{}',$2,$3,$4,$5,$6,'allow','create','partner_note',null,$7,$8) as result`,
    [
      person,
      channel,
      client,
      ...credential,
      request,
      JSON.stringify({ entity_key: randomUUID() }),
      JSON.stringify({ text: "from a connector" }),
    ],
  );
}

async function auditOf(request: string) {
  const { rows } = await owner.query<{
    action: string;
    via: string;
    client_id: string | null;
    session_id: string | null;
  }>(
    "select action,via,client_id,session_id from audit_event where request_id=$1 order by id",
    [request],
  );
  return rows;
}

beforeAll(async () => {
  isolated = await createCliDatabase();
  owner = new pg.Pool({ connectionString: isolated.url("migrator") });
  api = new pg.Pool({ connectionString: isolated.url("api_rw") });
  await deployRecordTypes(isolated.url("migrator"), [
    ...RECORD_TYPES,
    followUp,
  ]);
  await owner.query(
    `insert into oauth_client(id,client_id,name,redirect_uris,token_endpoint_auth_method,application_type,grant_types,scopes,disabled)
      values ($1,$1,'Claude','{https://claude.example.com/callback}','none','web','{authorization_code,refresh_token}','{metrics:read,alerts:write,offline_access}',false),
             ($2,$2,'Disabled','{https://disabled.example.com/callback}','none','web','{authorization_code,refresh_token}','{metrics:read,alerts:write,offline_access}',true),
             ('mb-cli','mb-cli','CLI','{}','none','native','{urn:ietf:params:oauth:grant-type:device_code}','{metrics:read}',false)
      on conflict (client_id) do nothing`,
    [CONNECTOR, DISABLED],
  );
});
afterAll(async () => {
  await Promise.all([owner.end(), api.end()]);
  await isolated.close();
});

describe("record_apply", () => {
  it("writes for a connector the person allowed once the session that approved it has ended, and audits its client", async () => {
    const person = await connectorPerson();
    const request = randomUUID();
    const { rows } = await write(
      person.id,
      ["oauth_grant", CONNECTOR],
      CONNECTOR,
      request,
    );
    expect(rows[0]?.result.version).toBe(1);
    // The database's window is the api's: a sign-in an hour short of
    // CONNECTOR_SECONDS still writes, an hour past it does not (below).
    const late = await connectorPerson(CONNECTOR, {
      signedInSecondsAgo: CONNECTOR_SECONDS - 3_600,
    });
    expect(
      (await write(late.id, ["oauth_grant", CONNECTOR], CONNECTOR)).rows[0]
        ?.result.version,
    ).toBe(1);
    expect(await auditOf(request)).toEqual([
      {
        action: "record_create",
        via: "mcp",
        client_id: CONNECTOR,
        session_id: null,
      },
    ]);
    // The session it came from is no credential: its day has passed.
    expect(
      await failure(write(person.id, ["session", person.session], CONNECTOR)),
    ).toMatchObject({
      code: INSUFFICIENT_PRIVILEGE,
      constraint: "record_principal_check",
    });
  });

  it("refuses a connector whose grant has ended, and writes neither audit row nor record", async () => {
    const revoked = await connectorPerson();
    // A revoke and Sign out everywhere delete the consent and the refresh
    // tokens (services/connections.ts, endGrant).
    await owner.query("delete from oauth_consent where user_id=$1", [
      revoked.id,
    ]);
    await owner.query("delete from oauth_refresh_token where user_id=$1", [
      revoked.id,
    ]);
    const consentOnly = await connectorPerson();
    await owner.query("delete from oauth_refresh_token where user_id=$1", [
      consentOnly.id,
    ]);
    const suspended = await connectorPerson();
    await owner.query(
      `update "user" set banned=true,ban_reason='suspended in a test' where id=$1`,
      [suspended.id],
    );
    const cases: [string, string, string | null][] = [
      ["revoked", revoked.id, CONNECTOR],
      ["no refresh token", consentOnly.id, CONNECTOR],
      ["suspended", suspended.id, CONNECTOR],
      [
        "past the connector's lifetime",
        (
          await connectorPerson(CONNECTOR, {
            signedInSecondsAgo: CONNECTOR_SECONDS + 3_600,
          })
        ).id,
        CONNECTOR,
      ],
      [
        "refresh token revoked",
        (await connectorPerson(CONNECTOR, { revoked: true })).id,
        CONNECTOR,
      ],
      [
        "refresh token expired",
        (await connectorPerson(CONNECTOR, { expired: true })).id,
        CONNECTOR,
      ],
      [
        "issued under an impersonation",
        (await connectorPerson(CONNECTOR, { impersonated: true })).id,
        CONNECTOR,
      ],
      ["disabled client", (await connectorPerson(DISABLED)).id, DISABLED],
      [
        "someone else's grant",
        (await connectorPerson()).id,
        "connector-of-nobody",
      ],
      ["no client", (await connectorPerson()).id, null],
    ];
    for (const [name, person, client] of cases) {
      const request = randomUUID();
      const error = await failure(
        write(person, ["oauth_grant", client], client, request),
      );
      expect(error, name).toMatchObject({
        code: INSUFFICIENT_PRIVILEGE,
        constraint: "record_principal_check",
      });
      expect(await auditOf(request), name).toEqual([]);
    }
    // The grant names the client the audit row names, over MCP: no other.
    const live = await connectorPerson();
    expect(
      await failure(write(live.id, ["oauth_grant", CONNECTOR], "mb-cli")),
    ).toMatchObject({ code: INSUFFICIENT_PRIVILEGE });
    for (const channel of ["api", "browser", "cli"])
      expect(
        await failure(
          write(
            live.id,
            ["oauth_grant", CONNECTOR],
            CONNECTOR,
            randomUUID(),
            channel,
          ),
        ),
        channel,
      ).toMatchObject({
        code: INSUFFICIENT_PRIVILEGE,
        constraint: "record_principal_check",
      });
  });

  it("keeps the CLI and service accounts on their own credentials: no grant stands in for them", async () => {
    // A consent and a refresh token for mb-cli, which the device flow never
    // makes, still do not let the CLI write without its live session.
    const cli = await connectorPerson("mb-cli");
    for (const client of ["mb-cli", "sa:reporting"]) {
      const request = randomUUID();
      expect(
        await failure(
          write(cli.id, ["oauth_grant", client], client, request, "api"),
        ),
      ).toMatchObject({
        code: INSUFFICIENT_PRIVILEGE,
        constraint: "record_principal_check",
      });
      expect(await auditOf(request)).toEqual([]);
    }
    expect(
      await failure(write(cli.id, ["session", cli.session], "mb-cli")),
    ).toMatchObject({ code: INSUFFICIENT_PRIVILEGE });
    await owner.query(
      "update session set expires_at=now()+interval '1 hour' where id=$1",
      [cli.session],
    );
    const { rows } = await write(
      cli.id,
      ["session", cli.session],
      "mb-cli",
      randomUUID(),
      "api",
    );
    expect(rows[0]?.result.version).toBe(1);
  });
});

describe("alert_follow_up_explain", () => {
  async function openFollowUp(assignee: string): Promise<string> {
    const run = randomUUID();
    const check = randomUUID();
    await owner.query(
      "insert into run(id,job,trigger,git_sha,status) values($1,'chain','manual','test','passed')",
      [run],
    );
    await owner.query(
      "insert into alert_check(id,run_id,datasets) values($1,$2,array['orders'])",
      [check, run],
    );
    const { rows } = await api.query<{ id: string }>(
      "select alert_follow_up_apply($1,$2,'2026-02-28','{}',$3,'net_sales',$4,true) as id",
      [check, `follow_up_${run}`, followUp.name, assignee],
    );
    const id = rows[0]?.id;
    if (!id) throw new Error("Missing follow-up");
    return id;
  }
  const explain = (
    person: string,
    client: string | null,
    session: string | null,
    id: string,
  ) =>
    api.query<{ result: { id: string; version: number } }>(
      "select alert_follow_up_explain($1,'{}','mcp',$2,$3,$4,$5,$6,'annotation',$7) as result",
      [
        person,
        client,
        session,
        randomUUID(),
        followUp.name,
        id,
        JSON.stringify({ text: "Launch moved a week" }),
      ],
    );

  it("explains on a connector's live grant with no session, and refuses it once the grant is revoked", async () => {
    const person = await connectorPerson();
    const first = await openFollowUp(person.id);
    const { rows } = await explain(person.id, CONNECTOR, null, first);
    expect(rows[0]?.result).toEqual({ id: first, version: 2 });

    const second = await openFollowUp(person.id);
    expect(
      await failure(explain(person.id, CONNECTOR, person.session, second)),
    ).toMatchObject({ code: INSUFFICIENT_PRIVILEGE });
    await owner.query("delete from oauth_refresh_token where user_id=$1", [
      person.id,
    ]);
    expect(
      await failure(explain(person.id, CONNECTOR, null, second)),
    ).toMatchObject({ code: INSUFFICIENT_PRIVILEGE });
    expect(await failure(explain(person.id, null, null, second))).toMatchObject(
      { code: INSUFFICIENT_PRIVILEGE },
    );
  });
});

describe("team_alert_apply and team_alert_mute_apply", () => {
  const rule = (person: string, client: string | null, channel = "mcp") =>
    api.query<{ result: { id: string } }>(
      "select team_alert_apply($1,null,$2,$3,$4,$5) as result",
      [
        person,
        channel,
        client,
        randomUUID(),
        JSON.stringify({
          role: "finance",
          kind: "create",
          label: "Margin",
          metric: "sales.margin",
          when: { below: 38 },
          grain: "month",
          severity: "warning",
        }),
      ],
    );
  const mute = (person: string, client: string | null, target: string) =>
    api.query<{ result: unknown }>(
      "select team_alert_mute_apply($1,null,'mcp',$2,$3,$4,true) as result",
      [person, client, randomUUID(), target],
    );

  let editor: { id: string; session: string };
  beforeAll(async () => {
    editor = await connectorPerson();
    const admin = await connectorPerson();
    await owner.query(
      "update session set expires_at=now()+interval '1 hour' where id=$1",
      [admin.session],
    );
    await owner.query(
      `insert into access_assignment(email,provider,roles,created_by,accepted_user_id,accepted_at) values
        ($1,'oidc','{admin,finance}','test',$2,now()),($3,'oidc','{finance}','test',$4,now())`,
      [
        `${admin.id}@example.com`,
        admin.id,
        `${editor.id}@example.com`,
        editor.id,
      ],
    );
    await api.query("select alert_editors_apply($1,$2,'web',null,$3,$4)", [
      admin.id,
      admin.session,
      randomUUID(),
      JSON.stringify({ role: "finance", revision: "0", people: [editor.id] }),
    ]);
  });

  it("changes and mutes over MCP on a connector's live grant, with no session", async () => {
    const created = (await rule(editor.id, CONNECTOR)).rows[0]?.result;
    if (!created) throw new Error("Missing rule");
    expect(
      (await mute(editor.id, CONNECTOR, created.id)).rows[0]?.result,
    ).toEqual({ id: created.id, muted: true });
    const audit = await owner.query<{ client_id: string; session_id: null }>(
      "select distinct client_id,session_id from audit_event where resource_kind='team_alert' and principal_id=$1",
      [editor.id],
    );
    expect(audit.rows).toEqual([{ client_id: CONNECTOR, session_id: null }]);
  });

  it("refuses a grant over any channel but MCP, for the CLI, and once it ends", async () => {
    for (const [client, channel] of [
      [CONNECTOR, "api"],
      [CONNECTOR, "browser"],
      ["mb-cli", "mcp"],
      [DISABLED, "mcp"],
      [null, "mcp"],
    ] as const)
      expect(
        await failure(rule(editor.id, client, channel)),
        `${String(client)} ${channel}`,
      ).toMatchObject({
        code: INSUFFICIENT_PRIVILEGE,
        constraint: "team_alert_person_required",
      });
    const created = (await rule(editor.id, CONNECTOR)).rows[0]?.result;
    if (!created) throw new Error("Missing rule");
    await owner.query(
      `update "user" set banned=true,ban_reason='suspended in a test' where id=$1`,
      [editor.id],
    );
    try {
      expect(await failure(rule(editor.id, CONNECTOR))).toMatchObject({
        code: INSUFFICIENT_PRIVILEGE,
      });
      // A suspended person holds no role, so the mute finds no rule first.
      expect(
        await failure(mute(editor.id, CONNECTOR, created.id)),
      ).toMatchObject({ code: "P0002" });
    } finally {
      await owner.query(
        `update "user" set banned=false,ban_reason=null where id=$1`,
        [editor.id],
      );
    }
    await owner.query("delete from oauth_consent where user_id=$1", [
      editor.id,
    ]);
    expect(await failure(mute(editor.id, CONNECTOR, created.id))).toMatchObject(
      { code: INSUFFICIENT_PRIVILEGE },
    );
  });
});

it("keeps connector_grant_live out of every role's reach but the definers'", async () => {
  const { rows } = await owner.query<{ role: string }>(
    `select r.rolname as role from pg_roles r
      where has_function_privilege(r.oid,'public.connector_grant_live(text,text)','execute')
        and r.rolname in ('api_rw','jobs_rw','audit_writer','backup_reader','sync_grant_consumer')`,
  );
  expect(rows).toEqual([]);
});
