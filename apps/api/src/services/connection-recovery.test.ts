import { BoundedPool } from "./bounded-pool.js";
import { rotationCases } from "../../test/test-rotation.js";
import { createAuthorizer } from "../access/authorize.js";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import pg from "pg";
import { z } from "zod";
import { BOTTLE_ROLES } from "@metrics-book/charts";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  testLabelArguments,
  warmAnfraFixture,
  type AnfraFixture,
} from "../../test/anfra-fixture.js";
import { brandJson, PNG, SVG } from "../../test/brand.js";
import { logger } from "../../test/log-sink.js";
import { declaredDatasets, modelDomains } from "../../test/project-catalog.js";
import { createApp } from "../app.js";
import { createAuditLog } from "../audit/audit-log.js";
import { createAuth } from "../auth/auth.js";
import { migrateDatabase } from "../db/migrate.js";
import {
  cerbosContainerId,
  cerbosUrl,
  ownServerName,
  postgresContainerId,
  removeDatabase,
  roleUrl,
  startDatabase,
  superuserUrl,
  useOwnServer,
} from "../../test/database.js";

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
// The faults restart and pause this file's own Postgres and Cerbos, named with
// its worker, so every other file keeps the shared stack.
const SERVER = ownServerName("recovery");
const STATE = join(ROOT, `.metrics_book/state/connection-recovery-${SERVER}`);
const PROJECT = join(STATE, "project");
const NAME = `mb-${basename(ROOT)}-connection-${SERVER}`;
// The api container reaches Postgres, Cerbos and anfra by name on a network of
// this file's own. A port published on 127.0.0.1 is not reachable through
// host-gateway on a Linux engine, and a name survives a container restart.
const NETWORK = NAME;
let network = false;
let joinedAnfra: string | undefined;
const DATASET = `recovery_${randomUUID().replaceAll("-", "")}`;
const CATALOG_DATASETS = [
  { name: DATASET, tags: ["domain:sales"], template: "ecommerce@1" },
];
const NODE = `dataset:${DATASET}`;
const FIXTURE_SHA = createHash("sha1").update(DATASET).digest("hex");
const APPLICATION = `recovery:${randomUUID()}`;
const SECRET = "the-oauth-tests-keep-one-secret-so-their-jwks-key-decrypts";
const run = promisify(execFile);
const docker = async (...args: string[]) =>
  (await run("docker", args, { maxBuffer: 4 * 1024 * 1024 })).stdout.trim();
const measurements: Record<string, unknown>[] = [];
let origin: string;
let anfra: Promise<AnfraFixture> | undefined;
let api: string | undefined;
let sessionCookie: string;
let personEmail: string;

async function signIn() {
  const pool = new pg.Pool({ connectionString: roleUrl("api_rw") });
  const audit = new pg.Pool({ connectionString: roleUrl("audit_writer") });
  const email = `${randomUUID()}@recovery.example.com`;
  try {
    await database((client) =>
      client.query(
        `insert into access_assignment
      (email,provider,roles,created_by,state,expires_at)
      values($1,'dev',array['viewer'],$2,'pending',now()+interval '1 day')`,
        [email, APPLICATION],
      ),
    );
    const auth = createAuth({
      authorizer: createAuthorizer(cerbosUrl()),
      pool,
      deadlinePool: pool,
      rateLimitPool: pool,
      baseUrl: new URL("http://localhost:3000"),
      secret: SECRET,
      devSignIn: true,
      trustedProxies: [],
      logger,
      access: {
        assignments: [{ email, roles: ["viewer"] }],
        serviceAccounts: new Map(),
        apps: new Map(),
      },
      providers: {},
      audit: createAuditLog(audit, pool),
    });
    const signedIn = await createApp({
      pool,
      auth,
      logger,
      gitSha: FIXTURE_SHA,
    }).request("http://localhost:3000/api/auth/dev/sign-in", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email }),
    });
    expect(signedIn.status).toBe(200);
    const cookie = signedIn.headers
      .getSetCookie()
      .map((value) => value.split(";")[0])
      .join("; ");
    return { email, cookie };
  } finally {
    // The restart targets the container API, not idle host fixture connections.
    await Promise.all([pool.end(), audit.end()]);
  }
}

async function database<T>(
  work: (client: pg.Client) => Promise<T>,
): Promise<T> {
  const client = new pg.Client({
    connectionString: superuserUrl(),
    connectionTimeoutMillis: 30_000,
  });
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

function containerUrl(
  value: string,
  alias: string,
  port: number,
  application = false,
): string {
  const url = new URL(value);
  url.hostname = alias;
  url.port = String(port);
  if (application) url.searchParams.set("application_name", APPLICATION);
  return url.href;
}

async function assertPoolDeadlines() {
  if (api === undefined) throw new Error("Recovery api is absent");
  const snapshots = z
    .array(
      z.object({
        connect: z.number(),
        statement: z.number(),
        query: z.number(),
        server_statement: z.string().optional(),
      }),
    )
    .parse(
      JSON.parse(await docker("exec", api, "cat", "/tmp/recovery-pools.json")),
    );
  // Fifteen pools: the tag catalog listener's own (#419) has the main
  // pool's two-second deadlines, so two pools have them. The work apps report
  // has a pool of its own (#1219), with the usual five-second deadlines.
  expect(snapshots).toHaveLength(15);
  expect(snapshots.filter((pool) => pool.connect === 2000)).toHaveLength(14);
  expect(snapshots.filter((pool) => pool.connect === 6000)).toHaveLength(1);
  expect(
    snapshots.filter((pool) => pool.statement === 2000 && pool.query === 2100),
  ).toHaveLength(2);
  expect(
    snapshots.filter(
      (pool) => pool.statement === 30000 && pool.query === 40000,
    ),
  ).toHaveLength(1);
  expect(
    snapshots.filter((pool) => pool.statement === 5000 && pool.query === 6000),
  ).toHaveLength(12);
  const connected = snapshots.filter(
    (pool) => pool.server_statement !== undefined,
  );
  expect(connected.length).toBeGreaterThanOrEqual(4);
  for (const pool of connected)
    expect(pool.server_statement).toBe(`${String(pool.statement / 1000)}s`);
}

beforeAll(async () => {
  // Fault injection must never target an externally supplied server.
  if (process.env.DATABASE_URL || process.env.CERBOS_URL)
    throw new Error("Recovery tests require this worktree's own containers");
  // The image check and anfra start while the database starts. The faults
  // never touch anfra, so the api reads the worker's warm one.
  anfra = warmAnfraFixture();
  const preparing = run(
    "uv",
    [
      "run",
      "--frozen",
      "python",
      "-m",
      "metrics_book.checks.test_images",
      "api",
    ],
    { cwd: ROOT, maxBuffer: 16 * 1024 * 1024 },
  );
  // Awaited together, so a failed database start leaves no rejection unhandled.
  const [person, prepared, served] = await Promise.all([
    (async () => {
      useOwnServer("recovery");
      startDatabase();
      await migrateDatabase(roleUrl("migrator"));
      return signIn();
    })(),
    preparing,
    anfra,
  ]);
  sessionCookie = person.cookie;
  personEmail = person.email;
  await mkdir(join(PROJECT, "access"), { recursive: true });
  await mkdir(join(PROJECT, "catalog"), { recursive: true });
  await mkdir(join(PROJECT, "brand"), { recursive: true });
  await rm(join(PROJECT, "access/assignments.yml"), { force: true });
  const files: Record<string, string | Buffer> = {
    "stack.yml": await readFile(join(ROOT, "examples/ecommerce/stack.yml")),
    // Observe the real pools in the running API without exposing connection strings.
    "observe-pools.mjs": `import { createRequire } from "node:module";
import { writeFileSync } from "node:fs";
const require = createRequire("/app/apps/api/package.json");
const pg = require("pg");
const OriginalPool = pg.Pool;
const snapshots = [];
pg.Pool = class extends OriginalPool {
  constructor(config) {
    super(config);
    const snapshot = { connect: this.options.connectionTimeoutMillis, statement: this.options.statement_timeout, query: this.options.query_timeout };
    snapshots.push(snapshot);
    // Written on every pool, not only on a connection, so a pool made after
    // the last connection opened is still counted.
    writeFileSync("/tmp/recovery-pools.json", JSON.stringify(snapshots));
    this.on("connect", (client) => {
      client.query("show statement_timeout", (error, result) => {
        if (error) {
          console.error("Could not observe pool statement timeout", { code: error.code });
          return;
        }
        snapshot.server_statement = result.rows[0].statement_timeout;
        writeFileSync("/tmp/recovery-pools.json", JSON.stringify(snapshots));
      });
    });
  }
};`,
    "access/service_accounts.yml": "[]",
    "access/anonymous.yml": "version: 1\nroles: [viewer]\n",
    "catalog/datasets.json": JSON.stringify({
      datasets: declaredDatasets(CATALOG_DATASETS),
    }),
    "catalog/model_domains.json": modelDomains(CATALOG_DATASETS),
    "catalog/reports.json": JSON.stringify({ reports: [] }),
    "catalog/pages.json": JSON.stringify({
      shell: { groups: [], filters: [], exports: [], csv: false },
      pages: [],
      actions: [],
      record_types: [],
      connections: [],
      alert_rules: [],
    }),
    "brand/brand.json": JSON.stringify(brandJson()),
    "brand/palette.css": `:root { ${Object.entries(BOTTLE_ROLES)
      .map(([role, color]) => `--mb-${role}: ${color};`)
      .join(" ")} }`,
    "brand/mark.svg": SVG,
    "brand/mark-dark.svg": SVG,
    "brand/favicon.svg": SVG,
    "brand/favicon.ico": PNG,
    "brand/icon-192.png": PNG,
    "brand/icon-512.png": PNG,
    "brand/social.png": PNG,
  };
  await Promise.all(
    Object.entries(files).map(([path, data]) =>
      writeFile(join(PROJECT, path), data),
    ),
  );
  await database((client) =>
    client.query(
      "insert into catalog_node (id, kind, layer, name, dataset, datasets) values ($1, 'dataset', 'semantic', $2, $2, array[$2::text])",
      [NODE, DATASET],
    ),
  );
  await database((client) =>
    client.query(
      "insert into catalog_sync (git_sha, status, finished_at) values ($1, 'passed', now())",
      [FIXTURE_SHA],
    ),
  );
  const image = prepared.stdout.trim();
  await writeFile(join(STATE, "build.log"), prepared.stderr);
  await docker("network", "create", ...testLabelArguments(), NETWORK);
  network = true;
  await docker(
    "network",
    "connect",
    "--alias",
    "postgres",
    NETWORK,
    postgresContainerId(),
  );
  await docker(
    "network",
    "connect",
    "--alias",
    "cerbos",
    NETWORK,
    cerbosContainerId(),
  );
  // The worker's warm anfra joins only for this file and leaves in afterAll.
  await docker(
    "network",
    "connect",
    "--alias",
    "anfra",
    NETWORK,
    served.container,
  );
  joinedAnfra = served.container;
  // Only synthetic fixture credentials cross into this throwaway container.
  const environment = {
    DATABASE_URL: containerUrl(roleUrl("api_rw"), "postgres", 5432, true),
    DATABASE_ALLOWED_HOSTS: "postgres",
    AUDIT_DATABASE_URL: containerUrl(
      roleUrl("audit_writer"),
      "postgres",
      5432,
      true,
    ),
    CERBOS_URL: containerUrl(cerbosUrl().href, "cerbos", 3592),
    ANFRA_URL: containerUrl(served.url.href, "anfra", 7878),
    AUTH_SECRET: SECRET,
    PROJECT_ROOT: "/project",
    PUBLIC_BASE_URL: "http://localhost:3000",
    TRUSTED_PROXIES: "127.0.0.1",
    ALLOW_ANONYMOUS_ACCESS: "1",
  };
  const started = await run(
    "docker",
    [
      "run",
      "--detach",
      ...testLabelArguments(),
      "--name",
      NAME,
      "--publish",
      "127.0.0.1::3000",
      "--read-only",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges:true",
      "--memory",
      "512m",
      "--cpus",
      "1",
      "--tmpfs",
      "/tmp:size=64m",
      "--network",
      NETWORK,
      "--volume",
      `${PROJECT}:/project:ro`,
      ...Object.keys(environment).flatMap((name) => ["--env", name]),
      "--entrypoint",
      "node",
      image,
      "--import",
      "/project/observe-pools.mjs",
      "dist/main.js",
    ],
    { env: { ...process.env, ...environment } },
  );
  api = started.stdout.trim();
  origin = `http://${await docker("port", api, "3000/tcp")}`;
  const deadline = performance.now() + 30_000;
  for (;;) {
    if (!(await docker("ps", "--quiet", "--filter", `id=${api}`)))
      throw new Error(`Recovery api exited; see ${join(STATE, "api.log")}`);
    const response = await fetch(`${origin}/api/v1/catalog/tree`, {
      headers: { connection: "close", cookie: sessionCookie },
    }).catch((error: unknown) => {
      if (!(error instanceof TypeError)) throw error;
      return undefined;
    });
    if (response?.status === 200) {
      expect(await response.text()).toContain(NODE);
      break;
    }
    if (performance.now() > deadline)
      throw new Error("Recovery api did not start");
    await delay(250);
  }
}, 240_000);

afterAll(async () => {
  try {
    await writeFile(
      join(STATE, "measurements.json"),
      JSON.stringify(measurements, null, 2),
    );
    if (api !== undefined) {
      const logs = await run("docker", ["logs", api]);
      await writeFile(join(STATE, "api.log"), logs.stdout + logs.stderr);
    }
  } finally {
    try {
      try {
        if (api !== undefined) await docker("rm", "--force", api);
      } finally {
        // The shared warm anfra must leave even when the api removal failed.
        if (joinedAnfra !== undefined)
          await docker("network", "disconnect", NETWORK, joinedAnfra);
      }
    } finally {
      // The fixture's rows go with the server.
      try {
        removeDatabase();
      } finally {
        useOwnServer(undefined);
        // The api, Postgres and Cerbos are gone and anfra has left.
        if (network) await docker("network", "rm", NETWORK);
      }
    }
  }
}, 45_000);

it("discards a client whose query timed out while Postgres was blocked", async () => {
  await database(async (lock) => {
    const pool = new BoundedPool({
      connectionString: roleUrl("api_rw"),
      query_timeout: 500,
    });
    await lock.query("begin");
    await lock.query("lock table catalog_node in access exclusive mode");
    try {
      await expect(pool.query("select id from catalog_node")).rejects.toThrow(
        "Query read timeout",
      );
      expect(pool.totalCount).toBe(0);
    } finally {
      await lock.query("rollback");
      await pool.end();
    }
  });
});

// Seven seconds crosses eleven pool deadlines. Sampled about seven times a
// second, the paused api also holds some 46 requests in the kernel that reach
// node at once on unpause, against the 30 the rate limiter pool admits with
// anonymous on (10 open, 20 waiting). Postgres pauses for seven seconds or, in
// the other rotation, 11.5. The api keeps idle connections five minutes
// (IDLE_CONNECTION_MS), so neither pause closes an idle one.
const PAUSES = new Map([
  ["pause api", 7_000],
  ["pause Postgres briefly", 7_000],
  ["pause Postgres", 11_500],
]);
const CASES = [
  "restart Postgres",
  "restart Cerbos",
  "terminate connections",
  "pause api",
]
  .map((fault) => [fault, fault] as const)
  .concat(
    rotationCases(["pause Postgres briefly", "pause Postgres"], 1, [
      "apps/api/src/services/connection-recovery.test.ts",
      "apps/api/test/test-rotation.ts",
      "apps/api/src/services/deadlined-pool.ts",
      "apps/api/src/services/bounded-pool.ts",
      "apps/api/src/main.ts",
    ]),
  );

it.each(CASES)(
  "recovers after %s without restarting the api",
  async (_label, fault) => {
    if (api === undefined) throw new Error("Recovery api is absent");
    expect(
      (
        await fetch(`${origin}/api/v1/catalog/tree`, {
          headers: { connection: "close", cookie: sessionCookie },
        })
      ).status,
    ).toBe(200);
    await assertPoolDeadlines();
    const baseline = await database((client) =>
      client.query<{ id: string }>(
        "select coalesce(max(id), 0)::text as id from audit_event",
      ),
    );
    const samples: {
      status: number;
      code: unknown;
      started: number;
      at: number;
    }[] = [];
    const pending: Promise<void>[] = [];
    const failures: unknown[] = [];
    let lock =
      fault === "terminate connections"
        ? new pg.Client({ connectionString: superuserUrl() })
        : undefined;
    if (lock !== undefined) {
      await lock.connect();
      await lock.query("begin");
      // The tree is served from the kept catalog graph (catalog-graph.ts), so
      // each request reads Postgres only for the graph's change mark
      // (change-marks.ts): the lock holds those tables, and catalog_node for
      // a graph read, so the request waits in a checked-out client.
      await lock.query(
        "lock table catalog_node, change_horizon, change_record in access exclusive mode",
      );
    }
    let restored = Infinity;
    const sample = async () => {
      const started = performance.now();
      const response = await fetch(`${origin}/api/v1/catalog/tree`, {
        // A fresh client socket isolates server recovery from expired HTTP keep-alives.
        headers: { connection: "close", cookie: sessionCookie },
      });
      const body: unknown = await response.json();
      const code: unknown =
        typeof body === "object" && body !== null
          ? Reflect.get(body, "error")
          : undefined;
      samples.push({
        status: response.status,
        code,
        started,
        at: performance.now(),
      });
      expect(
        [200, 503],
        JSON.stringify({ status: response.status, code }),
      ).toContain(response.status);
      if (response.status === 503)
        expect(body).toMatchObject({ error: "unavailable" });
      else expect(JSON.stringify(body)).toContain(NODE);
    };
    // A real session isolates recovery from the anonymous cap when a paused api releases a burst.
    // Schedule independently of response completion, including while a container is paused.
    const schedule = () => {
      pending.push(
        sample().catch((error: unknown) => {
          failures.push(error);
        }),
      );
    };
    schedule();
    // Samples arrive once a second, and about seven times a second while the
    // api is paused. The file stays under the 120 requests a minute that one
    // address may send with anonymous access on.
    const burst = fault === "pause api";
    let interval = setInterval(schedule, burst ? 150 : 1_000);
    const target =
      fault === "restart Cerbos"
        ? cerbosContainerId()
        : fault === "pause api"
          ? api
          : postgresContainerId();
    try {
      if (fault.startsWith("restart")) await docker("restart", target);
      else if (fault === "terminate connections") {
        // Keep a checked-out client in a statement when its backend disappears.
        const deadline = performance.now() + 30_000;
        for (;;) {
          const waiting = await database((client) =>
            client.query(
              "select pid from pg_stat_activity where application_name = $1 and wait_event_type = 'Lock'",
              [APPLICATION],
            ),
          );
          if (waiting.rows.length > 0) break;
          if (performance.now() > deadline)
            throw new Error("No api read waited on the catalog lock");
          await delay(25);
        }
        const result = await database((client) =>
          client.query<{ terminated: boolean }>(
            "select pg_terminate_backend(pid) as terminated from pg_stat_activity where application_name = $1 and pid <> pg_backend_pid()",
            [APPLICATION],
          ),
        );
        expect(result.rows.length).toBeGreaterThan(0);
        expect(result.rows.every((row) => row.terminated)).toBe(true);
        if (lock !== undefined) {
          await lock.query("rollback");
          await lock.end();
          lock = undefined;
        }
      } else {
        const pause = PAUSES.get(fault);
        if (pause === undefined) throw new Error(`Unknown fault ${fault}`);
        await docker("pause", target);
        try {
          await delay(pause);
        } finally {
          await docker("unpause", target);
        }
      }
      if (burst) {
        clearInterval(interval);
        interval = setInterval(schedule, 1_000);
      }
      restored = performance.now();
      const deadline = restored + 120_000;
      // Three more samples after the first 200: the window in which every
      // answer must stay 200.
      const settled = () => {
        const first = samples.find(
          (sample) => sample.at >= restored && sample.status === 200,
        );
        return (
          first !== undefined &&
          samples.filter((sample) => sample.started >= first.at).length >= 3
        );
      };
      while (!settled() && performance.now() < deadline) await delay(100);
    } finally {
      clearInterval(interval);
      if (lock !== undefined) {
        await lock.query("rollback");
        await lock.end();
      }
      await Promise.all(pending);
    }
    await assertPoolDeadlines();
    console.info(
      JSON.stringify({
        case: fault,
        responses: samples.reduce<Record<string, number>>((counts, sample) => {
          const key = `${String(sample.status)}:${String(sample.code)}`;
          counts[key] = (counts[key] ?? 0) + 1;
          return counts;
        }, {}),
      }),
    );
    if (failures.length > 0)
      throw new AggregateError(failures, "Recovery probes failed");
    const first = samples.find(
      (sample) => sample.at >= restored && sample.status === 200,
    );
    const seconds = first === undefined ? null : (first.at - restored) / 1000;
    const measured = {
      case: fault,
      refusals: samples.filter((sample) => sample.status === 503).length,
      seconds_until_200: seconds,
    };
    measurements.push(measured);
    console.info(JSON.stringify(measured));
    expect(seconds, JSON.stringify(measured)).not.toBeNull();
    expect(
      samples
        .filter((sample) => sample.started >= (first?.at ?? Infinity))
        .every((sample) => sample.status === 200),
    ).toBe(true);
    const successes = samples.filter((sample) => sample.status === 200);
    const audits = await database((client) =>
      client.query<{ request_id: string }>(
        `select request_id from audit_event where id > $1::bigint and resource_kind = 'catalog' and resource_id = 'tree' and principal_kind = 'person' and principal_id = (select id from "user" where email = $2) and decision = 'allow'`,
        [baseline.rows[0]?.id, personEmail],
      ),
    );
    // A committed audit can lose its acknowledgement during a pause and still answer 503.
    expect(
      new Set(audits.rows.map((row) => row.request_id)).size,
    ).toBeGreaterThanOrEqual(successes.length);
    expect(audits.rows.length).toBeLessThanOrEqual(samples.length);
  },
  240_000,
);
