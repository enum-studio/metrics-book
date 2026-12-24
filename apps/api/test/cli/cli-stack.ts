import { DEFAULT_UI } from "../../src/services/ui.js";
import { createMetricOwners } from "../../src/services/metric-owners.js";
import {
  acquireSharedAccess,
  ownSharedAssignment,
  releaseSharedAccess,
} from "./shared-access.js";
import { createAccessManagement } from "../../src/services/access-management.js";
import { createAdminPeople } from "../../src/services/admin-people.js";
import { noAccessRoles, noAssistantRights } from "../no-access-roles.js";
import { noActionRights } from "../no-action-rights.js";
import { signInAudit } from "../sign-in-audit.js";
import {
  createMonitoringClient,
  UNCONFIGURED_MONITORING,
} from "../../src/ops/monitoring-client.js";
import { createOpsHealth } from "../../src/services/ops-health.js";
import { createOpsUsage } from "../../src/services/ops-usage.js";
import { createSemanticEngine } from "../../src/semantic/engine.js";
import { createOpsRuntime } from "../../src/services/ops-runtime.js";
import { createQueryResultStore } from "../../src/services/query-results-store.js";
import { decodeJwt, exportJWK, generateKeyPair } from "jose";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import {
  execFile,
  spawn,
  spawnSync,
  type ChildProcess,
} from "node:child_process";
import { promisify } from "node:util";
import { createHash, randomBytes, randomInt, randomUUID } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getRequestListener } from "@hono/node-server";
import pg from "pg";
import { z } from "zod";
import { createAuthorizer } from "../../src/access/authorize.js";
import { loadDatasetCatalog } from "../../src/access/catalog.js";
import type {
  AssignmentRule,
  ServiceAccountDeclaration,
} from "../../src/access/project-access.js";
import { loadReportCatalog } from "../../src/access/report-catalog.js";
import { createApp, type AppDeps } from "../../src/app.js";
import { readSyncReview } from "../../src/services/sync-review-verifier.js";
import { createAuditLog } from "../../src/audit/audit-log.js";
import { createAuth } from "../../src/auth/auth.js";
import {
  clientIdOf,
  syncServiceAccounts,
} from "../../src/auth/service-accounts.js";
import { ensureSigningKey } from "../../src/http/signing-key.js";
import { logger } from "../log-sink.js";
import { createAdminActions } from "../../src/services/admin-action.js";
import { createAuditRead } from "../../src/services/audit-read.js";
import { createCatalogService } from "../../src/services/catalog.js";
import { createConnections } from "../../src/services/connections.js";
import { deadlinedPool } from "../../src/services/deadlined-pool.js";
import type { DatasetCatalog } from "../../src/services/query.js";
import {
  createRateLimiter,
  OPS_REQUEST_RATE_LIMIT,
} from "../../src/services/rate-limit.js";
import { createReportService } from "../../src/services/reports.js";
import { createSearchService } from "../../src/services/search.js";
import { createSecrets } from "../../src/services/secrets.js";
import { createTeamCuration } from "../../src/services/team-curation.js";
import { createServiceAccountKeys } from "../../src/services/service-account-keys.js";
import {
  warmAnfraFixture,
  RUN_LABEL,
  testLabelArguments,
  type AnfraFixture,
} from "../anfra-fixture.js";
import { seedCatalog, type Fixture } from "../catalog-fixture.js";
import { copyProjectCatalog, writeProjectCatalog } from "../project-catalog.js";
import { seedTemplateCatalog } from "../template-catalog.js";
import {
  databaseNetwork,
  databasePeerUrl,
  cerbosUrl,
  createCliDatabase,
  roleUrl,
  withLockWait,
  opsRoleUrl,
  restoreAdminUrl,
  restoreContainerId,
  warehouseReaderUrl,
  deriveLocalDatabase,
  superuserUrl,
} from "../database.js";

/** What `mb build` listed, in a stack with `access`. Both names are made up. */
export const CLI_SECRETS = ["SOURCES__SHOP__TOKEN", "SOURCES__ERP__TOKEN"].map(
  (name, index) => ({
    position: index + 1,
    name,
    description: "Made up.",
    how_to_get: "",
    required: true,
    rotate_days: 90,
    containers: ["jobs"],
    held_by: "",
    hint_allowed: true,
    origin: "project",
    area: "pipelines",
    used_by: ["shop"],
  }),
);
export type CliRole = "viewer" | "sales_viewer" | "admin" | "none";
export type CliRun = {
  exitCode: number;
  stdout: string;
  stderr: string;
  document: Record<string, unknown> | null;
};
export type CliIdentity = {
  home: string;
  environment: Record<string, string>;
  account: string | null;
};
export type CliStack = {
  baseUrl: string;
  sales: string;
  finance: string;
  querySales: string;
  queryFinance: string;
  metric: string;
  hiddenMetric: string;
  term: string;
  dimensionTerm: string;
  node: string;
  report: string;
  hiddenReport: string;
  apiKey(role: "viewer" | "admin"): Promise<CliIdentity>;
  deviceIdentity(role: CliRole): Promise<CliIdentity>;
  pinClientAddress(identity: CliIdentity, address: string): Promise<void>;
  pinnedRequestCounts(identity: CliIdentity): {
    tokenEndpoint: number;
    resource: number;
  };
  run(argv: readonly string[], identity?: CliIdentity): Promise<CliRun>;
  auditRows(): Promise<Record<string, unknown>[]>;
  requestMethods(): readonly string[];
  anfraRequestCount(): number;
  anfraRequestPaths(): readonly string[];
  readonly anfraOrigin: string;
  opsIdentity(
    roles: readonly string[],
    kind: "person" | "service_account",
  ): Promise<CliIdentity>;
  setOpsGitSha(sha: string): void;
  reviewIdentity(identity: CliIdentity): Promise<void>;
  seedOpsEvidence(): Promise<{ run_id: string; git_sha: string }>;
  runOpsWorkerOnce(restore?: boolean): Promise<void>;
  prepareOpsJobs(threeRuns?: boolean): Promise<void>;
  setOpsMartMode(run: string, mode: number): Promise<void>;
  setOpsCatalogCopy(run: string, present: boolean): Promise<void>;
  opsSentinel(): Promise<string[]>;
  opsQueueCount(): Promise<number>;
  waitForOpsJob(job: string): Promise<void>;
  waitForOpsRead(id: string, identity: CliIdentity): Promise<void>;
  restrictOpsIdentity(identity: CliIdentity): Promise<void>;
  freshServiceAccounts(): Promise<void>;
  close(): Promise<void>;
};

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));

export async function prepareOpsRunnerImage(): Promise<string> {
  const { stdout } = await promisify(execFile)(
    "uv",
    [
      "run",
      "--frozen",
      "python",
      "-m",
      "metrics_book.checks.test_images",
      "jobs",
    ],
    { cwd: ROOT },
  );
  return stdout.trim();
}

async function startLinuxOpsFilesystem(root: string) {
  const image = await prepareOpsRunnerImage();
  const container = `mb-ops-linux-${randomUUID()}`;
  const lifecycle = spawn(
    join(ROOT, ".venv/bin/python"),
    [
      join(ROOT, "apps/api/test/cli/ops_linux_runner.py"),
      image,
      databaseNetwork(),
      container,
      root,
    ],
    {
      cwd: ROOT,
      env: {
        ...process.env,
        PYTHONPATH: `${ROOT}:${join(ROOT, "stack/testkit/src")}`,
        MB_TEST_DOCKER_RUN_ID: process.env.MB_API_RUN_ID ?? container,
        MB_TEST_DOCKER_CHECKOUT: await realpath(ROOT),
        MB_TEST_DOCKER_OWNER: String(process.pid),
      },
      stdio: ["pipe", "pipe", "ignore"],
    },
  );
  const closed = new Promise<number | null>((resolve) => {
    lifecycle.once("error", () => {
      resolve(null);
    });
    lifecycle.once("close", resolve);
  });
  const lines = createInterface({ input: lifecycle.stdout });
  async function close() {
    lifecycle.stdin.end();
    if ((await closed) !== 0)
      throw new Error("DuckDB jobs fixture did not close");
  }
  try {
    const ready = await Promise.race([
      once(lines, "line", { signal: AbortSignal.timeout(120_000) }),
      closed.then(() => []),
    ]);
    if (ready[0] !== "ready")
      throw new Error("DuckDB jobs fixture did not start");
  } catch (error) {
    lifecycle.kill();
    await closed;
    throw error;
  } finally {
    lines.close();
  }
  return { container, close };
}

/** Run the normal queue consumer with its own PID namespace and synthetic database. */
export async function startOpsRecoveryWorker(root: string, gitSha: string) {
  const image = await prepareOpsRunnerImage();
  await chmod(root, 0o755);
  const name = `mb-ops-recovery-${randomUUID()}`;
  const docker = promisify(execFile);
  const stop = async () => {
    try {
      await docker("docker", ["rm", "--force", name]);
    } catch (error) {
      if (!(
        error instanceof Error && error.message.includes("No such container")
      ))
        throw error;
    }
  };
  const runId = process.env.MB_API_RUN_ID;
  try {
    await docker(
      "docker",
      [
        "run",
        "--detach",
        "--rm",
        ...testLabelArguments(),
        ...(runId ? ["--label", `${RUN_LABEL}=${runId}`] : []),
        "--name",
        name,
        "--read-only",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--network",
        databaseNetwork(),
        "--ulimit=core=1:1",
        "--user=1001:1000",
        "--pids-limit=128",
        "--memory=384m",
        "--tmpfs=/tmp:size=32m,uid=1001,gid=1000,mode=0700",
        // The lake's catalog is about 5 MiB, and each published generation seals
        // a copy of it beside its Parquet.
        "--tmpfs=/data/build:size=128m,uid=1001,gid=1000,mode=0700",
        "--tmpfs=/data/marts:size=64m,uid=1001,gid=1000,mode=0700",
        "--mount",
        `type=bind,source=${root},target=/project,readonly`,
        "--env=DATABASE_URL",
        "--env=PROJECT_ROOT=/project",
        `--env=GIT_SHA=${gitSha}`,
        "--env=MARTS_URI=file:///data/marts",
        "--env=BUILD_ARTIFACTS_URI=file:///data/build/artifacts",
        "--entrypoint=/usr/bin/timeout",
        image,
        "--kill-after=10s",
        "240s",
        "/app/.venv/bin/mbr",
        "worker",
      ],
      {
        env: {
          ...process.env,
          DATABASE_URL: databasePeerUrl(roleUrl("jobs_rw"), "postgres"),
        },
      },
    );
  } catch (error) {
    await stop();
    throw error;
  }
  return stop;
}

// Postgres holds one encrypted signing key shared with the other API suites.
const SECRET = "the-oauth-tests-keep-one-secret-so-their-jwks-key-decrypts";
const SCOPE = "metrics:read offline_access";
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
const record = z.record(z.string(), z.unknown());
const tokenShape = z.object({
  access_token: z.string(),
  refresh_token: z.string().optional(),
  expires_in: z.number(),
  scope: z.string(),
});
const storedCredentialShape = z.object({
  access_token: z.string(),
  refresh_token: z.string(),
});
type Person = { cookie: string; userId: string; sessionId: string };
type IdentityState = {
  sessionId?: string;
  keyId?: string;
  account?: string;
  person?: Person;
};
type State = {
  projectRoot: string;
  migrator: pg.Pool;
  opsPool: pg.Pool;
  opsJobReadPool: pg.Pool;
  opsPools: pg.Pool[];
  apiKeyPool: pg.Pool;
  identities: Map<CliIdentity, IdentityState>;
  signIn(role: CliRole | readonly string[]): Promise<Person>;
  send(path: string, init?: RequestInit): Promise<Response>;
  home(): Promise<CliIdentity>;
  defaultIdentity: CliIdentity;
  clients: string[];
  codes: string[];
  deviceReviews: string[];
  children: Set<ChildProcess>;
  lastRunHome: string | null;
};
const states = new WeakMap<CliStack, State>();
function stateOf(stack: CliStack): State {
  const state = states.get(stack);
  if (state === undefined) throw new Error("CLI stack is closed or foreign");
  return state;
}
async function json(response: Response, status = 200) {
  if (response.status !== status)
    throw new Error(
      `fixture HTTP status ${String(response.status)}, expected ${String(status)}`,
    );
  // Validation errors must never include token-bearing response data.
  const parsed: unknown = parseJson(await response.text());
  const result = record.safeParse(parsed);
  if (!result.success) throw new Error("fixture returned no JSON object");
  return result.data;
}
function textField(document: Record<string, unknown>, name: string): string {
  const value = document[name];
  if (typeof value !== "string")
    throw new Error(`fixture response lacks ${name}`);
  return value;
}
function postJson(
  body: unknown,
  cookie?: string,
  origin?: string,
): RequestInit {
  const request = form({}, cookie, origin);
  const headers = new Headers(request.headers);
  headers.set("content-type", "application/json");
  return { ...request, headers, body: JSON.stringify(body) };
}
function form(
  fields: Record<string, string>,
  cookie?: string,
  origin?: string,
): RequestInit {
  return {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      ...(cookie === undefined ? {} : { cookie }),
      ...(origin === undefined ? {} : { origin }),
    },
    body: new URLSearchParams(fields).toString(),
  };
}
async function approve(
  state: State,
  baseUrl: string,
  role: CliRole | readonly string[],
  code: string,
  existing?: Person,
) {
  state.codes.push(code.replaceAll("-", "").toUpperCase());
  const person = existing ?? (await state.signIn(role));
  const steps: Record<string, string>[] = [
    { user_code: code },
    { user_code: code, decision: "approve" },
  ];
  for (const fields of steps) {
    const response = await state.send(
      "/device",
      form(fields, person.cookie, baseUrl),
    );
    if (response.status !== 200)
      throw new Error("fixture device approval refused");
    if (fields.decision === undefined)
      state.deviceReviews.push(await response.text());
  }
  return person;
}
async function storeTokens(
  stack: CliStack,
  identity: CliIdentity,
  response: Response,
) {
  const received = Math.floor(Date.now() / 1000);
  const parsed = tokenShape.safeParse(await json(response));
  if (!parsed.success) throw new Error("fixture token response is incomplete");
  const tokens = parsed.data;
  const directory = join(identity.home, ".config/mb");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFile(
    join(directory, "credentials.json"),
    JSON.stringify({
      format: 1,
      active_origin: stack.baseUrl,
      logins: {
        [stack.baseUrl]: {
          access_token: tokens.access_token,
          refresh_token: tokens.refresh_token,
          expires_at: received + tokens.expires_in,
          scope: tokens.scope,
        },
      },
    }),
    { mode: 0o600 },
  );
}

// Inherit interpreter necessities only. In particular no MB credentials, proxy,
// CA override, key logger, Python startup hook or real HOME reaches the child.
function childEnvironment(
  identity: CliIdentity,
  baseUrl: string,
): Record<string, string> {
  const environment: Record<string, string> = {};
  for (const name of [
    "PATH",
    "LANG",
    "LC_ALL",
    "TZ",
    "VIRTUAL_ENV",
    "UV_PYTHON",
    "UV_PYTHON_INSTALL_DIR",
  ])
    if (process.env[name] !== undefined) environment[name] = process.env[name];
  return {
    ...environment,
    HOME: identity.home,
    MB_URL: baseUrl,
    ...identity.environment,
  };
}

/** Read HOME back from the same isolated Python environment used by run(). */
export async function pythonHome(identity: CliIdentity): Promise<string> {
  const child = spawn(
    "uv",
    [
      "run",
      "--no-sync",
      "python",
      "-c",
      "import os; print(os.environ['HOME'])",
    ],
    {
      cwd: ROOT,
      env: childEnvironment(identity, "http://127.0.0.1"),
      stdio: ["ignore", "pipe", "ignore"],
    },
  );
  let output = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    output += chunk;
  });
  return await new Promise<string>((resolve, reject) => {
    child.once("error", () => {
      reject(new Error("could not inspect Python HOME"));
    });
    child.once("close", (code) => {
      if (code !== 0) {
        reject(new Error("could not inspect Python HOME"));
        return;
      }
      resolve(output.trim());
    });
  });
}

export function lastPythonHome(stack: CliStack): string {
  const home = stateOf(stack).lastRunHome;
  if (home === null) throw new Error("Python CLI has not run yet");
  return home;
}

function launch(
  stack: CliStack,
  argv: readonly string[],
  identity: CliIdentity,
  onStderr?: (text: string) => void,
) {
  const state = stateOf(stack);
  state.lastRunHome = identity.home;
  const child = spawn(join(ROOT, ".venv/bin/mb"), [...argv], {
    cwd: ROOT,
    env: childEnvironment(identity, stack.baseUrl),
    stdio: ["ignore", "pipe", "pipe"],
  });
  state.children.add(child);
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
    onStderr?.(stderr);
  });
  const done = new Promise<CliRun>((resolve, reject) => {
    child.once("error", () => {
      reject(new Error("could not start Python CLI"));
    });
    child.once("close", (code) => {
      state.children.delete(child);
      let document: Record<string, unknown> | null = null;
      if (argv.includes("--json")) {
        try {
          const parsed: unknown = JSON.parse(stdout);
          const result = record.safeParse(parsed);
          if (result.success) document = result.data;
        } catch (error) {
          if (!(error instanceof SyntaxError)) {
            reject(new Error("could not parse CLI result"));
            return;
          }
          // Incomplete output remains available privately to the caller.
        }
      }
      resolve({ exitCode: code ?? 1, stdout, stderr, document });
    });
  });
  return { child, done };
}

import {
  declaredTeams,
  type PageCatalog,
} from "../../src/access/page-catalog.js";
import { createPageService } from "../../src/services/pages.js";
import {
  createReportPreviews,
  pagePreviewSource,
} from "../../src/services/report-previews.js";
import { databaseRateLimitStorage } from "../../src/http/rate-limit-storage.js";

export async function startCliStack(
  options: {
    pages?: PageCatalog;
    /** The teams shell.yml declares, for a test that serves no pages. */
    teams?: readonly string[];
    access?: boolean;
    /** stack.yml declares password sign-in. */
    password?: boolean;
    cerbosUrl?: URL;
    queries?: boolean;
    verification?: boolean;
    opsReads?: (catalog: DatasetCatalog) => AppDeps["opsReads"];
    ops?: boolean;
    monitoring?: { origin: URL; password: string };
    opsWarehouse?: "duckdb" | "postgres";
    healthIntervalMs?: number;
    keyPairs?: boolean;
    credential_kinds?: ServiceAccountDeclaration["credential_kinds"];
    max_key_age_days?: number;
  } = {},
): Promise<CliStack> {
  const directory = join(ROOT, ".metrics_book/state");
  await mkdir(directory, { recursive: true });
  const root = await mkdtemp(join(directory, "cli-"));
  const isolated =
    options.ops || options.access ? await createCliDatabase() : undefined;
  const databaseUrl = isolated?.url ?? roleUrl;
  let ops: ReturnType<typeof createOpsRuntime> | undefined;
  let reviewEnabled = false;
  const api = deadlinedPool(databaseUrl("api_rw"));
  const deadline = deadlinedPool(databaseUrl("api_rw"));
  const counts = deadlinedPool(databaseUrl("api_rw"));
  // withAuditBlocked and holdOpsFailure lock audit_event.
  const auditPool = deadlinedPool(
    withLockWait(databaseUrl("audit_writer"), 300),
  );
  const migrator = deadlinedPool(databaseUrl("migrator"));
  const server = createServer();
  const domain = `cli-${randomUUID()}.example.com`;
  const assignments: AssignmentRule[] = [];
  const names: string[] = [];
  const users: string[] = [];
  const principals: string[] = [];
  const clients: string[] = [];
  const codes: string[] = [];
  const resources: string[] = [];
  const addresses: string[] = [];
  const identities = new Map<CliIdentity, IdentityState>();
  const homes: string[] = [];
  const apiKeyIds: string[] = [];
  const children = new Set<ChildProcess>();
  const pinnedCredentials = new Map<
    string,
    { address: string; identity: CliIdentity }
  >();
  const pinnedRequests = new Map<
    CliIdentity,
    { tokenEndpoint: number; resource: number }
  >();
  let fixture: Fixture | undefined;
  let templateCatalog: string[] = [];
  let opsFilesystem:
    Awaited<ReturnType<typeof startLinuxOpsFilesystem>> | undefined;
  let sentinels: { read(): Promise<string>; end(): void } | undefined;
  let anfra: AnfraFixture | undefined;
  const anfraRequests: string[] = [];
  let anfraOrigin: string | null = null;
  let startingAnfra = false;
  const createdRequests = channel("undici:request:create");
  // Discover the fixture's origin from its startup probe, before any CLI call.
  // Count creation rather than headers so aborted attempts cannot disappear.
  const countAnfraRequest = (message: unknown) => {
    const parsed = z
      .object({ request: z.object({ origin: z.string(), path: z.string() }) })
      .safeParse(message);
    if (!parsed.success) return;
    const request = parsed.data.request;
    if (
      startingAnfra &&
      anfraOrigin === null &&
      request.path === "/api/core.status"
    )
      anfraOrigin = request.origin;
    if (request.origin === anfraOrigin) anfraRequests.push(request.path);
  };
  createdRequests.subscribe(countAnfraRequest);
  let sharedAccess = false;
  const assignmentIds: string[] = [];
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    createdRequests.unsubscribe(countAnfraRequest);
    pinnedCredentials.clear();
    pinnedRequests.clear();
    // A closed stdin ends the reader inside the ops container too, where the
    // kill below reaches only the docker client.
    sentinels?.end();
    await Promise.all(
      [...children].map(
        (child) =>
          new Promise<void>((resolve) => {
            child.once("close", () => {
              resolve();
            });
            child.kill();
          }),
      ),
    );
    server.closeAllConnections();
    if (server.listening)
      await new Promise<void>((resolve, reject) =>
        server.close((error) => {
          if (error === undefined) resolve();
          else reject(error);
        }),
      );
    try {
      try {
        await opsFilesystem?.close();
      } finally {
        try {
          await fixture?.remove();
        } finally {
          await migrator.query(
            "delete from catalog_node where id = any($1::text[])",
            [templateCatalog],
          );
        }
      }
      if (isolated) return;
      await migrator.query(
        "delete from access_assignment where id=any($1::uuid[])",
        [assignmentIds],
      );
      const createdApiKeyIds = [
        ...new Set([
          ...apiKeyIds,
          ...(
            await migrator.query<{ id: string }>(
              "select id from service_account_api_key where account = any($1)",
              [names],
            )
          ).rows.map((row) => row.id),
        ]),
      ];
      const ownedPrincipals = [
        ...principals.filter((principal) => !principal.startsWith("api_key:")),
        ...createdApiKeyIds.map((id) => `api_key:${id}`),
      ];
      await migrator.query(
        "delete from query_execution where request_id in (select request_id from audit_event where principal_id = any($1))",
        [ownedPrincipals],
      );
      await migrator.query(
        "delete from audit_event where principal_id = any($1)",
        [ownedPrincipals],
      );
      await migrator.query(
        "delete from query_rate where principal_kind = 'service_account' and principal_id = any($1)",
        [createdApiKeyIds.map((id) => `api_key:${id}`)],
      );
      await migrator.query(
        "delete from query_rate where principal_id = any($1)",
        [principals.filter((principal) => !principal.startsWith("api_key:"))],
      );
      await migrator.query(
        "delete from query_rate where principal_id = any($1)",
        [addresses.map((address) => `mb_sk_failures:${address}`)],
      );
      const serviceKeyIds = (
        await migrator.query<{ id: string }>(
          "select id from service_account_key where client_id = any($1)",
          [names.map(clientIdOf)],
        )
      ).rows.map((row) => row.id);
      await migrator.query(
        "delete from service_account_key where id = any($1)",
        [serviceKeyIds],
      );
      await migrator.query(
        "delete from service_account_api_key where id = any($1)",
        [createdApiKeyIds],
      );
      await migrator.query("delete from service_account where name = any($1)", [
        names,
      ]);
      await migrator.query(
        "delete from oauth_client where client_id = any($1)",
        [[...clients, ...names.map(clientIdOf)]],
      );
      await migrator.query(
        "delete from oauth_resource where identifier = any($1)",
        [resources],
      );
      await migrator.query(
        "delete from device_code where user_code = any($1)",
        [codes],
      );
      await migrator.query(
        "delete from device_code where requested_from = any($1)",
        [addresses],
      );
      await migrator.query("delete from rate_limit where key like any($1)", [
        addresses.map((address) => `${address}|%`),
      ]);
      await migrator.query('delete from "user" where id = any($1)', [users]);
    } finally {
      try {
        anfra?.close();
      } finally {
        await ops?.close();
        await Promise.all(
          [api, deadline, counts, auditPool, migrator].map((pool) =>
            pool.end(),
          ),
        );
        await Promise.all(
          homes.map((home) => rm(home, { recursive: true, force: true })),
        );
        await rm(root, { recursive: true, force: true });
        if (sharedAccess) await releaseSharedAccess();
        await isolated?.close();
      }
    }
  }
  try {
    if (!isolated) {
      await acquireSharedAccess();
      sharedAccess = true;
    }
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (address === null || typeof address === "string")
      throw new Error("CLI listener has no port");
    const baseUrl = `http://127.0.0.1:${String(address.port)}`;
    resources.push(`${baseUrl}/api/v1`, `${baseUrl}/api/mcp`);
    fixture = await seedCatalog(migrator);
    const seeded = fixture;
    if (options.verification) {
      for (const [name, rollup] of [
        ["total_net_sales_excl_vat", "sum"],
        ["average_order_value_excl_vat", "ratio"],
        ["number_of_orders", "sum"],
      ] as const) {
        await seeded.db.query(
          "insert into catalog_node(id,kind,layer,name,attrs,dataset,datasets) values($1,'metric','semantic',$2,$3,'ecommerce_sales',array['ecommerce_sales'])",
          [
            `metric:ecommerce_sales.${name}`,
            name,
            {
              tags: ["domain:sales", `rollup:${rollup}`],
              values: {
                matures_after_days: 0,
                date: "dim_ecommerce_high_level__dates.calendar_date",
                periods: ["12m"],
                period: "12m",
                compare: "none",
                grain: "month",
                breakdowns: {},
                breakdown: "none",
              },
            },
          ],
        );
      }
    }
    if (options.ops || options.access) {
      // Independent service connections must see the same persisted catalog.
      await seeded.db.query("commit");
      await seeded.db.query("begin");
    }
    const declarations: ServiceAccountDeclaration[] = [
      ["viewer"],
      ["admin"],
      ...(options.ops ? [["ops_reader"], ["ops_reader", "viewer"]] : []),
    ].map((roles) => ({
      name: `cli_${randomBytes(8).toString("hex")}_${roles.join("_")}`,
      owner: `owner@${domain}`,
      roles,
      attributes: {},
      credential_kinds:
        options.credential_kinds ??
        (options.keyPairs === false ? ["api_key"] : ["key_pair", "api_key"]),
      max_key_age_days: options.max_key_age_days ?? 90,
    }));
    names.push(...declarations.map((each) => each.name));
    principals.push(...names);
    const access = {
      assignments,
      serviceAccounts: new Map(declarations.map((each) => [each.name, each])),
      apps: new Map(),
    };
    const authorizer = createAuthorizer(options.cerbosUrl ?? cerbosUrl());
    const audit = createAuditLog(auditPool, api);
    const auth = createAuth({
      authorizer: createAuthorizer(options.cerbosUrl ?? cerbosUrl()),
      audit: signInAudit,
      pool: api,
      deadlinePool: deadline,
      rateLimitPool: counts,
      baseUrl: new URL(baseUrl),
      secret: SECRET,
      devSignIn: true,
      trustedProxies: ["127.0.0.1"],
      logger,
      access,
      providers: options.password
        ? { password: true, order: ["password"] }
        : {},
      // The CLI waits one interval before its first poll; the fixture
      // approves at once, so five seconds would be spent idle on every login.
      // A CLI left polling at this pace meets the 60 polls a minute an
      // address may make, so approve within the minute.
      devicePollInterval: "1s",
    });
    await ensureSigningKey(auth);
    await syncServiceAccounts(
      api,
      access,
      [`${baseUrl}/api/v1`, `${baseUrl}/api/mcp`],
      names.map(clientIdOf),
    );
    const report = `${seeded.prefix}/sales.html`;
    const hiddenReport = `${seeded.prefix}/finance.html`;
    await mkdir(join(root, "catalog"));
    await mkdir(join(root, "semantic/apps", seeded.prefix), {
      recursive: true,
    });
    for (const path of [report, hiddenReport])
      await writeFile(join(root, "semantic/apps", path), `<h1>${path}</h1>`);
    await writeFile(
      join(root, "catalog/reports.json"),
      JSON.stringify({
        reports: [report, hiddenReport].map((path, index) => ({
          path,
          label: index === 0 ? "Sales" : "Finance",
          description: "Synthetic CLI report.",
          icon: null,
          tags: [],
          endorsed: false,
          og_image: null,
          audience: index === 0 ? ["viewer"] : ["finance_viewer"],
          owner: "test",
          template: null,
          datasets: [index === 0 ? seeded.sales : seeded.finance],
          metrics: [],
        })),
      }),
    );
    copyProjectCatalog(
      root,
      new URL("./query-datasets.json", import.meta.url),
      ["finance"],
    );
    const reports = loadReportCatalog(root);
    const common = { authorizer, audit, catalog: seeded.datasetCatalog };
    const limiter = createRateLimiter(counts, {
      limit: 1000,
      windowSeconds: 86400,
    });
    const act = createAdminActions({
      baseUrl: new URL(baseUrl),
      authorizer,
      audit,
    });
    const reportService = createReportService({
      ui: DEFAULT_UI,
      pool: seeded.pool,
      ...common,
      reports,
      projectRoot: root,
    });
    if (options.queries === true) {
      startingAnfra = true;
      anfra = await warmAnfraFixture();
      startingAnfra = false;
      // A deploy's catalog job writes the template's relationships, which
      // warning decisions walk; without them a filter stays unchecked.
      templateCatalog = await seedTemplateCatalog(migrator);
    }
    if (options.ops) {
      await mkdir(join(root, "marts"));
      const prepared = spawnSync(
        join(ROOT, ".venv/bin/python"),
        [
          "-c",
          "import duckdb, sys; duckdb.connect(sys.argv[1]).execute('create table fixture as select 1 as value').close()",
          join(root, "build.duckdb"),
        ],
        {
          env: childEnvironment(
            { home: root, environment: {}, account: null },
            baseUrl,
          ),
          stdio: "ignore",
        },
      );
      if (prepared.status !== 0)
        throw new Error("Scratch warehouse could not be prepared");
      await writeFile(
        join(root, "stack.yml"),
        JSON.stringify({
          format: 4,
          name: "ops_cli",
          core: "0.1.0",
          warehouse:
            options.opsWarehouse === "postgres"
              ? { type: "postgres", settings: {} }
              : {
                  type: "duckdb",
                  settings: { path: join(root, "build.duckdb") },
                },
          secrets: { provider: "env" },
          schedules: [],
          search: { provider: "openai", model: "text-embedding-3-large" },
          checks: { off: [] },
        }),
      );
      await writeFile(join(root, "secrets.yml"), "[]\n");
    }
    if (options.ops) {
      const file = join(root, "catalog/datasets.json");
      const document = z
        .object({
          datasets: z.array(
            z.object({
              name: z.string(),
              tags: z.array(z.string()),
              template: z.string().nullable(),
            }),
          ),
        })
        .parse(JSON.parse(await readFile(file, "utf8")));
      document.datasets.push(
        { name: seeded.sales, tags: ["domain:sales"], template: null },
        { name: seeded.eu, tags: ["domain:sales"], template: null },
        { name: seeded.finance, tags: ["domain:finance"], template: null },
      );
      writeProjectCatalog(root, document, ["finance"]);
    }
    const runtime = createOpsRuntime({
      weekStarts: "monday",
      externalCheckUrl: null,
      databaseUrl: databaseUrl("api_rw"),
      anfraUrl: anfra?.origin ?? new URL("http://127.0.0.1:1"),
      projectRoot: root,
      gitSha: seeded.gitSha,
      monitoring: options.monitoring
        ? createMonitoringClient(
            options.monitoring.origin,
            options.monitoring.password,
          )
        : UNCONFIGURED_MONITORING,
      logger,
      authorizer,
      audit,
      limiter,
      catalog: loadDatasetCatalog(root),
      healthIntervalMs: options.healthIntervalMs ?? 3_600_000,
    });
    ops = runtime;
    await runtime.healthReady;
    const metricOwners = createMetricOwners({
      logger,
      pool: api,
      authorizer,
      baseUrl: new URL(baseUrl),
      catalog: seeded.datasetCatalog,
    });
    const catalogService = createCatalogService({
      commit: "0000000000000000000000000000000000000000",
      ...common,
      pool: seeded.pool,
      catalog: options.verification ? loadDatasetCatalog(root) : common.catalog,
    });
    const pageService =
      options.pages === undefined
        ? undefined
        : createPageService({
            ...common,
            pool: api,
            pages: options.pages,
            catalogService,
          });
    if (options.access) {
      await mkdir(join(root, "catalog"), { recursive: true });
      await writeFile(
        join(root, "catalog/secrets.json"),
        JSON.stringify({ secrets: CLI_SECRETS }),
      );
    }
    const app = createApp({
      syncReview: {
        act: runtime.act,
        read: () =>
          readSyncReview(deadline, {
            enabled: reviewEnabled,
            host: "github",
            repository: "example/metrics",
            branch: "main",
            git_sha: seeded.gitSha,
            definition_digest: "a".repeat(64),
            ownership_digest: "b".repeat(64),
            sync_owners: ["@owner"],
            activation_sha: seeded.gitSha,
          }),
      },
      opsReads: options.opsReads?.(loadDatasetCatalog(root)),
      pool: api,
      auth,
      apiKeys: runtime.appDeps.apiKeys,
      gitSha: seeded.gitSha,
      logger,
      ...(options.ops
        ? runtime.appDeps
        : { engineHealth: runtime.appDeps.engineHealth }),
      opsUsage: options.monitoring
        ? createOpsUsage({
            pool: runtime.readPool,
            act: runtime.act,
            monitoring: createMonitoringClient(
              options.monitoring.origin,
              options.monitoring.password,
            ),
            health: runtime.appDeps.opsReads.health,
            budgets: { entries: [] },
          })
        : undefined,
      catalog: catalogService,
      search: createSearchService({
        ...common,
        pool: { ...seeded.pool, query: api.query.bind(api) },
        limiter,
        embedder: null,
        reports: reportService,
      }),
      reports: reportService,
      ...(options.pages === undefined
        ? {}
        : {
            ...(pageService && { pageService }),
            pagePreviews: createReportPreviews(
              {
                ...common,
                pool: api,
                reports,
                logger,
                limiter,
                gitSha: "cli-harness",
                anonymousLimits: databaseRateLimitStorage(counts, logger),
              },
              pagePreviewSource(options.pages, ["viewer", "sales_viewer"]),
            ),
          }),
      serviceAccountKeys: createServiceAccountKeys({
        baseUrl: new URL(baseUrl),
        pool: deadline,
        authorizer,
        audit,
        access,
      }),
      ...(options.access
        ? {
            secrets: createSecrets({
              pool: api,
              authorizer,
              audit,
              projectRoot: root,
              gitSha: "a".repeat(40),
              baseUrl: new URL(baseUrl),
            }),
            metricOwners,
            teamCuration: createTeamCuration({
              ui: DEFAULT_UI,
              teams:
                options.teams ??
                (options.pages === undefined
                  ? []
                  : declaredTeams(options.pages)),
              pool: api,
              authorizer,
              baseUrl: new URL(baseUrl),
              catalog: seeded.datasetCatalog,
              reports: loadReportCatalog(root),
              ...(pageService && { linkPages: pageService.linkPages }),
            }),
            accessManagement: createAccessManagement({
              pool: api,
              authorizer,
              baseUrl: new URL(baseUrl),
              password: options.password === true,
              pausable: {
                apps: [
                  {
                    name: "purchasing",
                    label: "Purchasing",
                    owner: "supply@example.com",
                    contract: "trial-1",
                    origin: "https://purchasing.example.com",
                    permissions: {
                      see_orders: { label: "See orders", roles: ["viewer"] },
                    },
                    screens: {
                      orders: {
                        label: "Orders",
                        path: "/",
                        permission: "see_orders",
                      },
                    },
                  },
                ],
                connections: [],
                actions: [],
                roles: () => Promise.resolve([]),
              },
            }),
            adminPeople: createAdminPeople({
              accessRoles: noAccessRoles,
              assistantRights: noAssistantRights,
              actionRights: noActionRights,
              authorizer,
              metricOwners,
              pool: api,
              access,
              act,
              logger,
              audit,
            }),
          }
        : {}),
      connections: createConnections({ pool: deadline, access, act }),
      auditRead: createAuditRead({ pool: deadline, act }),
      ...(anfra === undefined
        ? {}
        : {
            queries: runtime.queryService(
              createQueryResultStore(api),
              new URL(baseUrl),
              undefined,
              DEFAULT_UI,
            ),
          }),
    });
    const addressedFetch: typeof app.fetch = async (
      request,
      env,
      executionCtx,
    ) => {
      const endpoint = new URL(request.url).pathname;
      let credential = request.headers
        .get("authorization")
        ?.replace(/^Bearer /i, "");
      let refreshGrant = false;
      if (endpoint === "/api/auth/oauth2/token") {
        const form = new URLSearchParams(await request.clone().text());
        if (form.get("grant_type") === "refresh_token") {
          credential = form.get("refresh_token") ?? undefined;
          refreshGrant = true;
        }
      }
      const pinned =
        credential === undefined
          ? undefined
          : pinnedCredentials.get(
              createHash("sha256").update(credential).digest("base64url"),
            );
      const address =
        pinned?.address ??
        `10.${[0, 0, 0].map(() => String(randomInt(1, 255))).join(".")}`;
      if (pinned !== undefined) {
        const counts = pinnedRequests.get(pinned.identity);
        if (counts !== undefined) {
          if (endpoint === "/api/auth/oauth2/token") counts.tokenEndpoint += 1;
          else if (endpoint.startsWith("/api/v1/")) counts.resource += 1;
        }
      }
      addresses.push(address);
      const headers = new Headers(request.headers);
      headers.set("x-forwarded-for", address);
      const response = await app.fetch(
        new Request(request, { headers }),
        env,
        executionCtx,
      );
      if (refreshGrant && pinned !== undefined && response.ok) {
        const rotated = tokenShape.safeParse(await response.clone().json());
        if (!rotated.success)
          throw new Error("fixture refresh returned incomplete tokens");
        for (const token of [
          rotated.data.access_token,
          rotated.data.refresh_token,
        ].filter((value): value is string => value !== undefined))
          pinnedCredentials.set(
            createHash("sha256").update(token).digest("base64url"),
            pinned,
          );
      }
      return response;
    };
    const listener = getRequestListener(addressedFetch);
    const requestMethods: string[] = [];
    server.on("request", (request, response) => {
      requestMethods.push(request.method ?? "GET");
      void (async () => {
        if (
          request.method === "POST" &&
          (request.url === "/api/v1/ops/jobs/rollback" ||
            request.url === "/api/v1/curation/changes")
        ) {
          const probe =
            request.url === "/api/v1/curation/changes"
              ? curationProbe
              : rollbackProbe;
          await probe.beforePost?.();
          if (probe.dropReply) {
            probe.dropReply = false;
            response.write = () => true;
            response.end = () => {
              request.socket.destroy();
              return response;
            };
          }
        }
        await listener(request, response);
      })();
    });
    const send = (path: string, init: RequestInit = {}) => {
      return fetch(new URL(path, baseUrl), {
        ...init,
        redirect: "manual",
        signal: AbortSignal.timeout(15_000),
      });
    };
    const home = async (): Promise<CliIdentity> => {
      // macOS links /var to /private/var, and the CLI refuses a credential
      // path through a symlink, so each HOME is its real path.
      const path = await realpath(
        await mkdtemp(join(tmpdir(), "mb-cli-home-")),
      );
      homes.push(path);
      await chmod(path, 0o700);
      const identity = {
        home: path,
        environment: {},
        account: null,
      };
      identities.set(identity, {});
      return identity;
    };
    const signIn = async (
      role: CliRole | readonly string[],
    ): Promise<Person> => {
      const email = `${randomUUID()}@${domain}`;
      assignments.push({
        email,
        provider: "dev",
        roles:
          typeof role === "string"
            ? role === "none"
              ? ["no_permissions"]
              : [role]
            : [...role],
      });
      const inserted = await migrator.query<{ id: string }>(
        "insert into access_assignment(email,provider,roles,state,expires_at,created_by) values($1,'dev',$2,'pending',now()+interval '7 days','fixture') returning id",
        [email, assignments.at(-1)?.roles],
      );
      for (const row of inserted.rows) {
        assignmentIds.push(row.id);
        if (sharedAccess) ownSharedAssignment(row.id);
      }
      const response = await send(
        "/api/auth/dev/sign-in",
        postJson({ email }, undefined, baseUrl),
      );
      const signed = await json(response);
      const userId = textField(record.parse(signed.user), "id");
      users.push(userId);
      principals.push(userId);
      const { rows } = await migrator.query<{ id: string }>(
        "select id from session where user_id = $1 order by created_at desc limit 1",
        [userId],
      );
      const sessionId = rows[0]?.id;
      if (sessionId === undefined)
        throw new Error("fixture sign-in made no session");
      return {
        userId,
        sessionId,
        cookie: response.headers
          .getSetCookie()
          .map((each) => each.split(";")[0])
          .join("; "),
      };
    };
    const defaultIdentity = await home();
    const state: State = {
      projectRoot: root,
      defaultIdentity,
      migrator,
      opsPool: runtime.readPool,
      opsJobReadPool: runtime.jobReadPool,
      opsPools: runtime.opsPools,
      apiKeyPool: runtime.appDeps.apiKeys.pool,
      identities,
      signIn,
      send,
      home,
      clients,
      codes,
      deviceReviews: [],
      children,
      lastRunHome: null,
    };
    const stack: CliStack = {
      baseUrl,
      requestMethods: () => requestMethods,
      get anfraOrigin() {
        if (anfraOrigin === null)
          throw new Error("anfra fixture has no origin");
        return anfraOrigin;
      },
      sales: seeded.sales,
      finance: seeded.finance,
      querySales: "ecommerce_sales",
      queryFinance: "ecommerce_profit",
      metric: seeded.ask.netSales,
      hiddenMetric: seeded.ask.margin,
      term: seeded.id.term,
      dimensionTerm: seeded.id.channel,
      node: seeded.id.netSales,
      report,
      hiddenReport,
      async freshServiceAccounts() {
        access.serviceAccounts.clear();
        for (const declaration of declarations) {
          declaration.name = `cli_${randomBytes(8).toString("hex")}`;
          access.serviceAccounts.set(declaration.name, declaration);
          names.push(declaration.name);
          principals.push(declaration.name);
        }
        await syncServiceAccounts(
          api,
          access,
          [`${baseUrl}/api/v1`, `${baseUrl}/api/mcp`],
          names.map(clientIdOf),
        );
      },
      async apiKey(role) {
        const declaration = declarations.find((each) =>
          each.roles.includes(role),
        );
        if (declaration === undefined)
          throw new Error("fixture account is missing");
        const admin = await signIn("admin");
        const created = await json(
          await send(
            `/api/v1/admin/service-accounts/${declaration.name}/api-keys`,
            postJson({}, admin.cookie, baseUrl),
          ),
          201,
        );
        const identity = await home();
        identity.account = declaration.name;
        identity.environment = { MB_API_KEY: textField(created, "key") };
        const keyId = textField(created, "id");
        apiKeyIds.push(keyId);
        principals.push(`api_key:${keyId}`);
        identities.set(identity, {
          keyId: textField(created, "id"),
          account: declaration.name,
        });
        return identity;
      },
      async opsIdentity(roles, kind) {
        if (kind === "person")
          return deviceIdentity(roles, "metrics:read ops:write");
        const declaration = declarations.find(
          (each) =>
            each.roles.length === roles.length &&
            each.roles.every((role) => roles.includes(role)),
        );
        if (!declaration) throw new Error("Ops fixture account is missing");
        const admin = await signIn("admin");
        const created = await json(
          await send(
            `/api/v1/admin/service-accounts/${declaration.name}/api-keys`,
            postJson({}, admin.cookie, baseUrl),
          ),
          201,
        );
        const identity = await home();
        identity.account = declaration.name;
        identity.environment = { MB_API_KEY: textField(created, "key") };
        const keyId = textField(created, "id");
        apiKeyIds.push(keyId);
        principals.push(`api_key:${keyId}`);
        identities.set(identity, { keyId, account: declaration.name });
        return identity;
      },
      async reviewIdentity() {
        reviewEnabled = true;
        await writeFile(
          join(root, "syncs.yml"),
          'version: 1\nsyncs: [{name: export_orders, owner: "@owner", principal: export_orders, model: model.marts.orders, columns: {order_id: order_id}, primary_key: [order_id], destination: {adapter: http_upsert, origin: "https://example.test", secret_names: [DESTINATION__TOKEN]}, trigger: manual}]\n',
        );
      },
      setOpsGitSha(sha) {
        Object.assign(
          runtime.appDeps.opsReads.health,
          createOpsHealth({
            externalCheckUrl: null,
            pool: runtime.readPool,
            act: runtime.act,
            gitSha: sha,
            projectRoot: root,
            engine: createSemanticEngine({
              weekStarts: "monday",
              anfraUrl: anfra?.origin ?? new URL("http://127.0.0.1:1"),
              timeoutMs: 30_000,
            }),
            monitoring: UNCONFIGURED_MONITORING,
            budgets: runtime.appDeps.opsReads.budgets,
          }),
        );
      },
      async seedOpsEvidence() {
        await migrator.query(
          "update catalog_node set attrs = attrs || $1::jsonb where id = $2",
          [
            JSON.stringify({ unique_id: "model.fixture.orders" }),
            seeded.id.stg,
          ],
        );
        const run_id = randomUUID();
        await migrator.query(
          "insert into run(job,trigger,git_sha,status,finished_at) values ('transform','deploy',$1,'passed',now() - interval '1 minute')",
          ["b".repeat(40)],
        );
        await migrator.query(
          "insert into run(id,job,trigger,git_sha,status,finished_at) values ($1,'transform','deploy',$2,'passed',now())",
          [run_id, seeded.gitSha],
        );
        await migrator.query(
          `insert into run_step(run_id,name,kind,started_at,wall_ms,status,detail)
          values ($1,'transform','dbt_build',now(),1,'passed','{}'),
            ($1,'orders','dbt_model',now(),123,'passed',
              '{"original_file_path":"transform/models/marts/orders.sql"}')`,
          [run_id],
        );
        return { run_id, git_sha: seeded.gitSha };
      },
      async prepareOpsJobs(threeRuns = false) {
        if (options.opsWarehouse !== "postgres" && !opsFilesystem) {
          opsFilesystem = await startLinuxOpsFilesystem(root);
          // A reader started before this reads the host's marts.
          sentinels?.end();
          sentinels = undefined;
        }
        await opsFixture(threeRuns ? "prepare_three" : "prepare");
        await migrator.query(
          "update catalog_node set attrs = attrs || $1::jsonb where id = $2",
          [
            JSON.stringify({ unique_id: "model.runner_fixture.stg_orders" }),
            seeded.id.martSales,
          ],
        );
      },
      async setOpsMartMode(run, mode) {
        if (!opsFilesystem)
          throw new Error("DuckDB jobs fixture was not prepared");
        await opsFixture("mart_mode", run, String(mode));
      },
      async setOpsCatalogCopy(run, present) {
        if (!opsFilesystem)
          throw new Error("DuckDB jobs fixture was not prepared");
        await opsFixture(present ? "reseal" : "unseal", run);
      },
      async opsQueueCount() {
        const result = await migrator.query<{ count: number }>(
          "select count(*)::int as count from job_request",
        );
        const row = result.rows[0];
        if (!row) throw new Error("Fixture count missing");
        return row.count;
      },
      async opsSentinel() {
        return z
          .array(z.string())
          .parse(JSON.parse(await (sentinels ??= startSentinels()).read()));
      },
      async waitForOpsJob(job) {
        const deadline = Date.now() + 15_000;
        while (Date.now() < deadline) {
          const pending = await migrator.query(
            "select id from job_request where job=$1 and taken_at is null",
            [job],
          );
          if (pending.rows.length) return;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        throw new Error("CLI did not enqueue the expected job");
      },
      async restrictOpsIdentity(identity) {
        const session = identities.get(identity)?.sessionId;
        if (!session) throw new Error("Fixture identity has no session");
        const result = await migrator.query<{ email: string }>(
          'select "user".email from "user" join session on session.user_id="user".id where session.id=$1',
          [session],
        );
        const rule = assignments.find(
          (rule) => rule.email === result.rows[0]?.email,
        );
        if (!rule) throw new Error("Fixture assignment is missing");
        rule.roles = ["ops_reader"];
        await migrator.query(
          "update access_assignment set roles=array['ops_reader'] where email=$1",
          [rule.email],
        );
      },
      async waitForOpsRead(id, identity) {
        const deadline = Date.now() + 15_000;
        while (Date.now() < deadline) {
          const result = await migrator.query(
            "select id from audit_event where resource_id=$1 and principal_id=(select user_id from session where id=$2) and action='read' and status='ok'",
            [id, identities.get(identity)?.sessionId],
          );
          if (result.rows.length) return;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        throw new Error("CLI did not poll the expected request");
      },
      async runOpsWorkerOnce(restore = false) {
        if (restore) {
          const projectName = deriveLocalDatabase(ROOT).project;
          const image = await prepareOpsRunnerImage();
          // The worker runs as uid 1001, and mkdtemp made the project 0700 for
          // the test user. Docker Desktop hides that; a Linux engine refuses
          // the read. The project holds only synthetic test files.
          await chmod(root, 0o755);
          const sandbox = restoreContainerId();
          const settings = {
            PROJECT_ROOT: "/project",
            DATABASE_URL: databasePeerUrl(databaseUrl("jobs_rw"), "postgres"),
            GIT_SHA: seeded.gitSha,
            BACKUP_DATABASE_URL: databasePeerUrl(
              opsRoleUrl("backup_reader"),
              "postgres",
            ),
            RESTORE_ADMIN_DATABASE_URL: databasePeerUrl(
              restoreAdminUrl(),
              "restore_sandbox",
            ),
            RESTORE_SANDBOX_URI: "file:///var/lib/postgresql",
            RESTORE_DISK_FLOOR_BYTES: "1073741824",
            RESTORE_DATA_CEILING_BYTES: "8589934592",
            RESTORE_DATABASE_URL: databasePeerUrl(
              opsRoleUrl("restore_owner"),
              "restore_sandbox",
            ),
          };
          const worker = spawn(
            "docker",
            [
              "run",
              "--rm",
              "-i",
              "--name",
              `${projectName}_ops_restore`,
              "--network",
              databaseNetwork(),
              "--volumes-from=" + sandbox + ":ro",
              "--group-add=999",
              "--read-only",
              "--cap-drop=ALL",
              "--security-opt=no-new-privileges",
              "--memory=320m",
              "--user=1001:1000",
              "--tmpfs=/tmp:size=32m,uid=1001,gid=1000,mode=0700",
              "--mount",
              `type=bind,source=${root},target=/project,readonly`,
              "--mount",
              `type=bind,source=${join(ROOT, "apps/api/test/cli/ops_jobs_fixture.py")},target=/fixture.py,readonly`,
              "--env=MB_TEST_OPS=1",
              "--entrypoint=/app/.venv/bin/python",
              image,
              "/fixture.py",
              "restore",
            ],
            { stdio: ["pipe", "ignore", "pipe"] },
          );
          worker.stdin.end(JSON.stringify(settings));
          await finished(worker);
          const latest = await migrator.query<{
            status: string;
            error: string | null;
          }>(
            "select status,error from run where job='restore_test' order by started_at desc,id desc limit 1",
          );
          if (latest.rows[0]?.status === "failed")
            throw new Error(
              `Worker outcome: ${latest.rows[0].error ?? "unspecified"}`,
            );
          return;
        }
        if (opsFilesystem) {
          await opsFixture("work");
        } else {
          const worker = spawn(
            join(ROOT, ".venv/bin/python"),
            [join(ROOT, "apps/api/test/cli/ops_worker.py")],
            {
              cwd: root,
              env: {
                ...childEnvironment(defaultIdentity, baseUrl),
                MB_TEST_OPS: "1",
                PROJECT_ROOT: root,
                DATABASE_URL: databaseUrl("jobs_rw"),
                GIT_SHA: seeded.gitSha,
                MARTS_URI: pathToFileURL(join(root, "marts")).href,
                BUILD_ARTIFACTS_URI: pathToFileURL(join(root, "artifacts"))
                  .href,
                ...warehouseEnvironment(),
              },
              stdio: ["ignore", "ignore", "pipe"],
            },
          );
          await finished(worker);
        }
        const latest = await migrator.query<{
          status: string;
          error: string | null;
        }>(
          "select status,error from run order by started_at desc,id desc limit 1",
        );
        if (latest.rows[0]?.status === "failed")
          throw new Error(
            `Worker outcome: ${latest.rows[0].error ?? "unspecified"}`,
          );
      },
      async deviceIdentity(role) {
        return deviceIdentity(role, SCOPE);
      },
      async run(argv, identity) {
        return launch(stack, argv, identity ?? defaultIdentity).done;
      },
      async pinClientAddress(identity, address) {
        if (!identities.has(identity))
          throw new Error("cannot pin an address for a foreign CLI identity");
        if (!/^10(?:\.(?:[0-9]{1,3})){3}$/.test(address))
          throw new Error("pinned CLI address must be a fixture IPv4 address");
        const stored = await credentialState(identity);
        const logins = record.safeParse(stored.logins);
        const login = logins.success
          ? storedCredentialShape.safeParse(logins.data[baseUrl])
          : null;
        if (login === null || !login.success)
          throw new Error("fixture device login is missing");
        for (const token of [login.data.access_token, login.data.refresh_token])
          pinnedCredentials.set(
            createHash("sha256").update(token).digest("base64url"),
            { address, identity },
          );
        pinnedRequests.set(identity, { tokenEndpoint: 0, resource: 0 });
        addresses.push(address);
      },
      pinnedRequestCounts(identity) {
        const counts = pinnedRequests.get(identity);
        if (counts === undefined)
          throw new Error("CLI identity has no pinned request counts");
        return { ...counts };
      },
      anfraRequestCount: () => anfraRequests.length,
      anfraRequestPaths: () => [...anfraRequests],
      async auditRows() {
        return (
          await migrator.query<Record<string, unknown>>(
            "select * from audit_event where principal_id = any($1) order by id",
            [principals],
          )
        ).rows;
      },
      async close() {
        try {
          await close();
        } finally {
          pinnedCredentials.clear();
          pinnedRequests.clear();
          states.delete(stack);
        }
      },
    };
    function warehouseEnvironment() {
      const warehouse = new URL(roleUrl("warehouse"));
      warehouse.pathname = "warehouse";
      return {
        WAREHOUSE_DATABASE_URL: warehouse.href,
        WAREHOUSE_READER_DATABASE_URL: warehouseReaderUrl(),
        WAREHOUSE_DIAGNOSTICS_DATABASE_URL: opsRoleUrl("warehouse_diagnostics"),
        // The worker's own login for sealing and pruning; no step receives it.
        WAREHOUSE_PUBLISHER_DATABASE_URL: opsRoleUrl("warehouse_publisher"),
        BENCHMARK_WAREHOUSE_DATABASE_URL: opsRoleUrl("benchmark_owner"),
      };
    }
    // The fixture prints only an exception type and frame names on this line.
    const FIXTURE_FAILURE = /^fixture_failure: [A-Za-z0-9_ :/<>.-]+$/;
    async function finished(worker: ChildProcess) {
      children.add(worker);
      let failure = "";
      // A line can arrive split across two chunks; keep the unfinished tail.
      let partial = "";
      await new Promise<void>((resolve, reject) => {
        worker.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
          const lines = (partial + chunk).split("\n");
          partial = lines.pop() ?? "";
          for (const line of lines)
            if (FIXTURE_FAILURE.test(line)) failure = line;
        });
        worker.once("error", () => {
          reject(new Error("Ops worker did not start"));
        });
        worker.once("close", (code, signal) => {
          children.delete(worker);
          if (FIXTURE_FAILURE.test(partial)) failure = partial;
          if (code === 0) resolve();
          else
            reject(
              new Error(
                `Ops worker failed with ${signal ?? `exit ${String(code)}`} ${failure}`,
              ),
            );
        });
      });
    }
    // Each check of the served marts is a read in one fixture process the
    // stack keeps, not a Python start of its own: about 3 seconds less a check.
    function startSentinels() {
      const worker = spawnFixture("sentinels", [], "1800s", true);
      const { stdin, stdout } = worker;
      if (!stdin || !stdout)
        throw new Error("Ops sentinel reader has no pipes");
      const lines = createInterface({ input: stdout })[Symbol.asyncIterator]();
      const stopped = finished(worker).then(() => {
        throw new Error("Ops sentinel reader stopped");
      });
      let last: Promise<unknown> = Promise.resolve();
      const reader = {
        read() {
          const next = last.then(async () => {
            stdin.write("sentinel\n");
            // Each read keeps the 180 seconds a check had as its own process.
            let timer: NodeJS.Timeout | undefined;
            const expired = new Promise<never>((_, reject) => {
              timer = setTimeout(() => {
                // The next read starts a fresh reader, not this one's exit.
                if (sentinels === reader) sentinels = undefined;
                worker.kill();
                reject(new Error("Ops sentinel read took over 180 seconds"));
              }, 180_000);
            });
            try {
              const line = await Promise.race([lines.next(), stopped, expired]);
              // Output ends before the process closes; its exit has the reason.
              if (line.done) return await stopped;
              return line.value;
            } finally {
              clearTimeout(timer);
            }
          });
          last = next.catch(() => undefined);
          return next;
        },
        end() {
          stdin.end();
        },
      };
      // A stopped reader is replaced at the next read, as each check once
      // started its own process.
      stopped.catch(() => {
        if (sentinels === reader) sentinels = undefined;
      });
      return reader;
    }
    async function opsFixture(
      action: string,
      ...arguments_: string[]
    ): Promise<string> {
      const worker = spawnFixture(action, arguments_, "180s", false);
      let output = "";
      worker.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
        output += chunk;
      });
      await finished(worker);
      return output.trim();
    }
    // A fixture process; a serving one keeps stdin open after its settings.
    function spawnFixture(
      action: string,
      arguments_: string[],
      timeout: string,
      serving: boolean,
    ): ChildProcess {
      const python = "/app/.venv/bin/python3";
      const worker = opsFilesystem
        ? spawn(
            "docker",
            [
              "exec",
              "--interactive",
              "--user=0:0",
              "--env=MB_TEST_OPS=1",
              "--env=MARTS_URI=file:///data/marts",
              opsFilesystem.container,
              python,
              "-I",
              "-m",
              "metrics_book_runner.identity",
              "/usr/bin/timeout",
              "--kill-after=10s",
              timeout,
              python,
              "-I",
              "/project/apps/api/test/cli/ops_jobs_fixture.py",
              "linux",
              action,
              ...arguments_,
            ],
            { stdio: ["pipe", "pipe", "pipe"] },
          )
        : spawn(
            join(ROOT, ".venv/bin/python"),
            [join(ROOT, "apps/api/test/cli/ops_jobs_fixture.py"), action],
            {
              cwd: root,
              env: {
                ...childEnvironment(defaultIdentity, baseUrl),
                ...warehouseEnvironment(),
                MB_TEST_OPS: "1",
                PROJECT_ROOT: root,
                DATABASE_URL: databaseUrl("jobs_rw"),
                GIT_SHA: seeded.gitSha,
                MARTS_URI: pathToFileURL(join(root, "marts")).href,
                BUILD_ARTIFACTS_URI: pathToFileURL(join(root, "artifacts"))
                  .href,
              },
              stdio: [serving ? "pipe" : "ignore", "pipe", "pipe"],
            },
          );
      if (opsFilesystem) {
        const settings = JSON.stringify({
          DATABASE_URL: databasePeerUrl(databaseUrl("jobs_rw"), "postgres"),
          GIT_SHA: seeded.gitSha,
          ANFRA_CONFIG_URI: "file:///tmp/ops-anfra",
          BUILD_ARTIFACTS_URI: "file:///data/build/artifacts",
          ...Object.fromEntries(
            Object.entries(warehouseEnvironment()).map(([name, value]) => [
              name,
              databasePeerUrl(value, "postgres"),
            ]),
          ),
        });
        // The settings are one line; a serving fixture reads requests after it.
        if (serving) worker.stdin?.write(`${settings}\n`);
        else worker.stdin?.end(settings);
      }
      return worker;
    }
    async function deviceIdentity(
      role: CliRole | readonly string[],
      scope: string,
    ): Promise<CliIdentity> {
      const write = scope.split(" ").includes("ops:write");
      const identity = write ? await deviceIdentity(role, SCOPE) : await home();
      const grant = await json(
        await send(
          "/api/auth/device/code",
          form({
            client_id: "mb-cli",
            scope,
            resource: `${baseUrl}/api/v1`,
          }),
        ),
      );
      const person = await approve(
        state,
        baseUrl,
        role,
        textField(grant, "user_code"),
        identities.get(identity)?.person,
      );
      identities.set(identity, { sessionId: person.sessionId, person });
      const response = await send(
        "/api/auth/oauth2/token",
        form({
          client_id: "mb-cli",
          resource: `${baseUrl}/api/v1`,
          grant_type: DEVICE_GRANT,
          device_code: textField(grant, "device_code"),
        }),
      );
      if (write) await storeWriteTokens(stack, identity, response);
      else await storeTokens(stack, identity, response);
      return identity;
    }
    states.set(stack, state);
    return stack;
  } catch (error) {
    await close();
    throw error;
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("fixture JSON is malformed");
  }
}
export async function credentialState(
  identity: CliIdentity,
): Promise<Record<string, unknown>> {
  const parsed = record.safeParse(
    parseJson(
      await readFile(
        join(identity.home, ".config/mb/credentials.json"),
        "utf8",
      ),
    ),
  );
  if (!parsed.success) throw new Error("fixture credentials are malformed");
  return parsed.data;
}
export async function expireApprovingSession(
  stack: CliStack,
  identity: CliIdentity,
): Promise<void> {
  const state = stateOf(stack);
  const owned = state.identities.get(identity);
  if (owned?.sessionId === undefined)
    throw new Error("identity has no fixture-owned session");
  await state.migrator.query(
    "update session set expires_at = now() - interval '1 minute' where id = $1",
    [owned.sessionId],
  );
}
export async function revokeIdentityKey(
  stack: CliStack,
  identity: CliIdentity,
): Promise<void> {
  const state = stateOf(stack);
  const owned = state.identities.get(identity);
  if (owned?.keyId === undefined)
    throw new Error("identity has no fixture-owned API key");
  await state.migrator.query(
    "update service_account_api_key set revoked_at = now() where id = $1 and account = $2",
    [owned.keyId, owned.account],
  );
}
export async function withAuditBlocked<T>(
  stack: CliStack,
  run: () => Promise<T>,
): Promise<T> {
  const connection = await stateOf(stack).migrator.connect();
  try {
    await connection.query("begin");
    await connection.query("lock table audit_event in access exclusive mode");
    return await run();
  } finally {
    try {
      await connection.query("rollback");
    } finally {
      connection.release();
    }
  }
}
export async function approveLogin(
  stack: CliStack,
  role: CliRole,
  argv: readonly string[],
  existing?: CliIdentity,
): Promise<CliRun> {
  const state = stateOf(stack);
  const identity = existing ?? (await state.home());
  let announced = false;
  const { promise: code, resolve: resolveCode } =
    Promise.withResolvers<string>();
  const running = launch(stack, argv, identity, (stderr) => {
    const announcement = stderr
      .replace(/\x1b\[[0-9;]*m/g, "")
      .split("\n")
      .filter((line) => /code/i.test(line))
      .map((line) => line.replace(/https?:\/\/\S+/g, ""))
      .join("\n");
    const match =
      /\b([BCDFGHJKLMNPQRSTVWXZ]{4}-?[BCDFGHJKLMNPQRSTVWXZ]{4})\b/.exec(
        announcement,
      );
    if (!announced && match?.[1] !== undefined) {
      announced = true;
      resolveCode(match[1]);
    }
  });
  const timer = setTimeout(() => running.child.kill(), 30_000);
  try {
    const publicCode = await Promise.race([
      code,
      running.done.then(() => {
        throw new Error("login ended without a code announcement");
      }),
    ]);
    const owned = [...state.identities.entries()].find(
      ([candidate]) => candidate.home === identity.home,
    )?.[1];
    const person = await approve(
      state,
      stack.baseUrl,
      role,
      publicCode,
      owned?.person,
    );
    state.identities.set(identity, { sessionId: person.sessionId, person });
    return await running.done;
  } finally {
    clearTimeout(timer);
    if (running.child.exitCode === null) {
      running.child.kill();
      await running.done;
    }
  }
}
export async function oauthIdentity(
  stack: CliStack,
  role: CliRole,
  resource = `${stack.baseUrl}/api/mcp`,
  scope = SCOPE,
): Promise<{ identity: CliIdentity; connectionId: string }> {
  const state = stateOf(stack);
  const person = await state.signIn(role);
  const redirect = `${stack.baseUrl}/unused-${randomUUID()}`;
  const registered = await json(
    await state.send(
      "/api/auth/oauth2/register",
      postJson({
        client_name: "CLI fixture OAuth",
        application_type: "native",
        redirect_uris: [redirect],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      }),
    ),
    201,
  );
  const client = textField(registered, "client_id");
  state.clients.push(client);
  // Public registration links MCP only; an explicit fixture resource needs its own link.
  if (resource !== `${stack.baseUrl}/api/mcp`)
    await state.migrator.query(
      "insert into oauth_client_resource (id, client_id, resource_id, created_at) values ($1, $2, $3, now())",
      [randomUUID(), client, resource],
    );
  const verifier = randomBytes(32).toString("base64url");
  const query = new URLSearchParams({
    response_type: "code",
    client_id: client,
    redirect_uri: redirect,
    scope,
    resource,
    state: randomUUID(),
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
  });
  const authorized = await state.send(
    `/api/auth/oauth2/authorize?${query.toString()}`,
    { headers: { cookie: person.cookie } },
  );
  // Node fetch identifies itself as a fetch request, so Better Auth returns
  // the same signed consent URL as JSON instead of a browser redirect.
  const consent = new URL(
    textField(await json(authorized), "url"),
    stack.baseUrl,
  );
  if (consent.origin !== stack.baseUrl || consent.pathname !== "/consent")
    throw new Error("fixture authorization did not request consent");
  const page = await state.send(consent.pathname + consent.search, {
    headers: { cookie: person.cookie },
  });
  if (page.status !== 200) throw new Error("fixture consent page refused");
  const allowed = await state.send(
    "/consent",
    form(
      { decision: "allow", oauth_query: consent.search.slice(1) },
      person.cookie,
      stack.baseUrl,
    ),
  );
  const back = new URL(allowed.headers.get("location") ?? "", stack.baseUrl);
  const code = back.searchParams.get("code");
  if (allowed.status !== 303 || code === null)
    throw new Error("fixture consent made no authorization code");
  const identity = await state.home();
  state.identities.set(identity, { sessionId: person.sessionId });
  await storeTokens(
    stack,
    identity,
    await state.send(
      "/api/auth/oauth2/token",
      form({
        grant_type: "authorization_code",
        client_id: client,
        redirect_uri: redirect,
        code,
        code_verifier: verifier,
        resource,
      }),
    ),
  );
  const { rows } = await state.migrator.query<{ id: string }>(
    "select id from oauth_consent where user_id = $1 and client_id = $2",
    [person.userId, client],
  );
  if (rows[0] === undefined) throw new Error("fixture consent row is missing");
  return { identity, connectionId: `consent_${rows[0].id}` };
}

export { launch, approveDecision as approve };

async function approveDecision(
  stack: CliStack,
  role: CliRole,
  code: string,
  decision: "approve" | "deny" = "approve",
  identity?: CliIdentity,
) {
  const state = stateOf(stack);
  const existing =
    identity === undefined ? undefined : state.identities.get(identity)?.person;
  if (identity !== undefined && existing === undefined)
    throw new Error("Fixture approver has no existing browser session");
  if (decision === "approve")
    return approve(state, stack.baseUrl, role, code, existing);
  state.codes.push(code.replaceAll("-", "").toUpperCase());
  const person = existing ?? (await state.signIn(role));
  const steps: Record<string, string>[] = [
    { user_code: code },
    { user_code: code, decision },
  ];
  for (const fields of steps) {
    const response = await state.send(
      "/device",
      form(fields, person.cookie, stack.baseUrl),
    );
    if (response.status !== 200)
      throw new Error("fixture device denial refused");
  }
  return person;
}

export async function keyPair(stack: CliStack) {
  const identity = await stack.apiKey("viewer");
  const pair = await generateKeyPair("EdDSA", { extractable: true });
  const kid = randomBytes(12).toString("hex");
  const publicJwk = { ...(await exportJWK(pair.publicKey)), kid, alg: "EdDSA" };
  const privateJwk = {
    ...(await exportJWK(pair.privateKey)),
    kid,
    alg: "EdDSA",
  };
  const path = join(identity.home, "private.json");
  await writeFile(path, JSON.stringify(privateJwk), { mode: 0o600 });
  await stateOf(stack).migrator.query(
    "insert into service_account_key (client_id, kid, slot, public_jwk, created_by) values ($1, $2, 1, $3, 'synthetic')",
    [`sa:${String(identity.account)}`, kid, publicJwk],
  );
  identity.environment = {
    MB_CLIENT_ID: `sa:${String(identity.account)}`,
    MB_PRIVATE_KEY_FILE: path,
  };
  return identity;
}

export async function expireLocal(stack: CliStack, identity: CliIdentity) {
  const state = await credentialState(identity);
  const logins = record.safeParse(state.logins);
  if (!logins.success) throw new Error("fixture device store is incomplete");
  const login = record.safeParse(logins.data[stack.baseUrl]);
  if (!login.success) throw new Error("fixture device login missing");
  await writeFile(
    join(identity.home, ".config/mb/credentials.json"),
    JSON.stringify({
      ...state,
      logins: {
        ...logins.data,
        [stack.baseUrl]: { ...login.data, expires_at: 0 },
      },
    }),
  );
}

export async function withOpsPoolHeld<T>(
  stack: CliStack,
  work: () => Promise<T>,
): Promise<T> {
  return withPoolHeld(stateOf(stack).opsPool, work);
}
export async function withOpsJobReadsHeld<T>(
  stack: CliStack,
  work: () => Promise<T>,
): Promise<T> {
  return withPoolHeld(stateOf(stack).opsJobReadPool, work);
}
async function withPoolHeld<T>(
  pool: pg.Pool,
  work: () => Promise<T>,
  count = pool.options.max,
): Promise<T> {
  const clients: pg.PoolClient[] = [];
  try {
    for (let index = 0; index < count; index++)
      clients.push(await pool.connect());
    return await work();
  } finally {
    for (const client of clients) client.release();
  }
}

export function deviceReview(stack: CliStack): string {
  const page = stateOf(stack).deviceReviews.at(-1);
  if (page === undefined) throw new Error("No device approval page was served");
  return page;
}
export function requestDeviceScope(stack: CliStack, scope: string) {
  return stateOf(stack).send(
    "/api/auth/device/code",
    form({ client_id: "mb-cli", resource: `${stack.baseUrl}/api/v1`, scope }),
  );
}
export async function refreshIdentity(
  stack: CliStack,
  identity: CliIdentity,
  scope: string,
) {
  const parsed = z
    .object({
      logins: z.record(
        z.string(),
        z.object({ access_token: z.string(), refresh_token: z.string() }),
      ),
    })
    .parse(await credentialState(identity));
  const login = parsed.logins[stack.baseUrl];
  if (!login) throw new Error("Fixture login has no refresh grant");
  const claims = z
    .object({ azp: z.string(), aud: z.string() })
    .parse(decodeJwt(login.access_token));
  return stateOf(stack).send(
    "/api/auth/oauth2/token",
    form({
      client_id: claims.azp,
      resource: claims.aud,
      grant_type: "refresh_token",
      refresh_token: login.refresh_token,
      scope,
    }),
  );
}
export async function exhaustOpsAllowance(
  stack: CliStack,
  identity: CliIdentity | string,
  count = OPS_REQUEST_RATE_LIMIT.limit,
) {
  let principal = identity;
  if (typeof principal !== "string") {
    const parsed = z
      .object({
        logins: z.record(z.string(), z.object({ access_token: z.string() })),
      })
      .parse(await credentialState(principal));
    const login = parsed.logins[stack.baseUrl];
    if (!login) throw new Error("Fixture login is missing");
    principal = z
      .object({ sub: z.string() })
      .parse(decodeJwt(login.access_token)).sub;
  }
  const { migrator } = stateOf(stack);
  const { limit, windowSeconds } = OPS_REQUEST_RATE_LIMIT;
  if (count < limit) {
    // The allowance counts per minute of the database clock. A caller that
    // leaves requests unspent sends them next, so start it with time to spare.
    // pg_sleep would outlast the migrator pool's five second statement_timeout.
    const left = z.coerce
      .number()
      .parse(
        (
          await migrator.query<{ left_in: string }>(
            "select $1::int - extract(epoch from clock_timestamp())::numeric % $1::int as left_in",
            [windowSeconds],
          )
        ).rows[0]?.left_in,
      );
    if (left < 20)
      await new Promise((resolve) => setTimeout(resolve, left * 1000 + 100));
  }
  // The next minute is fully spent, so a rollover never returns a request.
  await migrator.query(
    "insert into query_rate(principal_kind,principal_id,window_start,count,bucket) select 'person',$1,to_timestamp(floor(extract(epoch from now())/$4::int)*$4::int)+window_offset*make_interval(secs => $4::int),case window_offset when 0 then $2::int else $3::int end,'ops_request' from unnest(array[0,1]) as window_offset on conflict (bucket,principal_kind,principal_id,window_start) do update set count=excluded.count",
    [principal, count, limit, windowSeconds],
  );
}
export async function markLegacyWriteGrant(
  stack: CliStack,
  identity: CliIdentity,
) {
  const parsed = z
    .object({
      logins: z.record(z.string(), z.object({ refresh_token: z.string() })),
    })
    .parse(await credentialState(identity));
  const login = parsed.logins[stack.baseUrl];
  if (!login) throw new Error("Fixture refresh grant is missing");
  await stateOf(stack).migrator.query(
    "update oauth_refresh_token set scopes=array_append(scopes,'ops:write') where token=$1",
    [createHash("sha256").update(login.refresh_token).digest("base64url")],
  );
}

export async function withOpsPoolsHeld<T>(
  stack: CliStack,
  work: () => Promise<T>,
): Promise<T> {
  const hold = (index: number): Promise<T> => {
    const pool = stateOf(stack).opsPools[index];
    return pool ? withPoolHeld(pool, () => hold(index + 1)) : work();
  };
  return hold(0);
}
export function apiKeyPool(stack: CliStack): pg.Pool {
  return stateOf(stack).apiKeyPool;
}
export async function withApiKeyPoolHeld<T>(
  stack: CliStack,
  work: () => Promise<T>,
  count?: number,
): Promise<T> {
  return withPoolHeld(stateOf(stack).apiKeyPool, work, count);
}

export async function opsBrowserSession(stack: CliStack) {
  const person = await stateOf(stack).signIn("admin");
  return {
    userId: person.userId,
    headers: {
      cookie: person.cookie,
      origin: stack.baseUrl,
      "content-type": "application/json",
    },
  };
}
export async function withOpsTableLocked<T>(
  stack: CliStack,
  table: "run" | "run_step",
  work: () => Promise<T>,
): Promise<T> {
  const db = await stateOf(stack).migrator.connect();
  try {
    await db.query("begin");
    await db.query(
      table === "run"
        ? "lock table run in access exclusive mode"
        : "lock table run_step in access exclusive mode",
    );
    return await work();
  } finally {
    try {
      await db.query("rollback");
    } finally {
      db.release();
    }
  }
}
export async function opsTableLocks(
  stack: CliStack,
  table: "run" | "run_step",
) {
  const connectionString = stateOf(stack).migrator.options.connectionString;
  if (!connectionString) throw new Error("No isolated database URL");
  const url = new URL(superuserUrl());
  url.pathname = new URL(connectionString).pathname;
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  try {
    return (
      await db.query<{ mode: string; insert: boolean }>(
        "select lock.mode,activity.query like 'insert into job_request%' as insert from pg_locks lock join pg_stat_activity activity on activity.pid=lock.pid where activity.datname=current_database() and lock.relation=to_regclass($1) and not lock.granted",
        [table],
      )
    ).rows;
  } finally {
    await db.end();
  }
}

async function storeWriteTokens(
  stack: CliStack,
  identity: CliIdentity,
  response: Response,
) {
  const parsed = z
    .object({
      access_token: z.string(),
      expires_in: z.number().int().positive().max(3600),
      scope: z.literal("metrics:read ops:write"),
      refresh_token: z.never().optional(),
    })
    .safeParse(await json(response));
  if (!parsed.success)
    throw new Error("Fixture write grant was refreshable or incomplete");
  const token = parsed.data;
  await writeFile(
    join(identity.home, ".config/mb/ops-write.json"),
    JSON.stringify({
      [stack.baseUrl]: {
        access_token: token.access_token,
        expires_at: Math.floor(Date.now() / 1000) + token.expires_in,
        scope: token.scope,
      },
    }),
    { mode: 0o600 },
  );
}

export async function opsWriteState(
  identity: CliIdentity,
): Promise<Record<string, unknown> | null> {
  try {
    return record.parse(
      parseJson(
        await readFile(
          join(identity.home, ".config/mb/ops-write.json"),
          "utf8",
        ),
      ),
    );
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return null;
    throw error;
  }
}

export async function opsWriteHeaders(stack: CliStack, identity: CliIdentity) {
  if (identity.environment.MB_API_KEY)
    return { authorization: `Bearer ${identity.environment.MB_API_KEY}` };
  const state = await opsWriteState(identity);
  const parsed = z
    .object({ access_token: z.string() })
    .safeParse(state?.[stack.baseUrl]);
  if (!parsed.success) throw new Error("Fixture write grant missing");
  return { authorization: `Bearer ${parsed.data.access_token}` };
}

export async function expireOpsWrite(stack: CliStack, identity: CliIdentity) {
  const state = await opsWriteState(identity);
  const parsed = record.safeParse(state?.[stack.baseUrl]);
  if (!state || !parsed.success) throw new Error("Fixture write grant missing");
  await writeFile(
    join(identity.home, ".config/mb/ops-write.json"),
    JSON.stringify({
      ...state,
      [stack.baseUrl]: { ...parsed.data, expires_at: 0 },
    }),
    { mode: 0o600 },
  );
}

export const rollbackProbe: {
  beforePost?: () => Promise<void>;
  dropReply?: boolean;
} = {};
export const curationProbe: typeof rollbackProbe = {};
export function opsTestQuery(
  stack: CliStack,
  statement: string,
  values?: unknown[],
) {
  return stateOf(stack).migrator.query(statement, values);
}
export async function holdOpsFailure(
  stack: CliStack,
  failure: "run" | "audit" | "api_key",
) {
  if (failure === "api_key") {
    const pool = stateOf(stack).apiKeyPool;
    const clients: pg.PoolClient[] = [];
    for (let index = 0; index < pool.options.max; index++)
      clients.push(await pool.connect());
    return () => {
      for (const client of clients) client.release();
      return Promise.resolve();
    };
  }
  const db = await stateOf(stack).migrator.connect();
  await db.query("begin");
  await db.query(
    failure === "run"
      ? "lock table run in access exclusive mode"
      : "lock table audit_event in access exclusive mode",
  );
  return async () => {
    try {
      await db.query("rollback");
    } finally {
      db.release();
    }
  };
}

export async function localAccessIdentity(
  stack: CliStack,
  options: {
    /** The operator project's stack.yml declares password sign-in. */
    password?: boolean;
  } = {},
): Promise<CliIdentity> {
  const state = stateOf(stack);
  const identity = await state.home();
  const project = join(state.projectRoot, "operator_project");
  const initialized = await stack.run(
    ["init", project, "--name", "access_cli", "--json"],
    identity,
  );
  if (initialized.exitCode !== 0)
    throw new Error("Local CLI fixture project initialization failed");
  if (options.password === true) {
    const file = join(project, "stack.yml");
    const declared = (await readFile(file, "utf8")).replace(
      /^  providers: \[\]$/m,
      "  providers: [password]",
    );
    if (!declared.includes("providers: [password]"))
      throw new Error("The fixture project's stack.yml has no providers list");
    await writeFile(file, declared);
  }
  const connection = state.migrator.options.connectionString;
  if (typeof connection !== "string")
    throw new Error("Local CLI fixture lacks its migrator connection");
  identity.environment = {
    PROJECT_ROOT: project,
    MIGRATOR_DATABASE_URL: connection,
  };
  return identity;
}

export async function accessWriteIdentity(
  stack: CliStack,
  role: CliRole = "admin",
) {
  const identity = await stack.deviceIdentity(role);
  const login = await approveLogin(
    stack,
    role,
    ["login", "--scopes", "access:write", "--json"],
    identity,
  );
  if (login.exitCode !== 0) throw new Error("Fixture write login was refused");
  return identity;
}
