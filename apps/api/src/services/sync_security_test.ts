import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createServer, request as httpRequest } from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { createAuthorizer } from "../access/authorize.js";
import type { Connection, Principal } from "../access/principal.js";
import { cerbosUrl } from "../../test/database.js";
import { startCerbosPolicy } from "../../test/cerbos-policy.js";
import { build, signIn, migrator } from "../../test/service-account.js";
import { binding } from "../../test/sync-database.js";
import {
  DATASETS,
  entry,
  MANIFEST,
  syncServiceFixture,
} from "../../test/sync-service.js";
import {
  admitSync,
  consumeSync,
  decideSync,
  enqueueManualSync,
  pendingSync,
  pollSync,
  revokeSync,
  writeSyncResult,
  type SyncCallerMode,
} from "../db/sync-grants.js";
import { verifySync } from "../db/sync-verification.js";
import { revalidateCaller } from "./sync.js";
import type { SyncEntry } from "./sync-project.js";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});
const principal = (roles: string[]): Principal => ({
  id: "sync_customers",
  kind: "service_account",
  roles,
  attributes: {},
  via: "api",
  client_id: null,
});
const resource = { kind: "sync", id: "customers", attr: {} } as const;

it("requires a project allow for the dedicated service account", async () => {
  const policy = startCerbosPolicy({
    "sync.yaml": `
    - actions: [send, preview]
      effect: EFFECT_ALLOW
      roles: [sync_customers]
      condition:
        match:
          expr: P.attr.principal_kind == "service_account" && P.id == "sync_customers" && R.id == "customers"
`,
  });
  cleanup.push(() => {
    policy.close();
    return Promise.resolve();
  });
  const authorizer = createAuthorizer(policy.url);
  for (const action of ["send", "preview"]) {
    expect(
      await authorizer.authorize(
        principal(["sync_customers"]),
        action,
        [resource],
        { signal: new AbortController().signal },
      ),
    ).toEqual([true]);
    expect(
      await authorizer.authorize(
        { ...principal(["sync_customers"]), id: "scheduler" },
        action,
        [resource],
      ),
    ).toEqual([false]);
    expect(
      await authorizer.authorize(
        { ...principal(["sync_customers"]), kind: "person" },
        action,
        [resource],
      ),
    ).toEqual([false]);
  }
});

it("gives existing roles no export or preview permission", async () => {
  const authorizer = createAuthorizer(cerbosUrl());
  for (const role of [
    "viewer",
    "admin",
    "agent_readonly",
    "sync_customers",
    "no_permissions",
  ])
    for (const action of ["send", "preview"])
      expect(
        await authorizer.authorize(principal([role]), action, [resource]),
      ).toEqual([false]);
});

it("cancels sync work and refuses a second active sync decision", async () => {
  const entered = Promise.withResolvers<undefined>();
  let requests = 0;
  let hold = true;
  const server = createServer((incoming, outgoing) => {
    requests++;
    const relay = httpRequest(
      new URL(incoming.url ?? "/", cerbosUrl()),
      {
        method: incoming.method,
        headers: incoming.headers,
      },
      (response) => {
        if (hold) {
          response.pause();
          entered.resolve(undefined);
        } else {
          outgoing.writeHead(response.statusCode ?? 502, response.headers);
          response.pipe(outgoing);
        }
      },
    );
    relay.on("error", (error) => outgoing.destroy(error));
    outgoing.once("close", () => relay.destroy());
    incoming.pipe(relay);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      }),
    );
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No listener");
  const authorizer = createAuthorizer(
    new URL(`http://127.0.0.1:${String(address.port)}`),
  );
  const abort = new AbortController();
  const decision = authorizer.authorize(
    principal(["sync_customers"]),
    "send",
    [resource],
    { signal: abort.signal },
  );
  const refused = expect(decision).rejects.toThrow("Cerbos could not decide");
  try {
    await entered.promise;
    await expect(
      authorizer.authorize(principal(["sync_customers"]), "send", [resource], {
        signal: abort.signal,
      }),
    ).rejects.toThrow("Cerbos could not decide");
    expect(requests).toBe(1);
  } finally {
    abort.abort();
    await refused;
  }
  await expect(
    authorizer.authorize(principal(["sync_customers"]), "send", [resource], {
      signal: abort.signal,
    }),
  ).rejects.toThrow("Cerbos could not decide");
  expect(requests).toBe(1);
  hold = false;
  expect(
    await authorizer.authorize(
      principal(["admin"]),
      "query",
      [{ kind: "dataset", id: "orders", attr: {} }],
      { signal: new AbortController().signal },
    ),
  ).toEqual([true]);
  expect(requests).toBe(2);
  hold = true;
  await expect(
    authorizer.authorize(
      principal(["admin"]),
      "query",
      [{ kind: "dataset", id: "orders", attr: {} }],
      { signal: new AbortController().signal },
    ),
  ).rejects.toThrow("Cerbos could not decide");
  expect(requests).toBe(3);
  hold = false;
  expect(
    await authorizer.authorize(
      principal(["admin"]),
      "query",
      [{ kind: "dataset", id: "orders", attr: {} }],
      { signal: new AbortController().signal },
    ),
  ).toEqual([true]);
  expect(requests).toBe(4);
});

describe("the sync authorization service", () => {
  const fixture = syncServiceFixture();
  const { database } = fixture;
  const { admin, api, jobs } = database;
  const built = build([]);
  beforeAll(() => fixture.start());
  afterAll(() => fixture.stop());
  const grant = (id: string | null) =>
    admin.query(
      "select principal,fields,origin,manifest_digest,limits->>'max_rows' as max_rows from sync_grant where id=$1",
      [id],
    );
  const audits = (action: string) =>
    admin.query(
      "select principal_kind,principal_id,decision,status,reason from audit_event where action=$1 and request_id=any(select id from sync_authorization_request) order by id",
      [action],
    );

  it("grants a scheduled read only to the deployed account for the live publish", async () => {
    const { source_run_id } = await fixture.reset();
    const service = fixture.service();
    const granted = await fixture.decide(service);
    expect(granted.code).toBeNull();
    expect((await grant(granted.grant_id)).rows).toEqual([
      {
        principal: "sync_customers",
        fields: ["customer_id", "email"],
        origin: "https://recipient.example.com",
        manifest_digest: MANIFEST,
        max_rows: "1000",
      },
    ]);
    expect((await audits("sync_decision")).rows).toEqual([
      expect.objectContaining({
        principal_id: "sync_customers",
        decision: "allow",
      }),
    ]);
    // Scheduled work cannot preview, and a later publish ends this one's live status.
    expect((await fixture.decide(service, "preview")).code).toBe(
      "sync.caller_unverified",
    );
    const newer = await fixture.run("chain", "schedule", "passed");
    await jobs.query(
      "insert into run_step(run_id,name,kind,started_at,wall_ms,status) values($1,'publish','publish',now(),1,'passed')",
      [newer],
    );
    const stale = await fixture.decide(service);
    expect(stale).toMatchObject({
      grant_id: null,
      code: "sync.snapshot_unavailable",
    });
    expect(source_run_id).not.toBe(newer);
  });

  it("refuses in sync_decide a scheduled request whose source is not the live publish", async () => {
    await fixture.reset("schedule");
    const direct = async () => {
      const { request_id } = await database.request("read");
      return decideSync(api, database.decision(request_id));
    };
    expect(await direct()).not.toBeNull();
    await jobs.query(
      "insert into run_step(run_id,name,kind,started_at,wall_ms,status) values($1,'publish','publish',now(),1,'passed')",
      [await fixture.run("chain", "schedule", "passed")],
    );
    await expect(direct()).rejects.toMatchObject({
      code: "sync.unavailable",
    });
  });

  it("resolves only the dedicated declared account, never a scheduler or an admin", async () => {
    await fixture.reset();
    for (const principal of ["sync_admin", "scheduler", "sync_undeclared"])
      expect(
        await fixture.decide(fixture.service([entry({ principal })])),
      ).toMatchObject({ grant_id: null, code: "sync.unavailable" });
    expect(() => fixture.service([entry(), entry({ name: "second" })])).toThrow(
      "own account",
    );
    for (const catalog of [
      { git_sha: "f".repeat(40), definition_digest: binding.definition_digest },
      // A catalog built from another tree under the deployed SHA.
      { git_sha: binding.git_sha, definition_digest: "f".repeat(64) },
    ])
      expect(() =>
        fixture.service([entry()], {
          catalog: { ...catalog, syncs: new Map() },
        }),
      ).toThrow("sync.definition_changed");
  });

  it("answers hidden and missing syncs identically", async () => {
    const observe = async (syncs: ReturnType<typeof entry>[]) => {
      await fixture.reset();
      const outcome = await fixture.decide(fixture.service(syncs));
      return {
        outcome: { ...outcome, request_id: null },
        poll: await pollSync(database.consumer, outcome.request_id),
        open: (
          await api.query(
            "select count(*)::int as n from sync_authorization_request where completed_at is null",
          )
        ).rows,
        grants: (await admin.query("select count(*)::int as n from sync_grant"))
          .rows,
      };
    };
    const missing = await observe([]);
    const hidden = await observe([entry({ principal: "sync_blind" })]);
    expect(hidden).toEqual(missing);
    expect(missing.outcome).toEqual({
      request_id: null,
      grant_id: null,
      code: "sync.unavailable",
    });
  });

  it("refuses direct mart grants for sources with assigned row permissions", async () => {
    await fixture.reset();
    const scoped = fixture.service([entry()], {
      datasets: {
        ...DATASETS,
        rowRules: () => [{ field: "customer.unit", attribute: "units" }],
      },
    });
    expect(await fixture.decide(scoped)).toMatchObject({
      grant_id: null,
      code: "sync.mapping_invalid",
    });
    expect(
      (await admin.query("select count(*)::int as n from sync_grant")).rows,
    ).toEqual([{ n: 0 }]);
  });
  it("refuses unmapped physical columns, inconsistent classification and unknown datasets", async () => {
    const fields = entry().fields;
    const cases: [Partial<SyncEntry>, string][] = [
      [{ fields: fields.slice(0, 1) }, "sync.mapping_invalid"],
      [{ columns: ["customer_id", "customer_id"] }, "sync.mapping_invalid"],
      [
        { fields: fields.map((each) => ({ ...each, dataset: "unknown" })) },
        "sync.mapping_invalid",
      ],
      [
        {
          fields: fields.map((each) => ({
            ...each,
            dataset: "crm_restricted",
          })),
        },
        "sync.classification_invalid",
      ],
    ];
    for (const [overrides, code] of cases) {
      await fixture.reset();
      expect(
        await fixture.decide(fixture.service([entry(overrides)])),
      ).toMatchObject({ grant_id: null, code });
    }
  });

  it("sends a pii column's restriction to the policy and needs the restricted grant", async () => {
    const pii = entry({
      fields: entry().fields.map((each) => ({
        ...each,
        restricted: each.column === "email",
      })),
    });
    await fixture.reset();
    expect(await fixture.decide(fixture.service([pii]))).toMatchObject({
      grant_id: null,
      code: "sync.unavailable",
    });
    await fixture.reset();
    const restricted = await fixture.decide(
      fixture.service([{ ...pii, principal: "sync_restricted" }]),
    );
    expect(restricted.code).toBeNull();
    expect((await grant(restricted.grant_id)).rows).toHaveLength(1);
  });

  it("refuses another definition, source SHA or missing build digest before Cerbos", async () => {
    await fixture.reset();
    const service = fixture.service();
    expect(await fixture.decide(service, "read", "f".repeat(64))).toMatchObject(
      { code: "sync.definition_changed" },
    );
    const { source_run_id } = await fixture.reset();
    await jobs.query(
      "update run_step set detail='{}' where run_id=$1 and kind='dbt_build'",
      [source_run_id],
    );
    expect(await fixture.decide(service)).toMatchObject({
      code: "sync.snapshot_unavailable",
    });
    const other = await fixture.reset();
    await jobs.query("update run set git_sha=$2 where id=$1", [
      other.source_run_id,
      "9".repeat(40),
    ]);
    expect(await fixture.decide(service)).toMatchObject({
      grant_id: null,
      code: "sync.snapshot_unavailable",
    });
  });

  it("issues nothing without current evidence for the deployed SHA, and never reuses a grant", async () => {
    await fixture.reset();
    const service = fixture.service();
    await database.verify(false);
    expect(await fixture.decide(service)).toMatchObject({
      grant_id: null,
      code: "unavailable",
    });
    await verifySync(api, {
      ...binding,
      git_sha: "9".repeat(40),
      valid: true,
      lifetime_seconds: 300,
    });
    expect((await fixture.decide(service)).grant_id).toBeNull();
    await database.verify();
    const first = await fixture.decide(service);
    if (!first.grant_id) throw new Error("Expected a grant");
    await consumeSync(database.consumer, first.grant_id);
    await revokeSync(api, first.grant_id);
    // A restarted service decides afresh; the consumed or revoked grant stays spent.
    const second = await fixture.decide(fixture.service());
    expect(second.grant_id).not.toBe(first.grant_id);
    expect(await pollSync(database.consumer, first.request_id)).toBeNull();
    await expect(
      consumeSync(database.consumer, first.grant_id),
    ).rejects.toMatchObject({ code: "sync.unavailable" });
  });

  it("refuses with no grant when Cerbos is down or the decision audit fails", async () => {
    await fixture.reset();
    const down = fixture.service([entry()], {
      authorizer: createAuthorizer(new URL("http://127.0.0.1:9")),
    });
    expect(await fixture.decide(down)).toMatchObject({
      grant_id: null,
      code: "unavailable",
    });
    await admin.query(`create function pg_temp.sync_refuse_audit() returns trigger language plpgsql as $$
      begin if new.action='sync_decision' and new.decision='allow' then raise exception 'audit down'; end if; return new; end $$`);
    await admin.query(
      "create trigger sync_refuse_audit before insert on audit_event for each row execute function pg_temp.sync_refuse_audit()",
    );
    try {
      expect(await fixture.decide(fixture.service())).toMatchObject({
        grant_id: null,
        code: "unavailable",
      });
    } finally {
      await admin.query("drop trigger sync_refuse_audit on audit_event");
    }
    expect(
      (await admin.query("select count(*)::int as n from sync_grant")).rows,
    ).toEqual([{ n: 0 }]);
  });

  describe("manual callers", () => {
    const revalidate = revalidateCaller(built.auth);
    async function caller(
      roles: string[],
      mode: SyncCallerMode,
      recorded: {
        sync_name?: string;
        source_run_id?: string;
        selection?: "served" | "named";
        failed_run_id?: string;
      } = {},
    ) {
      const { source_run_id, invocation_run_id } =
        await fixture.reset("manual");
      const cookie = await signIn(built, roles);
      const session = await built.auth.api.getSession({
        headers: new Headers({ cookie }),
      });
      if (!session) throw new Error("Missing test session");
      const connection: Connection = {
        kind: "session",
        id: session.session.id,
      };
      const queued = await enqueueManualSync(api, {
        sync_name: "customers",
        definition_digest: binding.definition_digest,
        source_run_id,
        selection: "served",
        failed_run_id: null,
        ...recorded,
        mode,
        principal: { kind: "person", id: session.user.id, via: "browser" },
        connection,
        address: null,
      });
      await jobs.query(
        "update job_request set run_id=$2,taken_at=now() where id=$1",
        [queued, invocation_run_id],
      );
      return { queued, session, source_run_id };
    }

    it("grants a preview to an authenticated caller with caller-plus-account eligibility", async () => {
      const { session } = await caller(
        ["crm_viewer", "sync_previewer"],
        "preview",
      );
      const service = fixture.service([entry()], { revalidate });
      const allowed = await fixture.decide(service, "preview");
      expect(allowed.code).toBeNull();
      expect((await audits("sync_caller")).rows).toEqual([
        {
          principal_kind: "person",
          principal_id: session.user.id,
          decision: "allow",
          status: "ok",
          reason: null,
        },
      ]);
      // The account's own eligibility still decides a preview.
      expect(
        await fixture.decide(
          fixture.service([entry({ principal: "sync_blind" })], { revalidate }),
          "preview",
        ),
      ).toMatchObject({ grant_id: null, code: "sync.unavailable" });
      await caller(["crm_viewer"], "preview");
      expect(await fixture.decide(service, "preview")).toMatchObject({
        grant_id: null,
        code: "sync.unavailable",
      });
      expect((await audits("sync_caller")).rows).toEqual([
        expect.objectContaining({ decision: "deny", reason: "forbidden" }),
      ]);
    });

    it("needs ops queue for a manual run and a live credential for every grant", async () => {
      const { session } = await caller(["ops_reader"], "run");
      const service = fixture.service([entry()], { revalidate });
      expect((await fixture.decide(service, "read")).code).toBeNull();
      await migrator.query("delete from session where id=$1", [
        session.session.id,
      ]);
      expect(await fixture.decide(service, "send")).toMatchObject({
        grant_id: null,
        code: "sync.caller_unverified",
      });
      await caller(["crm_viewer"], "run");
      expect(await fixture.decide(service, "read")).toMatchObject({
        grant_id: null,
        code: "sync.unavailable",
      });
    });

    it("never takes requested_by, a scheduler name or a rebound record as a caller", async () => {
      const forged = await fixture.reset("manual");
      // Jobs cannot enqueue this forgery; seed it as owner to test authorization too.
      await fixture.database.admin.query(
        "insert into job_request(job,trigger,args,requested_by,run_id,taken_at) values('sync','manual',jsonb_build_object('sync_name','customers','definition_digest',$3::text,'source_run_id',$2::text,'mode','preview'),'scheduler',$1,now())",
        [
          forged.invocation_run_id,
          forged.source_run_id,
          binding.definition_digest,
        ],
      );
      // Even a caller check that would pass cannot help without the API's record.
      const service = fixture.service([entry()], {
        revalidate: () =>
          Promise.resolve({
            kind: "person",
            id: "scheduler",
            roles: ["crm_viewer", "sync_previewer"],
            attributes: {},
            via: "browser",
            client_id: null,
          }),
      });
      expect(await fixture.decide(service, "preview")).toMatchObject({
        grant_id: null,
        code: "sync.caller_unverified",
      });
      const connection = { kind: "session", id: "forged" };
      for (const statement of [
        "insert into sync_caller(job_request_id,sync_name,source_run_id,mode,principal_kind,principal_id,via,connection,created_at,expires_at) select id,'customers',(args->>'source_run_id')::uuid,'preview','person','forged','browser',$1,now(),now()+interval '1 minute' from job_request limit 1",
        "select sync_enqueue_manual('customers',repeat('b',64),gen_random_uuid(),'preview',null,'person','forged','browser',$1,null,'served',false)",
        "select sync_caller_decide(gen_random_uuid(),true,'{}',null)",
        "select * from sync_caller_for(gen_random_uuid())",
        "select from sync_caller",
        "update sync_caller set invocation_run_id=gen_random_uuid()",
      ])
        await expect(
          jobs.query(statement, statement.includes("$1") ? [connection] : []),
        ).rejects.toMatchObject({ code: "42501" });
      // A caller bound to one invocation cannot authorize another.
      const { queued, source_run_id } = await caller(
        ["crm_viewer", "sync_previewer"],
        "preview",
      );
      const bound = fixture.service([entry()], { revalidate });
      expect((await fixture.decide(bound, "preview")).code).toBeNull();
      const second = await fixture.run("sync", "manual", "running");
      await jobs.query("update job_request set run_id=$2 where id=$1", [
        queued,
        second,
      ]);
      await admin.query(
        "update sync_admission set last_admitted_at=clock_timestamp()-interval '1 second'",
      );
      await admitSync(jobs, {
        request_id: randomUUID(),
        sync_name: "customers",
        source_run_id,
        invocation_run_id: second,
        definition_digest: binding.definition_digest,
        ordinal: 0,
        operation: "preview",
        rows: 10,
        bytes: 1000,
        requests: 1,
        callback_requests: 1,
      });
      const rebound = await pendingSync(api);
      if (!rebound) throw new Error("Expected an admitted request");
      expect(await bound.decide(rebound)).toMatchObject({
        grant_id: null,
        code: "sync.caller_unverified",
      });
    });

    it("refuses a caller recorded for another sync, source or operation, or past 20 minutes", async () => {
      const service = fixture.service([entry()], { revalidate });
      const refused = { grant_id: null, code: "sync.caller_unverified" };
      await caller(["ops_reader"], "run", { sync_name: "orders" });
      expect(await fixture.decide(service, "read")).toMatchObject(refused);
      const other = await fixture.run("chain", "manual", "passed");
      await caller(["ops_reader"], "run", { source_run_id: other });
      expect(await fixture.decide(service, "read")).toMatchObject(refused);
      await caller(["crm_viewer", "sync_previewer"], "preview");
      expect(await fixture.decide(service, "read")).toMatchObject(refused);
      const age = (minutes: number) =>
        admin.query(
          "update sync_caller set created_at=created_at-make_interval(mins=>$1),expires_at=expires_at-make_interval(mins=>$1)",
          [minutes],
        );
      await caller(["ops_reader"], "run");
      await age(19);
      expect((await fixture.decide(service, "read")).code).toBeNull();
      await caller(["ops_reader"], "run");
      await age(21);
      expect(await fixture.decide(service, "read")).toMatchObject(refused);
    });

    it("takes the served generation only while served, and a rolled-back publish only by name", async () => {
      const service = fixture.service([entry()], { revalidate });
      const gone = { grant_id: null, code: "sync.snapshot_unavailable" };
      const step = async (kind: "publish" | "rollback") =>
        jobs.query(
          "insert into run_step(run_id,name,kind,started_at,wall_ms,status) values($1,$2,$2,now(),1,'passed')",
          [await fixture.run("chain", "manual", "passed"), kind],
        );
      await caller(["ops_reader"], "run");
      await step("publish");
      expect(await fixture.decide(service, "read")).toMatchObject(gone);
      await caller(["ops_reader"], "run", { selection: "named" });
      await step("rollback");
      expect((await fixture.decide(service, "read")).code).toBeNull();
      const { source_run_id } = await caller(["ops_reader"], "run", {
        selection: "named",
      });
      await admin.query(
        "update run_step set status='failed' where run_id=$1 and kind='publish'",
        [source_run_id],
      );
      expect(await fixture.decide(service, "read")).toMatchObject(gone);
      await expect(
        admin.query("update sync_caller set selection='latest'"),
      ).rejects.toMatchObject({ constraint: "sync_caller_binding_check" });
    });

    it("refuses in sync_decide a served caller's source that is no longer served", async () => {
      const direct = async () => {
        await admin.query(
          "update sync_authorization_request set completed_at=clock_timestamp() where completed_at is null",
        );
        const { request_id } = await database.request("read");
        return decideSync(api, database.decision(request_id));
      };
      const supersede = async () =>
        jobs.query(
          "insert into run_step(run_id,name,kind,started_at,wall_ms,status) values($1,'publish','publish',now(),1,'passed')",
          [await fixture.run("chain", "manual", "passed")],
        );
      await caller(["ops_reader"], "run");
      expect(await direct()).not.toBeNull();
      await supersede();
      await expect(direct()).rejects.toMatchObject({
        code: "sync.unavailable",
      });
      await caller(["ops_reader"], "run", { selection: "named" });
      await supersede();
      expect(await direct()).not.toBeNull();
    });

    it("audits a caller whose credential check or Cerbos call fails", async () => {
      const { session } = await caller(["ops_reader"], "run");
      const failed = {
        principal_kind: "person",
        principal_id: session.user.id,
        decision: "deny",
        status: "forbidden",
        reason: "sync.unavailable",
      };
      const lost = fixture.service([entry()], {
        revalidate: () => Promise.reject(new Error("credential store down")),
      });
      expect(await fixture.decide(lost, "read")).toMatchObject({
        grant_id: null,
        code: "unavailable",
      });
      expect((await audits("sync_caller")).rows).toEqual([failed]);
      const repeat = await caller(["ops_reader"], "run");
      const down = fixture.service([entry()], {
        revalidate,
        authorizer: createAuthorizer(new URL("http://127.0.0.1:9")),
      });
      expect(await fixture.decide(down, "read")).toMatchObject({
        grant_id: null,
        code: "unavailable",
      });
      expect((await audits("sync_caller")).rows).toEqual([
        { ...failed, principal_id: repeat.session.user.id },
      ]);
    });

    it("audits a caller and the account when the deadline passes", async () => {
      await caller(["ops_reader"], "run");
      // Answer the credential check too late for a Cerbos call, in time for audit.
      const slow = fixture.service([entry()], {
        revalidate: async (recorded) => {
          const person = await revalidate(recorded);
          const { rows } = await admin.query<{ ms: number }>(
            "select extract(epoch from deadline)*1000 as ms from sync_authorization_request where completed_at is null",
          );
          const wait = Number(rows[0]?.ms) - 450 - Date.now();
          await new Promise((resolve) => setTimeout(resolve, wait));
          return person;
        },
      });
      expect(await fixture.decide(slow, "read")).toMatchObject({
        grant_id: null,
        code: "sync.deadline",
      });
      expect(slow.counts()).toMatchObject({ late: 1, failed: 0 });
      expect((await audits("sync_caller")).rows).toEqual([
        expect.objectContaining({ decision: "deny", reason: "sync.deadline" }),
      ]);
      expect((await audits("sync_decision")).rows).toEqual([
        expect.objectContaining({
          principal_id: "sync_customers",
          decision: "deny",
        }),
      ]);
    });

    it("lets retention delete a caller only a week after it expires", async () => {
      const age = (id: string, interval: string) =>
        admin.query(
          "update sync_caller set created_at=created_at-$2::interval,expires_at=expires_at-$2::interval where job_request_id=$1",
          [id, interval],
        );
      const old = await caller(["ops_reader"], "run");
      const recent = await caller(["ops_reader"], "run");
      await age(old.queued, "7 days 21 minutes");
      await age(recent.queued, "6 days 23 hours");
      expect(
        (await jobs.query("select sync_caller_prune() as deleted")).rows,
      ).toEqual([{ deleted: 1 }]);
      expect(
        (
          await admin.query(
            "select job_request_id from sync_caller where job_request_id=any($1)",
            [[old.queued, recent.queued]],
          )
        ).rows,
      ).toEqual([{ job_request_id: recent.queued }]);
    });

    it("refuses an ops_reader's discard under ops discard and still grants their resume", async () => {
      const failed = await fixture.failedSync();
      const { session } = await caller(["ops_reader"], "discard", {
        failed_run_id: failed,
      });
      const service = fixture.service([entry()], { revalidate });
      expect(await fixture.decide(service, "discard")).toMatchObject({
        grant_id: null,
        code: "sync.unavailable",
      });
      expect((await audits("sync_caller")).rows).toEqual([
        expect.objectContaining({
          principal_id: session.user.id,
          decision: "deny",
        }),
      ]);
      await caller(["ops_reader"], "resume", { failed_run_id: failed });
      expect((await fixture.decide(service, "read")).code).toBeNull();
    });

    it("grants an admin's discard under ops discard and never lets it read or send", async () => {
      const failed = await fixture.failedSync();
      const { session } = await caller(["admin"], "discard", {
        failed_run_id: failed,
      });
      const service = fixture.service([entry()], { revalidate });
      const discard = await fixture.decide(service, "discard");
      expect(discard.code).toBeNull();
      if (!discard.grant_id) throw new Error("Expected a discard grant");
      expect((await audits("sync_caller")).rows).toEqual([
        expect.objectContaining({
          principal_id: session.user.id,
          decision: "allow",
        }),
      ]);
      // The discard caller authorizes no read, preview or send in its invocation.
      for (const operation of ["read", "preview", "send"] as const)
        expect(await fixture.decide(service, operation)).toMatchObject({
          grant_id: null,
          code: "sync.caller_unverified",
        });
      await admin.query(
        "update sync_authorization_request set completed_at=clock_timestamp() where completed_at is null",
      );
      const { request_id } = await database.request("read");
      await expect(
        decideSync(api, database.decision(request_id)),
      ).rejects.toMatchObject({ code: "sync.unavailable" });
      await consumeSync(database.consumer, discard.grant_id);
      await expect(
        database.consumer.query("select sync_release_read($1)", [
          discard.grant_id,
        ]),
      ).rejects.toMatchObject({ code: "P0002" });
      const result = {
        grant_id: discard.grant_id,
        outcome: "ok",
        attempted_bytes: 0,
        elapsed_ms: 1,
      } as const;
      await expect(
        writeSyncResult(database.writer, { ...result, acknowledged_rows: 1 }),
      ).rejects.toMatchObject({ code: "sync.invalid" });
      await writeSyncResult(database.writer, {
        ...result,
        acknowledged_rows: 0,
      });
    });

    it("refuses a scheduled discard and one from an agent or an admin service account", async () => {
      const failed = await fixture.failedSync();
      await fixture.reset("schedule");
      const service = fixture.service([entry()], { revalidate });
      expect(await fixture.decide(service, "discard")).toMatchObject({
        grant_id: null,
        code: "sync.caller_unverified",
      });
      await admin.query(
        "update sync_authorization_request set completed_at=clock_timestamp() where completed_at is null",
      );
      const { request_id } = await database.request("discard");
      await expect(
        decideSync(api, database.decision(request_id)),
      ).rejects.toMatchObject({ code: "sync.unavailable" });
      await caller(["agent_readonly"], "discard", { failed_run_id: failed });
      expect(await fixture.decide(service, "discard")).toMatchObject({
        grant_id: null,
        code: "sync.unavailable",
      });
      const { source_run_id } = await fixture.reset("manual");
      const account = (mode: SyncCallerMode) =>
        enqueueManualSync(api, {
          sync_name: "customers",
          definition_digest: binding.definition_digest,
          source_run_id,
          selection: "served",
          mode,
          failed_run_id: failed,
          principal: { kind: "service_account", id: "sync_admin", via: "api" },
          connection: { kind: "api_key", id: randomUUID() },
          address: null,
        });
      expect(await account("resume")).toEqual(expect.any(String));
      await expect(account("discard")).rejects.toMatchObject({
        code: "sync.unavailable",
      });
    });

    it("binds a retained preview to its failed run and still allows a fresh one", async () => {
      const failed = await fixture.failedSync();
      const bound = (grant: string | null) =>
        admin.query(
          "select queued.args->>'failed_run_id' as failed from sync_grant as granted inner join sync_authorization_request as pending on pending.id=granted.request_id inner join job_request as queued on queued.run_id=pending.invocation_run_id where granted.id=$1",
          [grant],
        );
      const service = fixture.service([entry()], { revalidate });
      for (const failed_run_id of [failed, undefined]) {
        await caller(["crm_viewer", "sync_previewer"], "preview", {
          failed_run_id,
        });
        const preview = await fixture.decide(service, "preview");
        expect(preview.code).toBeNull();
        expect((await bound(preview.grant_id)).rows).toEqual([
          { failed: failed_run_id ?? null },
        ]);
      }
      for (const [mode, failed_run_id] of [
        ["run", failed],
        ["resume", undefined],
        ["discard", undefined],
      ] as const)
        await expect(
          caller(["ops_reader"], mode, { failed_run_id }),
        ).rejects.toMatchObject({ code: "sync.unavailable" });
    });
  });
});
