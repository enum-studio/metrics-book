import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createAuthorizer } from "../access/authorize.js";
import type {
  CatalogAction,
  CatalogRecordType,
} from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import {
  addRecordWriter,
  RECORD_ACTIONS,
  RECORD_TYPES,
  type RecordWriter,
} from "../../test/records.js";
import { grantTimes } from "../../test/grant-times.js";
import { deployRecordTypes } from "../db/migrate.js";
import { createRecordStore } from "./record-store.js";

// The record store names a connector's grant, not the browser session that
// approved it, so a connector a person allowed keeps writing once that
// session has ended; the CLI and the browser keep writing on their live
// session only. The database decides (src/db/connector-grant_security_test.ts).

const owner = new pg.Pool({ connectionString: roleUrl("migrator") });
const api = new pg.Pool({ connectionString: roleUrl("api_rw") });
const CONNECTOR = `connector-${randomUUID()}`;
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
const explain: CatalogAction = {
  name: "close_metric_follow_up",
  label: "Explain and close",
  entity: "orders.order",
  fields: [{ name: "text", type: "text", max: 280 }],
  target: { records: followUp.name, explanation: "annotation" },
  roles: ["account_manager"],
};
const CATALOG = {
  actions: [...RECORD_ACTIONS, explain],
  record_types: [...RECORD_TYPES, followUp],
};
const store = createRecordStore(api, createAuthorizer(cerbosUrl()), CATALOG);

/** What record_apply raises without a live credential. */
const LIVE_CREDENTIAL_REQUIRED = {
  code: "42501",
  constraint: "record_principal_check",
};

let writer: RecordWriter;

/** The person over a client, as authenticate makes them from its token. */
function over(clientId: string, sessionId: string | null): Principal {
  return {
    kind: "person",
    id: writer.id,
    roles: ["account_manager"],
    attributes: {},
    via: clientId === "mb-cli" ? "api" : "mcp",
    client_id: clientId,
    ...(sessionId !== null && { sid: sessionId }),
    scopes: ["metrics:read", "alerts:write"],
    connection: {
      kind: "oauth",
      id: clientId,
      sessionId,
      ...grantTimes(3_600_000),
    },
  };
}

const note = (principal: Principal) =>
  store.createRecord(
    principal,
    randomUUID(),
    "partner_note",
    { entity_key: randomUUID() },
    { text: "from a connector" },
  );

beforeAll(async () => {
  await deployRecordTypes(roleUrl("migrator"), CATALOG.record_types);
  writer = await addRecordWriter(owner);
  // The browser session that approved the connector has passed its day.
  await owner.query(
    "update session set expires_at=now()-interval '1 minute' where id=$1",
    [writer.session],
  );
  await owner.query(
    `insert into oauth_client(id,client_id,name,redirect_uris,token_endpoint_auth_method,application_type,grant_types,scopes,disabled)
      values ($1,$1,'Claude','{https://claude.example.com/callback}','none','web','{authorization_code,refresh_token}','{metrics:read,alerts:write,offline_access}',false),
             ('mb-cli','mb-cli','CLI','{}','none','native','{urn:ietf:params:oauth:grant-type:device_code}','{metrics:read}',false)
      on conflict (client_id) do nothing`,
    [CONNECTOR],
  );
  await owner.query(
    `insert into oauth_consent(id,client_id,user_id,scopes,created_at,updated_at)
      values ($1,$2,$3,'{metrics:read,alerts:write,offline_access}',now() at time zone 'UTC',now() at time zone 'UTC')`,
    [randomUUID(), CONNECTOR, writer.id],
  );
  await owner.query(
    `insert into oauth_refresh_token(id,token,client_id,session_id,user_id,expires_at,created_at,auth_time,scopes)
      values ($1,$1,$2,$3,$4,(now() at time zone 'UTC')+interval '29 days',now() at time zone 'UTC',
        (now() at time zone 'UTC')-interval '1 day','{metrics:read,alerts:write,offline_access}')`,
    [randomUUID(), CONNECTOR, writer.session, writer.id],
  );
});
afterAll(() => Promise.all([owner.end(), api.end()]));

it("writes and explains for a connector whose approving session has ended, named or not", async () => {
  for (const sessionId of [writer.session, null])
    expect((await note(over(CONNECTOR, sessionId))).version).toBe(1);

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
  const opened = await api.query<{ id: string }>(
    "select alert_follow_up_apply($1,$2,'2026-02-28','{}',$3,'net_sales',$4,true) as id",
    [check, `follow_up_${run}`, followUp.name, writer.id],
  );
  const id = opened.rows[0]?.id;
  if (!id) throw new Error("Missing follow-up");
  expect(
    await store.explainAlertFollowUp(
      over(CONNECTOR, writer.session),
      randomUUID(),
      followUp.name,
      id,
      "annotation",
      { text: "Launch moved a week" },
    ),
  ).toEqual({ id, version: 2 });
});

it("still needs a live session for the CLI and the browser", async () => {
  await expect(note(over("mb-cli", writer.session))).rejects.toMatchObject(
    LIVE_CREDENTIAL_REQUIRED,
  );
  await expect(
    note({
      ...over(CONNECTOR, null),
      via: "browser",
      client_id: null,
      connection: { kind: "session", id: writer.session },
    }),
  ).rejects.toMatchObject(LIVE_CREDENTIAL_REQUIRED);
});

it("stops writing for a connector the person disconnected", async () => {
  const principal = over(CONNECTOR, null);
  expect((await note(principal)).version).toBe(1);
  await owner.query(
    "delete from oauth_consent where user_id=$1 and client_id=$2",
    [writer.id, CONNECTOR],
  );
  await expect(note(principal)).rejects.toMatchObject(LIVE_CREDENTIAL_REQUIRED);
});
