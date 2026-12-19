import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, expect, it } from "vitest";
import { person, seedCatalog } from "../../test/catalog-fixture.js";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import { type Authorizer, createAuthorizer } from "../access/authorize.js";
import type { Principal } from "../access/principal.js";
import { createAuditLog } from "../audit/audit-log.js";
import { createCatalogService } from "./catalog.js";

const migrator = new pg.Pool({ connectionString: roleUrl("migrator") });
const writer = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const reader = new pg.Pool({ connectionString: roleUrl("api_rw") });
const audit = createAuditLog(writer, reader);
afterAll(() => Promise.all([migrator.end(), writer.end(), reader.end()]));

it("tells each caller alone whether they may start a run, and no one who started one", async () => {
  const fixture = await seedCatalog(migrator);
  const cerbos = createAuthorizer(cerbosUrl());
  const serviceWith = (authorizer: Authorizer) =>
    createCatalogService({
      commit: "0000000000000000000000000000000000000000",
      pool: fixture.pool,
      catalog: { ...fixture.datasetCatalog, rowRules: () => [] },
      authorizer,
      // An impersonated read is audited through its session, which is not under test.
      audit: {
        ...audit,
        record: (event) =>
          event.principal.impersonation
            ? Promise.resolve()
            : audit.record(event),
      },
      allowAnonymousModelPaths: true,
    });
  const service = serviceWith(cerbos);
  /** Reads every source and its history, and not people's access. */
  const withoutAccess = serviceWith({
    ...cerbos,
    authorize: (who, action, resources) =>
      action === "read_access"
        ? Promise.resolve(resources.map(() => false))
        : cerbos.authorize(who, action, resources),
  });
  const browser = (roles: string[]): Principal => ({
    ...person(roles),
    via: "browser",
    client_id: null,
  });
  const admin = browser(["admin"]);
  const opsReader = browser(["ops_reader", "viewer"]);
  const name = `Ada ${randomUUID()}`;
  await migrator.query(
    `insert into "user"(id,name,email,provider,email_verified_at_sign_in,updated_at) values($1,$2,$3,'dev',true,now())`,
    [admin.id, name, `${randomUUID()}@example.com`],
  );
  const source = (
    await fixture.db.query<{ name: string }>(
      "select name from catalog_node where id=$1",
      [fixture.id.source],
    )
  ).rows[0]?.name;
  /** A chain asked for by the admin, with or without the audit's decision. */
  const started = async (audited: boolean) => {
    const [run, request] = [randomUUID(), randomUUID()];
    await fixture.db.query(
      "insert into run(id,job,trigger,git_sha,status,finished_at) values($1,'chain','manual',$2,'passed',now())",
      [run, fixture.gitSha],
    );
    await fixture.db.query(
      "insert into run_step(run_id,kind,name,started_at,wall_ms,status) values($1,'dlt_pipeline',$2,now(),1,'passed')",
      [run, source],
    );
    await fixture.db.query(
      "insert into job_request(id,job,requested_by,trigger,run_id,taken_at,completed_at) values($1,'chain',$2,'manual',$3,now(),now())",
      [request, admin.id, run],
    );
    if (audited)
      await audit.record({
        principal: admin,
        requestId: randomUUID(),
        action: "request",
        resource: { kind: "ops", id: request },
        decision: "allow",
        status: "decided",
        reason: "chain",
      });
    return run;
  };
  try {
    const [audited, forged] = [await started(true), await started(false)];
    const names = async (principal: Principal, from = service) => {
      const { sources } = await from.catalogSources(principal, {});
      const runs = sources.flatMap(({ activity }) => activity?.runs ?? []);
      return [audited, forged].map((id) => {
        const run = runs.find(({ run_id }) => run_id === id);
        expect(run).toBeDefined();
        return JSON.stringify(run).includes(name);
      });
    };
    // Not even with read_access: the audit and a busy refusal name the person.
    expect(await names(admin)).toEqual([false, false]);
    expect(await names(admin, withoutAccess)).toEqual([false, false]);
    for (const other of [
      { ...admin, kind: "service_account" as const, via: "api" as const },
      { ...admin, via: "api" as const, client_id: "app:planner" },
    ])
      expect(await names(other)).toEqual([false, false]);

    const offered = async (principal: Principal) =>
      (await service.catalogSources(principal, {})).can_start_run;
    const callers: [Principal, boolean | undefined][] = [
      [admin, true],
      [opsReader, false],
      [browser(["viewer"]), false],
      [{ ...admin, kind: "service_account", id: "robot", via: "api" }, false],
      [{ ...admin, via: "api", client_id: "app:planner" }, false],
      [
        {
          ...admin,
          impersonation: {
            id: randomUUID(),
            actor_person_id: opsReader.id,
            actor_session_id: randomUUID(),
            expires_at: "2099-01-01T00:00:00Z",
          },
        },
        false,
      ],
      [
        {
          ...browser(["anonymous"]),
          kind: "anonymous",
          id: "anonymous",
        },
        undefined,
      ],
    ];
    // At once and in turn: no caller ever gets another's answer.
    expect(
      await Promise.all(callers.map(([principal]) => offered(principal))),
    ).toEqual(callers.map(([, expected]) => expected));
    expect(await offered(admin)).toBe(true);
    // A project that turned runs by hand off offers them to no one.
    const limit = (runs: number) =>
      fixture.db.query(
        `insert into chain_limit(manual_runs,setting) values($1,'manual_runs_per_day')
         on conflict (singleton) do update set manual_runs=excluded.manual_runs`,
        [runs],
      );
    await limit(0);
    expect(await offered(admin)).toBe(false);
    await limit(10);
    expect(await offered(admin)).toBe(true);
  } finally {
    await fixture.db.query("delete from chain_limit");
    await fixture.remove();
    await migrator.query('delete from "user" where id=$1', [admin.id]);
  }
});
