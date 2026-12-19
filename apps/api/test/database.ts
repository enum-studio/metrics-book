import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { z } from "zod";
import { migrateDatabase } from "../src/db/migrate.js";

/*
 * One test Postgres per checkout.
 *
 * Several agents work this repository at once, each in its own worktree, each
 * running the api tests against a real Postgres. Sharing one server, they
 * would write into each other's runs and the damage would show up as flaky
 * tests rather than as a clash. So the port and the compose project name are
 * derived from a hash of the checkout's path: same checkout, same values,
 * every time, with nothing to pick and no file to write.
 *
 * Within a checkout the stack is shared: the api suite, the CLI suite's
 * harnesses and the report-preview fixtures call startDatabase() at the same
 * time. A file lock serializes starting the stack and migrating it, and both
 * are skipped once the stack is up and its template matches the current
 * migrations. No consumer stops the stack; `pnpm db:test:down` does, by hand.
 *
 * Serial files use metrics_book as in production. Parallel files clone the
 * migrated template into their pool slot before importing the test module.
 * A file that restarts or pauses Postgres or Cerbos, or needs a fresh server,
 * gets a server of its own (useOwnServer), named with its worker.
 *
 * DATABASE_URL overrides the whole derivation: it is the api_rw URL of a
 * server this repository does not start, and every other role's password then
 * comes from the variable the init script reads (MIGRATOR_PASSWORD and so on).
 */

export const ROLES = [
  "migrator",
  "api_rw",
  "audit_writer",
  "jobs_rw",
  "warehouse",
] as const;
export type Role = (typeof ROLES)[number];

export type OpsRole =
  | "warehouse_diagnostics"
  | "warehouse_publisher"
  | "benchmark_owner"
  | "restore_owner"
  | "backup_reader"
  | "postgres_exporter";

const OPS_DATABASES: Record<OpsRole, string> = {
  warehouse_diagnostics: "warehouse",
  warehouse_publisher: "warehouse",
  benchmark_owner: "warehouse_benchmark",
  restore_owner: "restore_sandbox",
  backup_reader: "metrics_book",
  postgres_exporter: "metrics_book",
};

/** The passwords test/compose.yml hands the init script. */
const COMPOSE_PASSWORDS: Record<Role, string> = {
  migrator: "migrator_test",
  api_rw: "api_rw_test",
  audit_writer: "audit_writer_test",
  jobs_rw: "jobs_rw_test",
  warehouse: "warehouse_test",
};

export const SYNC_WORKER_PASSWORD = "sync_worker_test";

const CHECKOUT_ROOT = fileURLToPath(
  new URL("../../../", import.meta.url),
).replace(/\/$/, "");
const COMPOSE_FILE = fileURLToPath(new URL("./compose.yml", import.meta.url));
const STATE = join(CHECKOUT_ROOT, ".metrics_book/state");
const MIGRATIONS = fileURLToPath(new URL("../drizzle/", import.meta.url));

export type LocalDatabase = {
  port: number;
  cerbosPort: number;
  exporterPort: number;
  project: string;
  subnet: string;
};

// Three blocks from 10000 to 32499: above the well-known ports and below the
// ones a system hands to any socket that asks, from 32768 on Linux and 49152 on
// macOS. A fixed port up there is now and then taken when Docker wants it.
const PORT_SLOTS = 7500;

export function deriveLocalDatabase(
  checkoutRoot: string,
  server?: string,
): LocalDatabase {
  const digest = createHash("sha256")
    .update(server === undefined ? checkoutRoot : `${checkoutRoot}#${server}`)
    .digest("hex");
  const slug = basename(checkoutRoot)
    .replace(/[^a-z0-9]+/gi, "_")
    .toLowerCase();
  const slot = parseInt(digest.slice(0, 8), 16) % PORT_SLOTS;
  return {
    exporterPort: 10_000 + slot,
    port: 10_000 + PORT_SLOTS + slot,
    cerbosPort: 10_000 + 2 * PORT_SLOTS + slot,
    // Each port slot owns a /24 for the database and concurrent test workers.
    subnet: [10, 128 + Math.floor(slot / 256), slot % 256, "0/24"].join("."),
    project: `mb_api_test_${slug.slice(0, 24)}_${digest.slice(0, 8)}${server === undefined ? "" : `_${server}`}`,
  };
}

// A child process inherits its parent's own server through MB_API_TEST_SERVER.
let server = process.env.MB_API_TEST_SERVER;
let local = deriveLocalDatabase(CHECKOUT_ROOT, server);
const OWN_SERVICES = ["postgres", "postgres_exporter", "cerbos"];
const SHARED_SERVICES = [...OWN_SERVICES, "restore_sandbox"];

/**
 * Points this module at a server of this file's own, named with its worker,
 * or back at the shared stack. Only the file that made the server stops it.
 */
export function useOwnServer(purpose: string | undefined): void {
  server = purpose === undefined ? undefined : ownServerName(purpose);
  local = deriveLocalDatabase(CHECKOUT_ROOT, server);
  publishedCerbos = undefined;
}

/** The name a child process needs in MB_API_TEST_SERVER to use that server. */
export function ownServerName(purpose: string): string {
  if (!/^[a-z]+$/.test(purpose)) throw new Error("Invalid own server purpose");
  return `${purpose}_${process.env.VITEST_POOL_ID ?? "main"}`;
}

export function composeProject(): string {
  return local.project;
}

// Reproducible throwaway credentials let separate Vitest processes reuse only
// their checkout's server, without storing or printing connection URLs.
const OPS_PASSWORDS = Object.fromEntries(
  Object.keys(OPS_DATABASES).map((role) => [
    `${role.toUpperCase()}_PASSWORD`,
    createHash("sha256").update(`${CHECKOUT_ROOT}:${role}`).digest("hex"),
  ]),
);

export function opsRoleUrl(role: OpsRole): string {
  const variable = `${role.toUpperCase()}_PASSWORD`;
  const override = process.env.DATABASE_URL;
  const password = override ? process.env[variable] : OPS_PASSWORDS[variable];
  if (!password) throw new Error(`${variable} must be set with DATABASE_URL`);
  const url = new URL(roleUrl("api_rw"));
  url.username = role;
  url.password = password;
  url.pathname = OPS_DATABASES[role];
  if (role === "restore_owner") {
    if (process.env.RESTORE_DATABASE_URL)
      return process.env.RESTORE_DATABASE_URL;
    const port = compose("pipe", "port", "restore_sandbox", "5432")
      .trim()
      .split(":")
      .at(-1);
    if (!port) throw new Error("Sandbox port is missing");
    url.port = port;
  }
  return url.href;
}

function baseRoleUrl(role: Role): string {
  const override = process.env.DATABASE_URL;
  if (override === undefined || override === "") {
    return `postgresql://${role}:${COMPOSE_PASSWORDS[role]}@127.0.0.1:${String(local.port)}/metrics_book`;
  }
  if (role === "api_rw") return override;
  const passwordVariable = `${role.toUpperCase()}_PASSWORD`;
  const password = process.env[passwordVariable];
  if (password === undefined || password === "") {
    throw new Error(`DATABASE_URL is set, so ${passwordVariable} must be too`);
  }
  const url = new URL(override);
  url.username = role;
  url.password = password;
  return url.href;
}

let isolatedDatabase: string | undefined;

/**
 * A test audit pool keeps production's statement deadline, so a slow write on
 * a loaded machine is not refused. Tests that block audit by locking
 * audit_event see the write fail after this lock wait (55P03), through the
 * same AuditUnavailable refusal a stalled write gets.
 */
export function withLockWait(url: string, ms: number): string {
  const waiting = new URL(url);
  waiting.searchParams.set("options", `-c lock_timeout=${String(ms)}`);
  return waiting.href;
}

export function roleUrl(role: Role): string {
  const url = new URL(baseRoleUrl(role));
  if (process.env.MB_WEB_DATABASE_URL)
    url.pathname = new URL(process.env.MB_WEB_DATABASE_URL).pathname;
  else if (isolatedDatabase) url.pathname = isolatedDatabase;
  else if (process.env.MB_API_PARALLEL && server === undefined)
    url.pathname = workerDatabaseName();
  return url.href;
}

function databaseIdentifier(client: pg.Client, name: string): string {
  if (!/^[a-z0-9_]{1,63}$/.test(name))
    throw new Error("Invalid test database name");
  return client.escapeIdentifier(name);
}

type Isolated = "ops_work" | "ops_budgets" | "check_ui" | "report_previews";

/** The database isolateDatabase(name) makes for this process. */
export function isolatedName(name: Isolated): string {
  return `${name}_${process.env.PYTEST_XDIST_WORKER ?? "main"}_${String(process.pid)}`;
}

// The frozen template holds no sync grants, so cluster role-removal probes can
// drop the result writer while CLI clones exist. Worker and isolated databases
// get them back, as a migrated database has them.
export const SYNC_RESULT_GRANTS =
  "grant usage on schema public to sync_result_writer; grant execute on function public.sync_result(uuid,text,integer,integer,integer) to sync_result_writer";

/**
 * Independent harnesses need an empty database even after an interrupted run.
 * Each process gets its own, named with its pid, since the runner's and the
 * CLI's harnesses run at once against this checkout's stack. A database left
 * by a process that has exited is dropped here.
 */
export async function isolateDatabase(name: Isolated): Promise<void> {
  // setupFiles already rebuilt this file's exclusive slot from the template.
  if (process.env.MB_API_PARALLEL) return;
  await prepareDatabase();
  const own = isolatedName(name);
  const admin = new pg.Client({ connectionString: superuserUrl() });
  const database = databaseIdentifier(admin, own);
  await admin.connect();
  try {
    const { rows } = await admin.query<{ datname: string }>(
      "select datname from pg_database where datname ~ $1",
      [`^${name}_(main|gw[0-9]+)_[0-9]+$`],
    );
    for (const { datname } of rows)
      if (datname === own || !processAlive(Number(datname.split("_").at(-1))))
        await admin.query(
          `drop database if exists ${databaseIdentifier(admin, datname)} with (force)`,
        );
    await admin.query(
      `create database ${database} template ${databaseIdentifier(admin, TEMPLATE)} owner migrator allow_connections false`,
    );
    await admin.query(`revoke all on database ${database} from public`);
    await admin.query(`revoke all on database ${database} from backup_reader`);
    await admin.query(
      `grant connect on database ${database} to api_rw, audit_writer, jobs_rw`,
    );
    await admin.query(`alter database ${database} allow_connections true`);
  } finally {
    await admin.end();
  }
  const url = new URL(superuserUrl());
  url.pathname = own;
  const grants = new pg.Client({ connectionString: url.href });
  await grants.connect();
  try {
    await grants.query(SYNC_RESULT_GRANTS);
  } finally {
    await grants.end();
  }
  isolatedDatabase = own;
}

export function superuserUrl(): string {
  const url = new URL(roleUrl("migrator"));
  url.username = "postgres";
  const password = process.env.DATABASE_URL
    ? process.env.POSTGRES_PASSWORD
    : "postgres_test";
  if (!password)
    throw new Error("POSTGRES_PASSWORD must be set with DATABASE_URL");
  url.password = password;
  return url.href;
}

export async function removeIsolatedDatabase(): Promise<void> {
  if (!isolatedDatabase) return;
  const url = new URL(superuserUrl());
  url.pathname = "metrics_book";
  const admin = new pg.Client({ connectionString: url.href });
  await admin.connect();
  try {
    await admin.query(
      `drop database ${databaseIdentifier(admin, isolatedDatabase)} with (force)`,
    );
    isolatedDatabase = undefined;
  } finally {
    await admin.end();
  }
}

export function warehouseReaderUrl(): string {
  const url = new URL(roleUrl("warehouse"));
  url.pathname = "warehouse";
  url.username = "warehouse_reader";
  const password = process.env.DATABASE_URL
    ? process.env.WAREHOUSE_READER_PASSWORD
    : "warehouse_reader_test";
  if (!password)
    throw new Error("WAREHOUSE_READER_PASSWORD must be set with DATABASE_URL");
  url.password = password;
  return url.href;
}

/** vitest.config.ts sets it from --maxWorkers; any other consumer is one worker. */
function workerCount(): number {
  const workers = Number(process.env.MB_API_WORKERS ?? "1");
  if (!Number.isInteger(workers) || workers < 1)
    throw new Error("MB_API_WORKERS must be a positive whole number");
  return workers;
}

function workerSlot(): string {
  const slot = Number(process.env.VITEST_POOL_ID);
  if (!Number.isInteger(slot) || slot < 1 || slot > workerCount())
    throw new Error(
      `Invalid Vitest pool slot: expected 1 to ${String(workerCount())}`,
    );
  return String(slot);
}

function runDatabasePrefix(runId = process.env.MB_API_RUN_ID): string {
  if (!runId || !/^[a-f0-9]{32}$/.test(runId))
    throw new Error("Invalid API test run id");
  return `api_${runId}`;
}

function workerDatabaseName(): string {
  return `${runDatabasePrefix()}_worker_${workerSlot()}`;
}

/** Named after the migrations it holds, so a stack migrated earlier is reused as it is. */
function templateName(): string {
  const digest = createHash("sha256").update("independent-template-v1");
  for (const file of readdirSync(MIGRATIONS).sort())
    if (file.endsWith(".sql"))
      digest.update(file).update(readFileSync(join(MIGRATIONS, file)));
  digest.update(readFileSync(join(MIGRATIONS, "meta/_journal.json")));
  return `api_template_${digest.digest("hex").slice(0, 12)}`;
}
const TEMPLATE = templateName();

/**
 * Refuses a database that recorded a migration this checkout no longer has,
 * as after a branch renumbers its migration past one main took, or after a
 * switch to an older branch. Drizzle would apply the renumbered file again
 * and fail halfway with "already exists"; the test stack is disposable, so
 * the cure is to rebuild it.
 */
export async function refuseStaleMigrations(
  migratorUrl: string,
): Promise<void> {
  const journal = z
    .object({
      entries: z.array(z.object({ when: z.number(), tag: z.string() })),
    })
    .parse(
      JSON.parse(readFileSync(join(MIGRATIONS, "meta/_journal.json"), "utf8")),
    );
  const known = new Set(journal.entries.map((entry) => String(entry.when)));
  const client = new pg.Client({ connectionString: migratorUrl });
  await client.connect();
  let unknown: string[];
  try {
    const applied = await client.query<{ created_at: string }>(
      "select created_at::text from drizzle.__drizzle_migrations order by created_at",
    );
    unknown = applied.rows
      .map((row) => row.created_at)
      .filter((when) => !known.has(when));
  } catch (error) {
    // A database never migrated has no drizzle schema yet: nothing is stale.
    if (
      error instanceof pg.DatabaseError &&
      (error.code === "42P01" || error.code === "3F000")
    )
      return;
    throw error;
  } finally {
    await client.end();
  }
  if (unknown.length === 0) return;
  const database = new URL(migratorUrl).pathname.slice(1);
  throw new Error(
    `migrations.stale_test_database: database ${database} recorded ${String(unknown.length)} migration(s) that drizzle/meta/_journal.json no longer lists (when ${unknown.join(", ")}), as after a renumbered migration or a branch switch. ` +
      (process.env.DATABASE_URL
        ? "Rebuild the database DATABASE_URL names, then retry."
        : `Run \`pnpm --dir apps/api db:test:down\` to remove Compose project ${local.project} once no other test run in this checkout uses it, then retry.`),
  );
}

let publishedCerbos: string | undefined;
export function cerbosUrl(): URL {
  if (process.env.CERBOS_URL) return new URL(process.env.CERBOS_URL);
  const slot =
    process.env.MB_API_PARALLEL && server === undefined
      ? Number(workerSlot())
      : 1;
  publishedCerbos ??= compose(
    "pipe",
    "port",
    "--index",
    String(Math.max(1, slot - 1)),
    slot === 1 ? "cerbos" : "cerbos_worker",
    "3592",
  ).trim();
  if (!publishedCerbos) {
    const service = slot === 1 ? "cerbos" : `cerbos_worker ${String(slot - 1)}`;
    publishedCerbos = undefined;
    throw new Error(
      `cerbos.port_unpublished: Compose project ${local.project} runs ${service} without a published port 3592, so the tests cannot reach it. Run \`pnpm --dir apps/api db:test:down\` once no other test run in this checkout uses it, then retry.`,
    );
  }
  return new URL(`http://${publishedCerbos}`);
}

let cerbosCpus: string | undefined;
/**
 * The CPUs each test Cerbos gets: what `mb sizing` gives a deployed Cerbos on
 * a host the size of this Docker host, read once. The host is named, so other
 * containers' limits (other test stacks) do not shrink it, and a test's Cerbos
 * is sized like the deployment the machine would serve. A value in
 * MB_API_TEST_CERBOS_CPUS is used as it is.
 */
function testCerbosCpus(): string {
  if (cerbosCpus !== undefined) return cerbosCpus;
  // A run that measures a given host size, such as the smallest supported
  // host's 0.5, names it.
  const named = process.env.MB_API_TEST_CERBOS_CPUS;
  if (named) return (cerbosCpus = named);
  const info = spawnSync(
    "docker",
    ["info", "--format", "{{.MemTotal}} {{.NCPU}}"],
    { encoding: "utf8" },
  );
  const [memory, cpus] = info.stdout.trim().split(" ").map(Number);
  if (info.status !== 0 || !memory || !cpus)
    throw new Error(
      `docker info gave no host size: ${info.stderr.slice(-500)}`,
    );
  let shown = sizingShow(`${String(Math.floor(memory / 1024 ** 2))}m`, cpus);
  // A Docker host smaller than any supported host, such as a small Docker
  // Desktop VM, still runs the tests: its Cerbos gets what the smallest
  // supported host's would, an 8 GiB VM with 2 CPUs.
  if (
    shown.refusal?.code === "sizing.host_too_small" &&
    shown.cpus === undefined
  )
    shown = sizingShow("8192m", 2);
  if (shown.cpus === undefined)
    throw new Error(`mb sizing show gave no Cerbos CPUs: ${shown.output}`);
  cerbosCpus = String(shown.cpus);
  return cerbosCpus;
}

const SizingShown = z.union([
  z.object({
    services: z.object({
      cerbos: z.object({ cpus: z.object({ value: z.number() }) }),
    }),
  }),
  z.object({ refusals: z.array(z.object({ code: z.string() })).min(1) }),
]);

/** What `mb sizing show` gives a Cerbos on a host of this size, or its refusal. */
function sizingShow(
  memory: string,
  cpus: number,
): { cpus?: number; refusal?: { code: string }; output: string } {
  const shown = spawnSync(
    "uv",
    [
      "run",
      "--frozen",
      "--no-sync",
      "mb",
      "sizing",
      "show",
      "--host-memory",
      memory,
      "--host-cpus",
      String(cpus),
      "--json",
    ],
    { cwd: CHECKOUT_ROOT, encoding: "utf8" },
  );
  const output = `exit ${String(shown.status)}: ${shown.stdout.slice(-500)}${shown.stderr.slice(-500)}`;
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(shown.stdout || "null");
  } catch {
    return { output };
  }
  const sized = SizingShown.safeParse(parsed);
  if (!sized.success) return { output };
  return "services" in sized.data
    ? { cpus: sized.data.services.cerbos.cpus.value, output }
    : { refusal: sized.data.refusals[0], output };
}

function compose(stdio: "inherit" | "pipe", ...subcommand: string[]): string {
  const run = spawnSync(
    "docker",
    ["compose", "--file", COMPOSE_FILE, ...subcommand],
    {
      stdio: ["ignore", stdio, "inherit"],
      encoding: "utf8",
      env: {
        ...process.env,
        ...OPS_PASSWORDS,
        COMPOSE_PROJECT_NAME: local.project,
        // The label mb dev clean finds this stack by, as the Python tests'.
        MB_API_TEST_CHECKOUT: realpathSync(CHECKOUT_ROOT),
        MB_API_TEST_DB_SUBNET: local.subnet,
        MB_API_TEST_PG_PORT: String(local.port),
        MB_API_TEST_CERBOS_PORT: String(local.cerbosPort),
        MB_API_TEST_CERBOS_CPUS: testCerbosCpus(),
        MB_API_TEST_EXPORTER_PORT: String(local.exporterPort),
      },
    },
  );
  if (run.status !== 0)
    throw new Error(
      `docker compose ${subcommand.join(" ")} exited with ${String(run.status)}`,
    );
  return run.stdout;
}

export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error) {
      if (error.code === "EPERM") return true;
      if (error.code === "ESRCH") return false;
    }
    throw error;
  }
}

/** Reads a lock file's pid; undefined when the file is gone, 0 while empty. */
function readHolder(path: string): number | undefined {
  try {
    return Number(readFileSync(path, "utf8"));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return undefined;
    throw error;
  }
}

/** Moves a lock file aside in one step, so nobody sees it half removed. */
function removeByRename(path: string): void {
  const aside = `${path}.stale.${String(process.pid)}.${String(Date.now())}`;
  try {
    renameSync(path, aside);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return;
    throw error;
  }
  rmSync(aside, { force: true });
}

/**
 * Takes the named lock if it is free, and frees it if its holder has exited.
 * A dead holder's file is taken over under a short guard file, by rename, and
 * only if it still holds the pid that was seen dead, so a waiter that read the
 * dead pid cannot delete the fresh lock of the waiter that got there first.
 * `afterRead` is for the test that races two takeovers.
 */
export function tryLock(path: string, afterRead?: () => void): boolean {
  mkdirSync(STATE, { recursive: true });
  try {
    writeFileSync(path, String(process.pid), { flag: "wx" });
    return true;
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST"))
      throw error;
  }
  const holder = readHolder(path);
  afterRead?.();
  // An empty file is a holder still writing its pid.
  if (holder === undefined || holder <= 0 || processAlive(holder)) return false;
  const guard = `${path}.takeover`;
  try {
    writeFileSync(guard, String(process.pid), { flag: "wx" });
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST"))
      throw error;
    const guardHolder = readHolder(guard);
    if (
      guardHolder !== undefined &&
      guardHolder > 0 &&
      !processAlive(guardHolder)
    )
      removeByRename(guard);
    return false;
  }
  try {
    if (readHolder(path) === holder) removeByRename(path);
  } finally {
    rmSync(guard, { force: true });
  }
  return false;
}

/** Frees a lock, but only while the file still holds this process's pid. */
export function unlock(path: string): void {
  if (readHolder(path) === process.pid) rmSync(path, { force: true });
}

const LOCK_WAIT_MS = 600_000;

function lockSync(name: string): () => void {
  const path = join(STATE, `${name}.lock`);
  const deadline = Date.now() + LOCK_WAIT_MS;
  while (!tryLock(path)) {
    if (Date.now() > deadline) throw new Error(`${path} stayed held for 600s`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
  }
  return () => {
    unlock(path);
  };
}

/**
 * Waits for a lock every process of this checkout shares, the gate for tests
 * that share one thing which cannot be split. It returns the release.
 */
export async function lock(name: string): Promise<() => void> {
  const path = join(STATE, `${name}.lock`);
  const deadline = Date.now() + LOCK_WAIT_MS;
  while (!tryLock(path)) {
    if (Date.now() > deadline) throw new Error(`${path} stayed held for 600s`);
    await delay(200);
  }
  return () => {
    unlock(path);
  };
}

async function withLock<T>(name: string, work: () => Promise<T>): Promise<T> {
  const release = await lock(name);
  try {
    return await work();
  } finally {
    release();
  }
}

/** The first replica serves serial files, other consumers and own servers; parallel slots 2 and up use the workers. */
export function cerbosContainerId(): string {
  return `${local.project}-cerbos-1`;
}

export function postgresContainerId(): string {
  return compose("pipe", "ps", "--quiet", "postgres").trim();
}

export function postgresExporterUrl(): URL {
  return new URL(`http://127.0.0.1:${String(local.exporterPort)}/metrics`);
}

export async function preparePostgresExporter(): Promise<void> {
  const deadline = Date.now() + 30_000;
  let last = "no scrape";
  while (Date.now() < deadline) {
    try {
      const response = await fetch(postgresExporterUrl(), {
        signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
      });
      if (response.ok && /^pg_up 1$/m.test(await response.text())) return;
      last = `HTTP ${String(response.status)}, pg_up is not 1`;
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      last = error.name;
    }
    await delay(100);
  }
  throw new Error(
    `postgres_exporter did not recover pg_up 1 within 30s: ${last}`,
  );
}

/**
 * Starts this checkout's stack, or this file's own server, and waits for it;
 * a set DATABASE_URL means someone else runs it. A stack already up is left
 * alone, and Cerbos workers are only ever added: removing one would stop a
 * worker another run reads.
 */
export function startDatabase(): void {
  if (process.env.DATABASE_URL) return;
  const release = lockSync(local.project);
  try {
    const running = compose(
      "pipe",
      "ps",
      "--status",
      "running",
      "--format",
      "{{.Service}} {{.Networks}} {{.Ports}}",
    ).split("\n");
    const services = server === undefined ? SHARED_SERVICES : OWN_SERVICES;
    const peers = new Set(["postgres", "postgres_exporter", "restore_sandbox"]);
    const ready = running.map((line) => {
      const [name, networks, ...ports] = line.trim().split(" ");
      if (
        name &&
        peers.has(name) &&
        !networks?.split(",").includes(databaseNetwork())
      )
        throw new Error(
          `The running ${name} service in Compose project ${local.project} uses an older test network. Stop that project after its test runs finish, then retry.`,
        );
      if (
        name === "postgres" &&
        !ports.join(" ").includes(`:${String(local.port)}->`)
      )
        throw new Error(
          `The running postgres service in Compose project ${local.project} does not publish port ${String(local.port)}, so it is from an older test setup. Stop that project after its test runs finish (pnpm --dir apps/api db:test:down), then retry.`,
        );
      return name;
    });
    // A running Cerbos sized for another host size, or for a size a run named
    // in MB_API_TEST_CERBOS_CPUS, would be reused untouched or recreated under
    // the other runs using it. Refuse instead, as for an older network.
    if (ready.includes("cerbos")) {
      const wanted = Math.round(Number(testCerbosCpus()) * 1e9);
      const ids = compose("pipe", "ps", "--quiet", "cerbos", "cerbos_worker")
        .split("\n")
        .filter(Boolean);
      const inspected = spawnSync(
        "docker",
        ["inspect", "--format", "{{.HostConfig.NanoCpus}}", ...ids],
        { encoding: "utf8" },
      );
      const sizes = inspected.stdout.trim().split("\n").map(Number);
      if (inspected.status !== 0 || sizes.some((each) => each !== wanted))
        throw new Error(
          `The running Cerbos in Compose project ${local.project} has ${sizes.map((each) => String(each / 1e9)).join(", ")} CPUs; this run wants ${testCerbosCpus()} (mb sizing for this host, or MB_API_TEST_CERBOS_CPUS). Stop that project after its test runs finish (pnpm --dir apps/api db:test:down), then retry.`,
        );
    }
    const replicas = ready.filter((name) => name === "cerbos_worker").length;
    const workers =
      server === undefined ? Math.max(replicas, workerCount() - 1) : 0;
    if (services.every((name) => ready.includes(name)) && replicas >= workers)
      return;
    compose(
      "inherit",
      "up",
      "--detach",
      "--wait",
      ...(server === undefined
        ? ["--scale", `cerbos_worker=${String(workers)}`]
        : OWN_SERVICES),
    );
  } finally {
    release();
  }
}

/**
 * Removes only what this process made: its own server, or its isolated
 * database. The shared stack stays up for the other consumers.
 */
export function removeDatabase(): void {
  if (server !== undefined) compose("inherit", "down", "--volumes");
  else if (isolatedDatabase && !process.env.DATABASE_URL)
    compose(
      "pipe",
      "exec",
      "--no-TTY",
      "postgres",
      "psql",
      "--username=postgres",
      "--dbname=postgres",
      "--no-psqlrc",
      "--set=ON_ERROR_STOP=1",
      `--command=drop database if exists "${isolatedDatabase}" with (force)`,
    );
}

// `down` is the one command that stops the shared stack. A person runs it,
// knowing it ends every run of this checkout that is using the stack, and so
// does `mb check` for a stack it started. `running` exits 0 while the shared
// stack's Postgres is up and 1 while it is not.
if (import.meta.main) {
  const command = process.argv[2];
  if (command === "down") compose("inherit", "down", "--volumes");
  else if (command === "running")
    process.exitCode = compose(
      "pipe",
      "ps",
      "--status",
      "running",
      "--format",
      "{{.Service}}",
    )
      .split("\n")
      .includes("postgres")
      ? 0
      : 1;
  else
    throw new Error(
      `usage: tsx test/database.ts down|running (got ${command ?? "nothing"})`,
    );
}

/** Each ops listener owns a queue; tests inspect the new database before connections are enabled. */
export async function createCliDatabase(
  afterCreate?: (name: string, admin: pg.Client) => Promise<void>,
  source = {
    worker: workerDatabaseName(),
    template: TEMPLATE,
  },
) {
  const worker = source.worker;
  const shared = new URL(superuserUrl());
  shared.pathname = "postgres";
  const admin = new pg.Client({ connectionString: shared.href });
  await admin.connect();
  let name: string | undefined;
  for (let index = 1; index <= 32; index++) {
    const candidate = `${worker}_cli_${String(index)}`;
    databaseIdentifier(admin, candidate);
    const { rows } = await admin.query<{ held: boolean }>(
      "select pg_try_advisory_lock(hashtext($1)) as held",
      [candidate],
    );
    if (rows[0]?.held) {
      name = candidate;
      break;
    }
  }
  if (name === undefined) {
    await admin.end();
    throw new Error("All CLI databases for this worker are in use");
  }
  const database = databaseIdentifier(admin, name);
  const template = databaseIdentifier(admin, source.template);
  const url = (role: Role) => {
    const value = new URL(roleUrl(role));
    value.pathname = name;
    return value.href;
  };
  // The caller's pools are closed by now, but on a loaded server their
  // backends can take longer to exit than the 5 s Postgres waits for them.
  const drop = async () => {
    const deadline = Date.now() + 30_000;
    for (;;) {
      try {
        await admin.query(`drop database if exists ${database}`);
        return;
      } catch (error) {
        const inUse =
          error instanceof pg.DatabaseError && error.code === "55006";
        if (!inUse || Date.now() > deadline) throw error;
      }
      await delay(200);
    }
  };
  try {
    if (worker.startsWith("web_")) {
      const { rows } = await admin.query<{ datname: string }>(
        "select datname from pg_database where datname ~ $1",
        ["^web_[0-9]+_cli_[0-9]+$"],
      );
      for (const { datname } of rows)
        if (!processAlive(Number(datname.split("_")[1])))
          await admin.query(
            `drop database if exists ${databaseIdentifier(admin, datname)} with (force)`,
          );
    }
    await drop();
    await admin.query(
      `create database ${database} template ${template} owner migrator allow_connections false`,
    );
    await afterCreate?.(name, admin);
    await admin.query(`revoke all on database ${database} from public`);
    await admin.query(`revoke all on database ${database} from backup_reader`);
    await admin.query(
      `grant connect on database ${database} to api_rw, audit_writer, jobs_rw`,
    );
    await admin.query(`alter database ${database} allow_connections true`);
    return {
      url,
      async close() {
        try {
          await drop();
        } finally {
          await admin.end();
        }
      },
    };
  } catch (error) {
    await admin.end();
    throw error;
  }
}

export function restoreAdminUrl(): string {
  if (process.env.RESTORE_ADMIN_DATABASE_URL)
    return process.env.RESTORE_ADMIN_DATABASE_URL;
  const url = new URL(opsRoleUrl("restore_owner"));
  url.username = "postgres";
  url.password = "restore_admin_test";
  url.pathname = "postgres";
  return url.href;
}

export function restoreContainerId(): string {
  return compose("pipe", "ps", "--quiet", "restore_sandbox").trim();
}

export function databaseNetwork(): string {
  return `${local.project}_database`;
}

/** Use the Compose service and its container port from the test database network. */
export function databasePeerUrl(
  url: string,
  service: "postgres" | "restore_sandbox",
): string {
  const target = new URL(url);
  if (target.hostname !== "127.0.0.1")
    throw new Error(
      "Only a local test database can be addressed by its service name",
    );
  target.hostname = service;
  target.port = "5432";
  return target.href;
}

/** Pool slots are exclusive; rebuilding a slot also prevents leaks between files. */
export async function resetWorkerDatabase(): Promise<void> {
  const url = new URL(superuserUrl());
  url.pathname = "postgres";
  const client = new pg.Client({ connectionString: url.href });
  const worker = databaseIdentifier(client, workerDatabaseName());
  const template = databaseIdentifier(client, TEMPLATE);
  await client.connect();
  try {
    await client.query(`drop database if exists ${worker} with (force)`);
    await client.query(
      `create database ${worker} template ${template} owner migrator allow_connections false`,
    );
    await client.query(`revoke all on database ${worker} from public`);
    await client.query(`revoke all on database ${worker} from backup_reader`);
    await client.query(
      `grant connect on database ${worker} to api_rw, audit_writer, jobs_rw, sync_grant_consumer, sync_result_writer`,
    );
    await client.query(`alter database ${worker} allow_connections true`);
    url.pathname = workerDatabaseName();
    const grants = new pg.Client({ connectionString: url.href });
    await grants.connect();
    try {
      await grants.query(SYNC_RESULT_GRANTS);
    } finally {
      await grants.end();
    }
  } finally {
    await client.end();
  }
}

/** Drops the worker and CLI databases of one run, and nothing of any other. */
export async function removeWorkerDatabases(
  runId = process.env.MB_API_RUN_ID,
): Promise<void> {
  const prefix = runDatabasePrefix(runId);
  const url = new URL(superuserUrl());
  url.pathname = "postgres";
  const client = new pg.Client({ connectionString: url.href });
  await client.connect();
  try {
    const { rows } = await client.query<{ datname: string }>(
      "select datname from pg_database where datname ~ $1",
      [`^${prefix}_worker_[1-9][0-9]*(_cli_[1-9][0-9]*)?$`],
    );
    for (const { datname } of rows)
      await client.query(
        `drop database if exists ${databaseIdentifier(client, datname)} with (force)`,
      );
    await client.query(
      "alter role sync_grant_consumer nologin password null; alter role sync_result_writer nologin password null",
    );
  } finally {
    await client.end();
  }
}

/** Standalone suites clone the same clean template as API workers. */
export async function createHarnessDatabase(
  runId: string,
  worker: string,
  suite: "cli" | "preview" = "cli",
) {
  if (!/^[a-f0-9]{32}$/.test(runId) || !/^(main|gw[0-9]+)$/.test(worker))
    throw new Error("Invalid harness identity");
  await prepareDatabase();
  await removeHarnessDatabase(runId);
  return createCliDatabase(undefined, {
    worker: `${suite}_${runId}_${worker}`,
    template: TEMPLATE,
  });
}

/** Sweep this CLI run and orphaned previews, preserving every live lease. */
export async function removeHarnessDatabase(runId: string): Promise<void> {
  if (!/^[a-f0-9]{32}$/.test(runId))
    throw new Error("Invalid CLI harness run id");
  const url = new URL(superuserUrl());
  url.pathname = "postgres";
  const client = new pg.Client({ connectionString: url.href });
  await client.connect();
  try {
    const { rows } = await client.query<{ datname: string }>(
      "select datname from pg_database where datname ~ $1",
      [`^(cli_${runId}|preview_[a-f0-9]{32})_(main|gw[0-9]+)_cli_[1-9][0-9]*$`],
    );
    for (const { datname } of rows) {
      // Nested pytest runs can finish while another worker still borrows a clone.
      const lease = await client.query<{ held: boolean }>(
        "select pg_try_advisory_lock(hashtext($1)) as held",
        [datname],
      );
      if (lease.rows[0]?.held)
        await client.query(
          `drop database if exists ${databaseIdentifier(client, datname)} with (force)`,
        );
    }
  } finally {
    await client.end();
  }
}

/**
 * Startup and preparation use the same checkout lock. The template is migrated
 * independently: serial tests can leave rows, triggers and live connections in
 * metrics_book, and consumers must never copy or interrupt that database.
 */
export async function prepareDatabase(): Promise<void> {
  await withLock(local.project, async () => {
    const url = new URL(superuserUrl());
    url.pathname = "postgres";
    const client = new pg.Client({ connectionString: url.href });
    const template = databaseIdentifier(client, TEMPLATE);
    await client.connect();
    try {
      const stale = await client.query<{ datname: string }>(
        "select datname from pg_database where datname ~ '^api_template_[a-f0-9]{12}$' and datname <> $1",
        [TEMPLATE],
      );
      for (const { datname } of stale.rows)
        await client.query(
          `drop database if exists ${databaseIdentifier(client, datname)} with (force)`,
        );
      const found = await client.query(
        "select 1 from pg_database where datname = $1 and not datallowconn",
        [TEMPLATE],
      );
      if (found.rowCount) return;
      // An interrupted preparation is rebuilt; nobody can clone it until this
      // lock holder finishes migrating and disables connections.
      await client.query(`drop database if exists ${template} with (force)`);
      await client.query(
        `create database ${template} template template0 owner migrator`,
      );
      await client.query(`revoke all on database ${template} from public`);
      url.pathname = TEMPLATE;
      const initializer = new pg.Client({ connectionString: url.href });
      await initializer.connect();
      try {
        await initializer.query("create extension vector");
        await initializer.query("create extension pg_stat_statements");
        await initializer.query("revoke create on schema public from public");
        await initializer.query(
          "revoke all on public.pg_stat_statements, public.pg_stat_statements_info from public",
        );
        await initializer.query(
          "revoke execute on function public.pg_stat_statements(boolean), public.pg_stat_statements_info() from public",
        );
        await initializer.query(
          "grant usage on schema public to backup_reader",
        );
        await initializer.query(
          "alter default privileges for role migrator grant usage on schemas to backup_reader",
        );
        await initializer.query(
          "alter default privileges for role migrator grant select on tables to backup_reader",
        );
        await initializer.query(
          "alter default privileges for role migrator grant select on sequences to backup_reader",
        );
      } finally {
        await initializer.end();
      }
      url.username = "migrator";
      url.password = new URL(baseRoleUrl("migrator")).password;
      await migrateDatabase(url.href);
      await client.query(
        `revoke all on database ${template} from backup_reader`,
      );
      const grantsUrl = new URL(superuserUrl());
      grantsUrl.pathname = TEMPLATE;
      const grants = new pg.Client({ connectionString: grantsUrl.href });
      await grants.connect();
      try {
        // Cluster role-removal probes must not depend on this frozen snapshot.
        await grants.query(
          "revoke usage on schema public from sync_result_writer; revoke execute on function public.sync_result(uuid,text,integer,integer,integer) from sync_result_writer",
        );
      } finally {
        await grants.end();
      }
      await client.query(`alter database ${template} allow_connections false`);
    } finally {
      await client.end();
    }
  });
}

/** The migrator on a database of its own, and Drizzle's migrate up to the chosen migration. */
export type MigrationDatabase = {
  owner: pg.Client;
  migrateUp: () => Promise<void>;
};

/**
 * Runs work on a new database named name, which migrateUp brings to the
 * migration tagged through and no further, so a down script can be tested
 * without the migrations after it. The database and the copied migrations
 * are removed afterwards. Run from apps/api.
 */
export async function withMigrationDatabase(
  name: string,
  through: string,
  work: (database: MigrationDatabase) => Promise<void>,
): Promise<void> {
  const state = resolve("../../.metrics_book/state");
  await mkdir(state, { recursive: true });
  const migrationsFolder = await mkdtemp(join(state, `${name}-migrations-`));
  const journal = z
    .looseObject({
      entries: z.array(z.looseObject({ idx: z.number(), tag: z.string() })),
    })
    .parse(JSON.parse(await readFile("drizzle/meta/_journal.json", "utf8")));
  const last = journal.entries.find((entry) => entry.tag === through)?.idx;
  if (last === undefined) throw new Error(`${through} is not in the journal`);
  journal.entries = journal.entries.filter((entry) => entry.idx <= last);
  await mkdir(join(migrationsFolder, "meta"));
  await writeFile(
    join(migrationsFolder, "meta/_journal.json"),
    JSON.stringify(journal),
  );
  for (const entry of journal.entries)
    await copyFile(
      join("drizzle", `${entry.tag}.sql`),
      join(migrationsFolder, `${entry.tag}.sql`),
    );
  const admin = new pg.Client({ connectionString: superuserUrl() });
  await admin.connect();
  const identifier = admin.escapeIdentifier(name);
  const create = `create database ${identifier} owner migrator allow_connections false`;
  const revoke = `revoke all on database ${identifier} from public`;
  const open = `alter database ${identifier} allow_connections true`;
  const drop = `drop database ${identifier} with (force)`;
  await admin.query(create);
  // A backup beside these tests refuses if backup_reader can connect here,
  // as production must; open the database only after its grants are set.
  await admin.query(revoke);
  await admin.query(open);
  const ownerUrl = new URL(roleUrl("migrator"));
  ownerUrl.pathname = name;
  const rootUrl = new URL(superuserUrl());
  rootUrl.pathname = name;
  const root = new pg.Client({ connectionString: rootUrl.href });
  const owner = new pg.Client({ connectionString: ownerUrl.href });
  try {
    await root.connect();
    await root.query("create extension vector");
    await owner.connect();
    await work({
      owner,
      migrateUp: () => migrate(drizzle(owner), { migrationsFolder }),
    });
  } finally {
    await Promise.all([root.end(), owner.end()]);
    await admin.query(drop);
    await admin.end();
    await rm(migrationsFolder, { recursive: true, force: true });
  }
}
