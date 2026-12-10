import { randomUUID } from "node:crypto";
import pg from "pg";
import { createAuthorizer, type Authorizer } from "../src/access/authorize.js";
import type {
  ProjectAccess,
  ServiceAccountDeclaration,
} from "../src/access/project-access.js";
import { pendingSync, type SyncAdmission } from "../src/db/sync-grants.js";
import { deadlinedPool } from "../src/services/deadlined-pool.js";
import type { DatasetCatalog } from "../src/services/query.js";
import type { SyncEntry } from "../src/services/sync-project.js";
import {
  createSyncService,
  type SyncServiceDeps,
} from "../src/services/sync.js";
import { startCerbosPolicy } from "./cerbos-policy.js";
import { roleUrl } from "./database.js";
import { binding, syncDatabase } from "./sync-database.js";

export const MANIFEST = "e".repeat(64);
/** A project's reviewed allows: send only unrestricted fields, or any for the restricted role. */
const RULES = `
    - actions: [send]
      effect: EFFECT_ALLOW
      roles: [customers_exporter]
      condition:
        match:
          expr: P.attr.principal_kind == "service_account" && R.id == "customers" && R.attr.restricted == false
    - actions: [send]
      effect: EFFECT_ALLOW
      roles: [restricted_exporter]
      condition:
        match:
          expr: P.attr.principal_kind == "service_account" && R.id == "customers"
    - actions: [preview]
      effect: EFFECT_ALLOW
      roles: [sync_previewer]
      condition:
        match:
          expr: P.attr.principal_kind == "person" && R.id == "customers"
`;

export function account(
  name: string,
  roles: string[],
): ServiceAccountDeclaration {
  return {
    name,
    owner: "data@example.com",
    roles,
    attributes: {},
    credential_kinds: [],
    max_key_age_days: 90,
  };
}
export const ACCESS: ProjectAccess = {
  assignments: [],
  apps: new Map(),
  serviceAccounts: new Map(
    [
      account("sync_customers", ["customers_exporter", "crm_viewer"]),
      account("sync_admin", ["admin", "customers_exporter"]),
      account("sync_restricted", ["restricted_exporter", "crm_viewer"]),
      account("sync_blind", ["customers_exporter"]),
      // The shipped policy_tag policy lets <tag>_reader unmask that tag.
      account("sync_unmasker", [
        "customers_exporter",
        "crm_viewer",
        "pii_reader",
      ]),
    ].map((each) => [each.name, each]),
  ),
};
/** Each dataset's declared domain and whether it is restricted, as mb build bakes them. */
const DOMAINS: Record<string, [domain: string, restricted: boolean]> = {
  crm: ["crm", false],
  crm_restricted: ["crm_private", true],
};
export const DATASETS: DatasetCatalog = {
  names: () => Object.keys(DOMAINS),
  attributes: (dataset) => {
    const found = Object.hasOwn(DOMAINS, dataset) ? DOMAINS[dataset] : null;
    return Promise.resolve(
      found
        ? {
            tags: [`domain:${found[0]}`],
            template: null,
            domain: found[0],
            restricted: found[1],
            declared: true,
          }
        : null,
    );
  },
};

export function entry(overrides: Partial<SyncEntry> = {}): SyncEntry {
  return {
    name: "customers",
    principal: "sync_customers",
    model: "model.shop.dim_customers",
    trigger: "after_publish",
    origin: "https://recipient.example.com",
    columns: ["customer_id", "email"],
    primary_key: ["customer_id"],
    fields: ["customer_id", "email"].map((column) => ({
      dataset: "crm",
      column,
      field: `customers.${column}`,
      restricted: false,
      policy_tags: [],
      unfit: [],
    })),
    unmask: [],
    policy_tags: {},
    lease_seconds: 90,
    limits: {
      max_rows: 1000,
      max_bytes: 262144,
      max_requests: 16,
      max_attempts_24h: 24,
      min_interval_seconds: 3600,
      max_bytes_24h: 16777216,
      timeout_seconds: 300,
    },
    ...overrides,
  };
}

/** Real Postgres roles, a real Cerbos with the project rules and the service's own api_rw connection. */
export function syncServiceFixture() {
  const database = syncDatabase();
  const pool = deadlinedPool(roleUrl("api_rw"));
  pool.options.max = 1;
  let policy: { url: URL; close(): void } | undefined;
  let authorizer: Authorizer | undefined;
  const services: { stop(): Promise<void> }[] = [];
  const runs: string[] = [];
  return {
    database,
    pool,
    async start() {
      await database.start();
      policy = startCerbosPolicy({ "sync.yaml": RULES });
      authorizer = createAuthorizer(policy.url);
    },
    async stop() {
      try {
        await Promise.all(services.splice(0).map((each) => each.stop()));
        await pool.end();
        // Callers and their requests reference the runs the database fixture removes.
        await database.admin.query("delete from sync_caller");
        await database.admin.query("delete from job_request where job='sync'");
        await database.admin.query(
          "truncate sync_verification, sync_authorization_request, sync_grant, sync_quota cascade",
        );
        await database.admin.query(
          "delete from run_step where run_id=any($1)",
          [runs],
        );
        await database.admin.query("delete from run where id=any($1)", [runs]);
      } finally {
        policy?.close();
        await database.stop();
      }
    },
    /** An extra run this fixture removes at stop. */
    async run(job: string, trigger: string, status: string) {
      const id = randomUUID();
      runs.push(id);
      await database.jobs.query(
        "insert into run(id,job,trigger,git_sha,status) values($1,$2,$3,$4,$5)",
        [id, job, trigger, binding.git_sha, status],
      );
      return id;
    },
    /** A failed sync run and the job request it took, which records its sync. */
    async failedSync(sync_name = "customers") {
      const id = await this.run("sync", "manual", "failed");
      // Deliberately incomplete historical evidence needs the fixture owner.
      await database.admin.query(
        "insert into job_request(job,args,trigger,requested_by,taken_at,run_id) values('sync',$1,'manual','caller',now(),$2)",
        [
          {
            sync_name,
            definition_digest: binding.definition_digest,
            source_run_id: randomUUID(),
          },
          id,
        ],
      );
      return id;
    },
    /** A fresh source and invocation with the build's recorded bundle digest. */
    async reset(trigger: "manual" | "schedule" = "schedule") {
      // A previous test's dispatcher must not decide this test's requests.
      await Promise.all(services.splice(0).map((each) => each.stop()));
      await database.reset();
      await database.verify();
      const { source_run_id, invocation_run_id } = await database.request();
      await database.admin.query(
        "update sync_authorization_request set completed_at=clock_timestamp()",
      );
      await database.jobs.query(
        "insert into run_step(run_id,name,kind,started_at,wall_ms,status,detail) values($1,'dbt build','dbt_build',now()-interval '1 minute',1,'passed',$2)",
        [source_run_id, { artifact_sha256: MANIFEST }],
      );
      await database.jobs.query("update run set trigger=$2 where id=$1", [
        invocation_run_id,
        trigger,
      ]);
      return { source_run_id, invocation_run_id };
    },
    service(syncs = [entry()], deps: Partial<SyncServiceDeps> = {}) {
      if (!authorizer) throw new Error("Start the fixture first");
      const service = createSyncService({
        pool,
        listener: () => new pg.Client({ connectionString: roleUrl("api_rw") }),
        authorizer,
        access: ACCESS,
        datasets: DATASETS,
        catalog: {
          git_sha: binding.git_sha,
          definition_digest: binding.definition_digest,
          syncs: new Map(syncs.map((each) => [each.name, each])),
        },
        deployment: binding,
        revalidate: () => Promise.resolve(null),
        ...deps,
      });
      services.push(service);
      return service;
    },
    /** Admit one request and decide it directly, as one dispatcher pass would. */
    async decide(
      service: ReturnType<typeof createSyncService>,
      operation: SyncAdmission["operation"] = "read",
      definition = binding.definition_digest,
    ) {
      // A refusal the database would not record expires after two seconds; skip that wait.
      await database.admin.query(
        "update sync_authorization_request set completed_at=clock_timestamp() where completed_at is null",
      );
      await database.request(operation, definition);
      const pending = await pendingSync(database.api);
      if (!pending) throw new Error("Expected an admitted request");
      return service.decide(pending);
    },
  };
}
