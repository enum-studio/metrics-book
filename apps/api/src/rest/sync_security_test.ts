import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { getRequestListener } from "@hono/node-server";
import { createAuthorizer } from "../access/authorize.js";
import { startCerbosPolicy } from "../../test/cerbos-policy.js";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import pg from "pg";
import { z } from "zod";
import { createApp } from "../app.js";
import { apiKeyRuntime } from "../auth/api-keys.js";
import { createAuditLog } from "../audit/audit-log.js";
import { createOpsJobs } from "../services/ops-jobs.js";
import { createOpsAction } from "../services/ops-action.js";
import { createRateLimiter } from "../services/rate-limit.js";
import { SYNC_CODES } from "../services/sync-codes.js";
import { createSyncRequests } from "../services/sync-requests.js";
import {
  build,
  signIn,
  pool,
  migrator,
  withApiKeys,
  BASE,
} from "../../test/service-account.js";
import { roleUrl } from "../../test/database.js";
import { deadlinedPool } from "../services/deadlined-pool.js";
import { entry, ACCESS, DATASETS } from "../../test/sync-service.js";
import { logger } from "../../test/log-sink.js";

const stringMatcher: unknown = expect.any(String);
const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const writePool = deadlinedPool(roleUrl("api_rw"));
const audit = createAuditLog(auditPool, pool);
const built = build([]);
let policy: ReturnType<typeof startCerbosPolicy>;
let app: ReturnType<typeof createApp>;
let syncs: ReturnType<typeof createSyncRequests>;
function configure() {
  const authorizer = createAuthorizer(policy.url);
  syncs = createSyncRequests({
    pool: writePool,
    authorizer,
    audit,
    access: ACCESS,
    datasets: DATASETS,
    catalog: {
      git_sha: "a".repeat(40),
      definition_digest: "b".repeat(64),
      syncs: new Map([["customers", entry()]]),
    },
    act: createOpsAction({
      authorizer,
      audit,
      limiter: createRateLimiter(pool),
    }),
  });
  app = createApp({
    pool,
    auth: built.auth,
    logger,
    gitSha: "a".repeat(40),
    apiKeys: apiKeyRuntime(pool),
    syncRequests: syncs,
    opsJobs: createOpsJobs({
      pool,
      authorizer,
      catalog: DATASETS,
      gitSha: "a".repeat(40),
      act: createOpsAction({
        authorizer,
        audit,
        limiter: createRateLimiter(pool),
      }),
    }),
  });
}
let admin: string;
let blind: string;
let viewer: string;
let operator: string;
beforeAll(async () => {
  policy = startCerbosPolicy({
    "sync.yaml": `
    - actions: [send]
      effect: EFFECT_ALLOW
      roles: [customers_exporter]
      condition:
        match:
          expr: P.attr.principal_kind == "service_account" && R.id == "customers"
    - actions: [preview]
      effect: EFFECT_ALLOW
      roles: [admin]
`,
    "dataset.yaml": `
    - actions: [query]
      effect: EFFECT_ALLOW
      roles: [crm_viewer]
`,
  });
  configure();
  admin = await signIn(built, ["admin"]);
  blind = await signIn(built, ["ops_reader"]);
  viewer = await signIn(built, ["viewer"]);
  operator = await signIn(built, ["ops_reader", "viewer"]);
});
// Each test gets its own admin and its own principal without sync access.
// Every request is charged to the per-principal query allowance (60 a
// minute), and one advice test per sync code makes the file outgrow a
// shared principal's.
beforeEach(async () => {
  admin = await signIn(built, ["admin"]);
  blind = await signIn(built, ["ops_reader"]);
});
afterAll(async () => {
  await writePool.end();
  await auditPool.end();
  policy.close();
});
const paths = [
  "/sync",
  "/sync/customers",
  "/sync/customers/run",
  "/sync/customers/discard",
];
const post = (path: string) =>
  path.endsWith("/run") || path.endsWith("/discard");
function request(path: string, cookie?: string, input: object = {}) {
  return app.request(`${BASE}/api/v1${path}`, {
    method: post(path) ? "POST" : "GET",
    headers: {
      ...(cookie ? { cookie } : {}),
      origin: BASE,
      "content-type": "application/json",
    },
    ...(post(path) ? { body: JSON.stringify(input) } : {}),
  });
}
async function audited(
  response: Response,
  action: string,
  resource: string,
  decision: "allow" | "deny",
  kind = "person",
) {
  const rows = await migrator.query<{ principal_id: string }>(
    "select principal_id from audit_event where request_id=$1 and action=$2 and resource_id=$3 and decision=$4 and principal_kind=$5 and status=$6",
    [
      response.headers.get("x-request-id"),
      action,
      resource,
      decision,
      kind,
      decision === "allow" ? "decided" : "forbidden",
    ],
  );
  expect(rows.rows).toHaveLength(1);
  if (kind === "service_account")
    expect(rows.rows[0]?.principal_id).toBe("sync_customers");
}
it.each(paths)("authenticates each mounted operation %s", async (path) => {
  expect((await request(path)).status).toBe(401);
});
it.each(["/sync/customers", "/sync/customers/run", "/sync/customers/discard"])(
  "hides unavailable syncs like missing ones on %s",
  async (path) => {
    const input = path.endsWith("discard") ? { expect: randomUUID() } : {};
    const hidden = await request(path, blind, input);
    const missing = await request(
      path.replace("customers", "missing"),
      blind,
      input,
    );
    expect(hidden.status).toBe(404);
    expect(missing.status).toBe(hidden.status);
    expect(await missing.json()).toEqual(await hidden.json());
    await audited(hidden, "query", "crm", "deny");
  },
);
it("refuses a forged caller and remote local row claims before queue insertion", async () => {
  for (const input of [
    { requested_by: "admin" },
    { local: true },
    { preview_rows: 1, dry_run: true },
  ]) {
    const response = await request("/sync/customers/run", admin, input);
    expect(response.status).toBe(400);
    const body: unknown = await response.json();
    expect(body).toMatchObject({
      field: stringMatcher,
      rule: stringMatcher,
      suggestion: stringMatcher,
    });
  }
});
it("production agents cannot queue either delivery or previews", async () => {
  const identity = await withApiKeys({ roles: ["agent_readonly"] });
  const { key } = await identity.make();
  const selected = createApp({
    pool,
    auth: identity.built.auth,
    logger,
    gitSha: "a".repeat(40),
    apiKeys: apiKeyRuntime(pool),
    syncRequests: syncs,
  });
  for (const dry_run of [false, true]) {
    const response = await selected.request(
      `${BASE}/api/v1/sync/customers/run`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${key}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ dry_run }),
      },
    );
    expect(response.status).toBe(403);
  }
});

it("lists visible definitions and keeps unmeasured counts null", async () => {
  const listed = await request("/sync", admin);
  expect(listed.status).toBe(200);
  expect(await listed.json()).toEqual({ syncs: ["customers"] });
  await audited(listed, "read", "sync_list", "allow");
  await audited(listed, "query", "crm", "allow");
  const hidden = await request("/sync", blind);
  expect(await hidden.json()).toEqual({ syncs: [] });
  await audited(hidden, "query", "crm", "deny");
  const status = await request("/sync/customers", admin);
  expect(status.status).toBe(200);
  await audited(status, "read", "sync_status", "allow");
  await audited(status, "query", "crm", "allow");
  expect(await status.json()).toMatchObject({
    rows: null,
    bytes: null,
    requests: null,
    pending: null,
    possible_ambiguity: null,
    ambiguous: null,
    observed: false,
    reason:
      "dlt state is private to the jobs host; run mb sync status on that host to observe it",
  });
});
it.each([
  ...SYNC_CODES.map((code) => [code, false] as const),
  ["sync.secret_payload", false],
  ["sync.limit_exceeded_extra", false],
  ["unavailable", false],
  ["sync.definition_changed", true],
] as const)("returns advice for %s (%s)", async (code, digest) => {
  const requestId = randomUUID();
  const invocation = randomUUID();
  const source = randomUUID();
  const failedRun = randomUUID();
  await migrator.query(
    "insert into run(id,job,trigger,git_sha,status) values($1,'chain','manual',$3,'passed'),($2,'sync','manual',$3,'failed'),($4,'sync','manual',$3,'failed')",
    [source, invocation, "a".repeat(40), failedRun],
  );
  await migrator.query(
    "insert into job_request(id,job,args,trigger,requested_by,run_id) values($1,'sync',$2,'manual','synthetic',$3)",
    [
      requestId,
      {
        sync_name: "customers",
        source_run_id: source,
        definition_digest: "b".repeat(64),
        mode: "discard",
        failed_run_id: failedRun,
      },
      invocation,
    ],
  );
  await migrator.query(
    "insert into run_step(run_id,name,kind,started_at,wall_ms,status,detail) values($1,'discard','sync_send',now(),1,'failed',$2)",
    [
      invocation,
      {
        code,
        rows: 2,
        bytes: 20,
        requests: 1,
        attempted_requests: 3,
        attempted_bytes: 60,
        acknowledged_rows: 2,
        suggestion: "project value",
        refusal_reason: "project value",
        ...(code === "sync_warehouse_unsupported"
          ? {
              attempted_requests: null,
              attempted_bytes: null,
              acknowledged_rows: null,
            }
          : {}),
      },
    ],
  );
  if (digest) {
    const root = fileURLToPath(new URL("../../../../", import.meta.url));
    await promisify(execFile)(
      join(root, ".venv/bin/python"),
      [
        "-c",
        `
import os, sys, psycopg
from dataclasses import replace
from pathlib import Path
from metrics_book.project import load_project
from metrics_book.project.syncs import SyncDefinition, SyncDestination, SyncLimits
from metrics_book_runner.records import Request
from metrics_book_runner.sync_worker import run_request
definition = SyncDefinition('customers','@owner','sync_customers','model.project.orders',{'id':'id'},('id',),SyncDestination('crm_contacts','https://crm.example.com',('DESTINATION__TOKEN',)),'manual',SyncLimits())
project = replace(load_project(Path('examples/ecommerce')), syncs=(definition,))
with psycopg.connect(os.environ['DATABASE_URL'], autocommit=True) as connection:
    args = connection.execute('select args from job_request where id=%s', (sys.argv[1],)).fetchone()[0]
    run_request(connection, project, Request(sys.argv[1],'sync',args,'manual',sys.argv[2],0), 'a'*40, 'file:///unused')
`,
        requestId,
        invocation,
      ],
      { cwd: root, env: { ...process.env, DATABASE_URL: roleUrl("jobs_rw") } },
    );
  }
  try {
    const status = await request("/sync/customers", admin);
    expect(status.status).toBe(200);
    const body: unknown = await status.json();
    expect(body).toMatchObject({
      status: "failed",
      code: SYNC_CODES.some((registered) => registered === code) ? code : null,
    });
    if (!digest)
      expect(body).toMatchObject({
        rows: 2,
        bytes: 20,
        requests: 1,
        attempted_requests: code === "sync_warehouse_unsupported" ? null : 3,
        attempted_bytes: code === "sync_warehouse_unsupported" ? null : 60,
        acknowledged_rows: code === "sync_warehouse_unsupported" ? null : 2,
      });
    if (code === "sync.definition_changed")
      expect(body).toMatchObject({
        suggestion: digest
          ? "Wait for a publish from the deployed commit, then rerun."
          : "Resolve the retained delivery before changing its binding.",
      });
    expect(JSON.stringify(body)).not.toContain("project value");
    const hidden = await request("/sync/customers", blind);
    const missing = await request("/sync/missing", blind);
    expect(hidden.status).toBe(404);
    expect(missing.status).toBe(hidden.status);
    expect(await hidden.json()).toEqual(await missing.json());
    await audited(status, "read", "sync_status", "allow");
  } finally {
    await migrator.query("delete from job_request where id=$1", [requestId]);
    await migrator.query("delete from run where id=any($1::uuid[])", [
      [source, invocation, failedRun],
    ]);
  }
});
it("pins manual callers and exact-source recovery in the constrained queue", async () => {
  const source = randomUUID(),
    failed = randomUUID();
  const ids: string[] = [];
  const observedRuns: string[] = [];
  await migrator.query(
    "insert into run(id,job,trigger,git_sha,status) values($1,'chain','manual',$3,'passed'),($2,'sync','manual',$3,'failed')",
    [source, failed, "a".repeat(40)],
  );
  await migrator.query(
    "insert into run_step(run_id,name,kind,started_at,wall_ms,status) values($1,'publish','publish',now(),1,'passed')",
    [source],
  );
  const old = randomUUID();
  ids.push(old);
  await migrator.query(
    "insert into job_request(id,job,args,trigger,requested_by,run_id) values($1,'sync',$2,'manual','forged', $3)",
    [
      old,
      {
        sync_name: "customers",
        source_run_id: source,
        definition_digest: "b".repeat(64),
      },
      failed,
    ],
  );
  try {
    for (const [path, input, mode] of [
      ["/sync/customers/run", {}, "run"],
      ["/sync/customers/run", { dry_run: true }, "preview"],
      ["/sync/customers/run", { resume: failed }, "resume"],
      ["/sync/customers/discard", { expect: failed }, "discard"],
      ["/sync/customers/discard", { expect: failed, dry_run: true }, "discard"],
    ] as const) {
      const response = await request(path, admin, input);
      expect(response.status, await response.clone().text()).toBe(202);
      const body = await response.json();
      const parsed = z
        .object({ request_id: z.uuid(), source_run_id: z.uuid() })
        .parse(body);
      ids.push(parsed.request_id);
      await audited(response, "queue", "sync_request", "allow");
      await audited(
        response,
        mode === "preview" ? "preview" : "query",
        "crm",
        "allow",
      );
      if (mode === "preview")
        await audited(response, "preview", "customers", "allow");
      await audited(response, "query", "crm", "allow", "service_account");
      await audited(response, "send", "customers", "allow", "service_account");
      if (mode === "discard")
        await audited(response, "discard", "sync_discard", "allow");
      expect(parsed.source_run_id).toBe(source);
      const stored = await migrator.query(
        "select principal_kind,principal_id,mode,source_run_id::text from sync_caller where job_request_id=$1",
        [parsed.request_id],
      );
      const session = await built.auth.api.getSession({
        headers: new Headers({ cookie: admin }),
      });
      expect(stored.rows).toEqual([
        {
          principal_kind: "person",
          principal_id: session?.user.id,
          mode,
          source_run_id: source,
        },
      ]);
      if (mode === "discard" && "dry_run" in input) {
        const invocation = randomUUID();
        observedRuns.push(invocation);
        await migrator.query(
          "insert into run(id,job,trigger,git_sha,status) values($1,'sync','manual',$2,'passed')",
          [invocation, "a".repeat(40)],
        );
        await migrator.query("update job_request set run_id=$2 where id=$1", [
          parsed.request_id,
          invocation,
        ]);
        const counts = {
          failed_run_id: failed,
          packages: 1,
          files: 2,
          bytes: 20,
        };
        await migrator.query(
          "insert into run_step(run_id,name,kind,started_at,wall_ms,status,detail) values($1,'discard','sync_send',now(),1,'passed',$2)",
          [
            invocation,
            {
              discard_preview: {
                ...counts,
                path: "/private/state",
                rows: ["private-row"],
              },
            },
          ],
        );
        const status = await request("/sync/customers", admin);
        const text = await status.text();
        const document = z
          .object({ discard_preview: z.unknown() })
          .parse(JSON.parse(text));
        expect(document.discard_preview).toEqual(counts);
        expect(text).not.toContain("private-row");
      }
      if (mode === "preview") {
        const invocation = randomUUID();
        observedRuns.push(invocation);
        await migrator.query(
          "insert into run(id,job,trigger,git_sha,status) values($1,'sync','manual',$2,'passed')",
          [invocation, "a".repeat(40)],
        );
        await migrator.query(
          "update job_request set run_id=$2,taken_at=now() where id=$1",
          [parsed.request_id, invocation],
        );
        await migrator.query(
          "insert into run_step(run_id,name,kind,started_at,wall_ms,status,detail) values($1,'preview','sync_extract',now(),1,'passed',$2)",
          [
            invocation,
            {
              rows: 1,
              bytes: 10,
              requests: 1,
              callback_requests: 1,
              reserve: 4,
              fields: [["customer_id", "external_id"]],
              types: [["customer_id", "integer"]],
              callback_sizes: [1],
              omitted_rows: 1,
              truncated: false,
              local_rows: ["private-row-value"],
              payload: "private-row-value",
            },
          ],
        );
        const preview = await request("/sync/customers", admin);
        const text = await preview.text();
        expect(preview.status).toBe(200);
        expect(text).not.toContain("private-row-value");
        expect(JSON.parse(text)).toMatchObject({
          preview: {
            rows: 1,
            fields: [["customer_id", "external_id"]],
            types: [["customer_id", "integer"]],
            callback_sizes: [1],
          },
        });
      }
    }
    expect(
      (await migrator.query("select invocation_run_id from sync_quota")).rows,
    ).toEqual([]);
    const changed = await request("/sync/customers/run", admin, {
      resume: failed,
      source_run_id: randomUUID(),
    });
    expect(changed.status).toBe(404);
    const lost = await request("/sync/customers/run", admin, {
      resume: randomUUID(),
    });
    expect(await lost.json()).toEqual(await changed.json());
  } finally {
    await migrator.query(
      "delete from sync_caller where job_request_id=any($1)",
      [ids],
    );
    await migrator.query("delete from job_request where id=any($1)", [ids]);
    await migrator.query("delete from run_step where run_id=any($1)", [
      [source, ...observedRuns],
    ]);
    await migrator.query("delete from run where id=any($1)", [
      [source, failed],
    ]);
  }
});

it("runs the shipped CLI against a listening authenticated API in an external HOME", async () => {
  const identity = await withApiKeys({ roles: ["ops_reader", "viewer"] });
  const { key } = await identity.make();
  const selected = createApp({
    pool,
    auth: identity.built.auth,
    logger,
    gitSha: "a".repeat(40),
    apiKeys: apiKeyRuntime(pool),
    syncRequests: syncs,
  });
  const listener = getRequestListener(selected.fetch);
  const server = createServer((request, response) => {
    void listener(request, response).catch(() => {
      response.destroy();
    });
  });
  const home = await mkdtemp(join(tmpdir(), "mb-sync-cli-"));
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("No listener");
  try {
    const root = fileURLToPath(new URL("../../../../", import.meta.url));
    const result = await promisify(execFile)(
      join(root, ".venv/bin/mb"),
      ["sync", "list", "--json"],
      {
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          HOME: home,
          XDG_CONFIG_HOME: join(home, ".config"),
          MB_URL: `http://127.0.0.1:${String(address.port)}`,
          MB_API_KEY: key,
        },
      },
    );
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: true,
      command: "sync list",
      data: { syncs: ["customers"] },
    });
    expect(result.stdout).not.toContain(key);
    const status = await promisify(execFile)(
      join(root, ".venv/bin/mb"),
      ["sync", "status", "customers", "--json"],
      {
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          HOME: home,
          XDG_CONFIG_HOME: join(home, ".config"),
          MB_URL: `http://127.0.0.1:${String(address.port)}`,
          MB_API_KEY: key,
        },
      },
    );
    expect(JSON.parse(status.stdout)).toMatchObject({
      ok: true,
      data: {
        pending: null,
        ambiguous: null,
        observed: false,
        reason:
          "dlt state is private to the jobs host; run mb sync status on that host to observe it",
      },
    });
    expect(status.stdout).not.toContain(key);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      }),
    );
    await rm(home, { recursive: true, force: true });
  }
});

it.each(paths)("refuses a role without ops permission at %s", async (path) => {
  const response = await request(
    path,
    viewer,
    path.endsWith("discard") ? { expect: randomUUID() } : {},
  );
  expect(response.status).toBe(403);
  await audited(
    response,
    post(path) ? "queue" : "read",
    post(path)
      ? "sync_request"
      : path === "/sync"
        ? "sync_list"
        : "sync_status",
    "deny",
  );
});
it("audits a refused preview before queue insertion", async () => {
  const response = await request("/sync/customers/run", blind, {
    dry_run: true,
  });
  expect(response.status).toBe(404);
  await audited(response, "preview", "crm", "deny");
  await audited(response, "preview", "customers", "deny");
});
it("requires ops discard and closes the generic job insertion path", async () => {
  for (const dry_run of [false, true]) {
    const discard = await request("/sync/customers/discard", operator, {
      expect: randomUUID(),
      dry_run,
    });
    expect(discard.status).toBe(403);
    await audited(discard, "discard", "sync_discard", "deny");
  }
  const before = (
    await migrator.query("select id from job_request where job='sync'")
  ).rows;
  const generic = await app.request(`${BASE}/api/v1/ops/jobs/sync`, {
    method: "POST",
    headers: {
      cookie: admin,
      origin: BASE,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      mode: "run",
      sync_name: "customers",
      requested_by: "admin",
    }),
  });
  expect(generic.status).toBe(400);
  expect(
    (await migrator.query("select id from job_request where job='sync'")).rows,
  ).toEqual(before);
});

it("cannot request trusted host observation over REST", async () => {
  const response = await app.request(
    `${BASE}/api/v1/sync/customers?local=true`,
    { headers: { cookie: admin } },
  );
  expect(response.status).toBe(400);
});

it.each(["deny", "origin"])(
  "never execs the jobs observer after %s refusal",
  async (reason) => {
    const identity = await withApiKeys({
      roles: reason === "deny" ? ["viewer"] : ["ops_reader", "viewer"],
    });
    const { key } = await identity.make();
    const selected = createApp({
      pool,
      auth: identity.built.auth,
      logger,
      gitSha: "a".repeat(40),
      apiKeys: apiKeyRuntime(pool),
      syncRequests: syncs,
    });
    const listener = getRequestListener(selected.fetch);
    const server = createServer((request, response) => {
      void listener(request, response).catch(() => response.destroy());
    });
    const home = await mkdtemp(join(tmpdir(), "mb-sync-cli-refusal-"));
    const audit = join(home, "process-started");
    const script = join(home, "observe-cli.py");
    // The interpreter audit hook observes real process creation; it replaces no
    // CLI, HTTP or Docker operation and records no argv or environment values.
    await writeFile(
      script,
      `import sys
from pathlib import Path
def audit(event, arguments):
    if event == 'subprocess.Popen':
        Path(${JSON.stringify(audit)}).write_text('spawned')
sys.addaudithook(audit)
from metrics_book.cli import app
app()
`,
    );
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const address = server.address();
    if (!address || typeof address === "string") throw Error("No listener");
    const origin = `http://127.0.0.1:${String(address.port)}`;
    try {
      const root = fileURLToPath(new URL("../../../../", import.meta.url));
      try {
        await promisify(execFile)(
          join(root, ".venv/bin/python"),
          [script, "sync", "status", "customers", "--json"],
          {
            env: {
              PATH: process.env.PATH ?? "/usr/bin:/bin",
              HOME: home,
              XDG_CONFIG_HOME: join(home, ".config"),
              MB_URL: origin,
              MB_API_KEY: key,
              MB_SYNC_API_ORIGIN:
                reason === "origin" ? "https://api.example.com" : origin,
              MB_SYNC_JOBS_CONTAINER: "mb_sync_refused_observer",
            },
          },
        );
        throw Error("Expected CLI refusal");
      } catch (error) {
        const failure = z
          .object({ code: z.literal(1), stdout: z.string() })
          .parse(error);
        expect(JSON.parse(failure.stdout)).toMatchObject({
          ok: false,
          refusals: [
            {
              code: reason === "deny" ? "remote.forbidden" : "sync.unavailable",
            },
          ],
        });
      }
      expect(existsSync(audit)).toBe(false);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        }),
      );
      await rm(home, { recursive: true, force: true });
    }
  },
);
