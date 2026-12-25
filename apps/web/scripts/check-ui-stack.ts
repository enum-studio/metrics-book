// The stack check:ui shoots against: the api from this checkout's source,
// using its migrations and real main entry, serving the built SPA under
// production's headers. Postgres and Cerbos are the api tests' throwaway
// containers for this checkout, which outlive the run; check:ui has its own
// database. anfra is the api tests' fixture over the
// template's sample build. The project is the example as mb build stages it,
// with its catalog seeded by the real job.
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { createHash, randomBytes } from "node:crypto";
import { createWriteStream, writeFileSync } from "node:fs";
import { cp, mkdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, request, type Page } from "@playwright/test";
import { startOpsUi } from "../../api/test/ops-ui.ts";
import { startAnfraFixture } from "../../api/test/anfra-fixture.ts";
import {
  sampleOrderQuery,
  readSampleQuery,
  sampleOrderKey,
  sampleQueryRequest,
} from "./records-sample.ts";
import { SAMPLE_DAY } from "./sample-day.ts";
import { serveFlaggedRun } from "../../api/test/lineage-flags.ts";
import { isObject } from "../../api/src/semantic/parse.ts";
import {
  CLEANUP_DEADLINE_MS,
  closeWithinDeadline,
} from "./stack-global-setup.ts";
import { deadlinedPool } from "../../api/src/services/deadlined-pool.ts";
import {
  cerbosUrl,
  createCliDatabase,
  isolateDatabase,
  roleUrl as sharedRoleUrl,
  type Role,
  startDatabase,
} from "../../api/test/database.ts";

export async function runCleanup(...steps: (() => unknown)[]): Promise<void> {
  const errors: unknown[] = [];
  for (const step of steps) {
    try {
      await step();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length) throw errors[0];
}

/** The labels the seed's anfra container carries, so a killed seed's is found. */
export function seedLabels(env: NodeJS.ProcessEnv): string[] {
  return env.MB_WEB_SEED_LABEL ? [env.MB_WEB_SEED_LABEL] : [];
}

export function roleUrl(role: Role): string {
  const shared = new URL(sharedRoleUrl(role));
  const preview = process.env.MB_PREVIEW_DATABASE_URL;
  if (preview) {
    const isolated = new URL(preview);
    shared.host = isolated.host;
    shared.pathname = isolated.pathname;
  }
  return shared.href;
}

const REPOSITORY = fileURLToPath(new URL("../../..", import.meta.url));
const API = join(REPOSITORY, "apps/api");
const TSX = join(API, "node_modules/.bin/tsx");
/** The locally bootstrapped dev admin. */
const DEV_EMAIL = "dev@metrics-book.test";
/** How long the api has to answer /health after it starts. */
const START_MS = 60_000;
/** The client check:ui registers for /consent; each seed deletes the last run's. */
const CONSENT_CLIENT = "check:ui";

function python(...argv: string[]): void {
  execFileSync(
    "uv",
    [
      "run",
      "--frozen",
      "python",
      "apps/web/scripts/check_ui_project.py",
      ...argv,
    ],
    {
      cwd: REPOSITORY,
      stdio: ["ignore", "inherit", "inherit"],
      env: {
        ...process.env,
        PYTHONPATH: [process.env.PYTHONPATH, "stack/testkit/src"]
          .filter(Boolean)
          .join(delimiter),
        DATABASE_URL: roleUrl("jobs_rw"),
        MIGRATOR_DATABASE_URL: roleUrl("migrator"),
        // The team seed changes access only through the api's guarded functions.
        API_DATABASE_URL: roleUrl("api_rw"),
        DATABASE_ALLOWED_HOSTS: new URL(roleUrl("migrator")).hostname,
        GIT_SHA: gitSha(),
      },
    },
  );
}

/** A week of runs for Data sources; only the screenshots want them. */
export const seedRuns = () => {
  python("runs");
};

/**
 * Serves the sample as the chain that read it the morning after its last day.
 * The api takes the last complete day from that build, so a guide and the book
 * end where the sample does, whatever day the shots are taken.
 */
export async function seedSampleRead(): Promise<void> {
  const migrator = deadlinedPool(roleUrl("migrator"), 5000);
  try {
    const { run } = await serveFlaggedRun(migrator);
    // 24:00 is the first moment after the day.
    const read = new Date(`${SAMPLE_DAY}T24:00:00Z`);
    await migrator.query("update run_step set started_at=$2 where run_id=$1", [
      run,
      read,
    ]);
    await migrator.query(
      "insert into run_step(run_id,kind,name,started_at,wall_ms,status) values($1,'dbt_build','dbt build',$2,1,'passed')",
      [run, read],
    );
  } finally {
    await migrator.end();
  }
}

function gitSha(): string {
  return execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: REPOSITORY,
    encoding: "utf8",
  }).trim();
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  await new Promise((resolve) => server.close(resolve));
  if (address === null || typeof address === "string")
    throw new Error("the free-port probe has no TCP address");
  return address.port;
}

/** Runs one of the api's entries from source, as the image's CMD runs it from dist. */
function apiProcess(
  entry: string,
  environment: NodeJS.ProcessEnv,
  log: NodeJS.WritableStream,
) {
  const child = spawn(TSX, [entry], {
    cwd: API,
    env: environment,
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.pipe(log, { end: false });
  child.stderr.pipe(log, { end: false });
  const exited = new Promise<number | null>((resolve) =>
    child.once("exit", resolve),
  );
  return { child, exited };
}

/**
 * The api serving spaDir, signed in, with a way to make a real consent request.
 * The first-admin command stages the dev claim before its proved sign-in.
 */
export async function startStack(
  spaDir: string,
  prepareProject?: (project: string) => void,
  anonymous = false,
  usage = false,
  database: "check_ui" | "report_previews" = "check_ui",
  sharedSeed: boolean | "project" = true,
  /** Another entry of the api's tests to start, and what it adds to the environment. */
  instead: { entry?: string; environment?: NodeJS.ProcessEnv } = {},
) {
  if (sharedSeed === "project" && prepareProject)
    throw new Error("A borrowed project is shared; prepare a copy instead");
  const seed: unknown = process.env.MB_WEB_SEEDED_STACK
    ? JSON.parse(process.env.MB_WEB_SEEDED_STACK)
    : undefined;
  const shared =
    sharedSeed &&
    !anonymous &&
    !usage &&
    database === "check_ui" &&
    isObject(seed) &&
    typeof seed.project === "string" &&
    typeof seed.template === "string" &&
    typeof seed.anfraUrl === "string"
      ? {
          project: seed.project,
          template: seed.template,
          anfraUrl: seed.anfraUrl,
        }
      : undefined;
  const clone =
    shared && sharedSeed === true
      ? await createCliDatabase(undefined, {
          worker: `web_${String(process.pid)}`,
          template: shared.template,
        })
      : undefined;
  const STATE = join(
    REPOSITORY,
    ".metrics_book/state",
    process.env.MB_PREVIEW_NAMESPACE ??
      (process.env.MB_WEB_SEEDING
        ? "web-seeded"
        : database === "check_ui"
          ? "check-ui"
          : "report-preview-test"),
  );
  // A fault server can borrow the read-only project and anfra, but needs its own seed.
  const PROJECT =
    shared && sharedSeed === "project"
      ? shared.project
      : join(STATE, "project");
  if (clone && shared) {
    await rm(PROJECT, { recursive: true, force: true });
    await cp(shared.project, PROJECT, { recursive: true, force: true });
  }
  if (clone) process.env.MB_WEB_DATABASE_URL = clone.url("migrator");
  if (!clone && !process.env.MB_PREVIEW_DATABASE_URL) {
    startDatabase();
    await isolateDatabase(database);
  }
  await mkdir(STATE, { recursive: true });
  const apiLog = join(STATE, "api.log");
  const log = createWriteStream(apiLog);
  if (!shared) python("stage", PROJECT);
  prepareProject?.(PROJECT);
  if (anonymous)
    writeFileSync(
      join(PROJECT, "access/anonymous.yml"),
      "version: 1\nroles: [viewer]\n",
    );
  if (!clone)
    python(
      "seed",
      PROJECT,
      join(shared ? dirname(shared.project) : STATE, "seed"),
      CONSENT_CLIENT,
    );
  if (!anonymous && !clone)
    execFileSync(
      "uv",
      [
        "run",
        "--project",
        REPOSITORY,
        "--frozen",
        "mb",
        "access",
        "bootstrap",
        "--email",
        DEV_EMAIL,
        "--provider",
        "dev",
        "--if-needed",
        "--json",
      ],
      {
        cwd: PROJECT,
        stdio: ["ignore", "inherit", "inherit"],
        env: {
          ...process.env,
          PROJECT_ROOT: PROJECT,
          MIGRATOR_DATABASE_URL: roleUrl("migrator"),
          DATABASE_ALLOWED_HOSTS: new URL(roleUrl("migrator")).hostname,
          NODE_ENV: "development",
          ALLOW_DEV_SIGN_IN: "1",
        },
      },
    );
  const ops = usage ? await startOpsUi() : undefined;
  const anfra = shared
    ? undefined
    : await startAnfraFixture("ui", undefined, false, {
        semanticRoot: join(PROJECT, "semantic"),
        // The global teardown removes what a killed seed leaves by this label.
        labels: seedLabels(process.env),
      }).catch(async (error: unknown) => {
        await runCleanup(
          () => {
            throw error;
          },
          () => ops?.close(),
        );
        throw error;
      });
  if (process.env.MB_PREVIEW_NAMESPACE && anfra)
    execFileSync("docker", [
      "rename",
      anfra.container,
      `${process.env.MB_PREVIEW_NAMESPACE}_anfra`,
    ]);
  const port = await freePort();
  const baseURL = `http://127.0.0.1:${String(port)}`;
  const environment = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    NODE_ENV: "development",
    ALLOW_DEV_SIGN_IN: "1",
    ALLOW_ANONYMOUS_ACCESS: anonymous ? "1" : "0",
    PORT: String(port),
    PUBLIC_BASE_URL: baseURL,
    DATABASE_URL: roleUrl("api_rw"),
    DATABASE_ALLOWED_HOSTS: new URL(roleUrl("api_rw")).hostname,
    AUDIT_DATABASE_URL: roleUrl("audit_writer"),
    CERBOS_URL: cerbosUrl().href,
    ANFRA_URL: shared?.anfraUrl ?? anfra?.url.href,
    VICTORIAMETRICS_URL: ops?.origin,
    PROJECT_ROOT: PROJECT,
    SPA_DIR: spaDir,
    GIT_SHA: gitSha(),
    LOG_LEVEL: "info",
    // A reproducible throwaway secret for this run's signing key.
    AUTH_SECRET: "the-oauth-tests-keep-one-secret-so-their-jwks-key-decrypts",
    ...instead.environment,
  };
  const seedDescriptor = {
    project: PROJECT,
    template: new URL(roleUrl("migrator")).pathname.slice(1),
    anfraUrl: environment.ANFRA_URL,
  };
  let api: ReturnType<typeof apiProcess> | undefined;
  const apiContext = await request.newContext({
    baseURL,
    extraHTTPHeaders: { origin: baseURL },
  });
  const migrator = deadlinedPool(roleUrl("migrator"), 5000);
  /** Clears every query and sign-in count, as the reports stack test does between tests. */
  const freshAllowance = async () => {
    await migrator.query("delete from query_rate");
    await migrator.query("delete from rate_limit");
  };
  let stopped = false;
  const closeApi = async () => {
    if (stopped) return;
    stopped = true;
    await runCleanup(
      () => apiContext.dispose(),
      async () => {
        if (api !== undefined && api.child.exitCode === null) {
          api.child.kill("SIGTERM");
          await api.exited;
        }
      },
      async () => {
        if (process.env.MB_WEB_SEEDING)
          await migrator.query("delete from session");
      },
      async () => {
        if (process.env.MB_WEB_SEEDING)
          await migrator.query("delete from oauth_client where name = $1", [
            CONSENT_CLIENT,
          ]);
      },
      () => migrator.end(),
      () => log.end(),
    );
  };
  const close = async () => {
    await runCleanup(
      closeApi,
      () => anfra?.close(),
      () => ops?.close(),
      async () => {
        if (clone) {
          delete process.env.MB_WEB_DATABASE_URL;
          await clone.close();
        }
      },
    );
  };
  try {
    api = apiProcess(
      instead.entry ?? (anonymous ? "test/ui-main.ts" : "src/main.ts"),
      environment,
      log,
    );
    const deadline = Date.now() + START_MS;
    for (;;) {
      if (api.child.exitCode !== null)
        throw new Error(
          `the api exited with ${String(api.child.exitCode)}; its log is ${apiLog}`,
        );
      // A refused connection only means it has not started listening yet.
      const health = await apiContext.get("/health").catch((error: unknown) => {
        if (error instanceof Error && error.message.includes("ECONNREFUSED"))
          return undefined;
        throw error;
      });
      if (health?.ok() === true) break;
      if (Date.now() > deadline)
        throw new Error(
          `the api did not answer /health in ${String(START_MS / 1000)} s; its log is ${apiLog}`,
        );
      await new Promise((wait) => setTimeout(wait, 250));
    }
    if (anonymous) {
      const notices: unknown[] = (await readFile(apiLog, "utf8"))
        .split("\n")
        .filter((line) => line.startsWith("{"))
        .map((line): unknown => JSON.parse(line));
      if (
        !notices.some(
          (entry) =>
            typeof entry === "object" &&
            entry !== null &&
            "level" in entry &&
            entry.level === "warn" &&
            "msg" in entry &&
            typeof entry.msg === "string" &&
            entry.msg.startsWith("Anonymous public demo access is enabled;"),
        )
      )
        throw new Error("The anonymous startup notice must be a warning");
      return {
        baseURL,
        storageState: { cookies: [], origins: [] },
        apiLog,
        consent: (): Promise<string> =>
          Promise.reject(new Error("Anonymous clients need no consent")),
        seed: seedDescriptor,
        orderKey: null,
        closeApi,
        freshAllowance,
        close,
      };
    }
    const signIn = await apiContext.post("/api/auth/dev/sign-in", {
      data: { email: DEV_EMAIL },
    });
    if (!signIn.ok())
      throw new Error(
        `the dev sign-in answered ${String(signIn.status())}: ${await signIn.text()}`,
      );
    const sampleOrder = await apiContext.post(
      "/api/v1/query",
      sampleQueryRequest(baseURL, { ...sampleOrderQuery(), page_size: 1 }),
    );
    const sample = await readSampleQuery(sampleOrder);
    const orderKey = sampleOrderKey(sample);
    python("seed-records", PROJECT, orderKey);
    const profile: unknown = await (await apiContext.get("/api/v1/me")).json();
    if (
      !isObject(profile) ||
      profile.kind !== "person" ||
      typeof profile.id !== "string"
    )
      throw new Error("The signed-in screenshot reader must be a person");
    python("inbox", profile.id);
    // /consent shows a client's request, so check:ui makes one as a connector
    // does: it registers itself and sends the person to authorize.
    const registered = await apiContext.post("/api/auth/oauth2/register", {
      data: {
        client_name: CONSENT_CLIENT,
        redirect_uris: ["https://check-ui.example/callback"],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code"],
        response_types: ["code"],
      },
    });
    const client: unknown = await registered.json();
    const clientId: unknown =
      typeof client === "object" && client !== null
        ? Reflect.get(client, "client_id")
        : undefined;
    if (typeof clientId !== "string")
      throw new Error(
        `registering a client answered ${String(registered.status())}`,
      );
    // A consent request expires within the run, so each shot makes its own.
    const consent = async (): Promise<string> => {
      const authorized = await apiContext.get(
        `/api/auth/oauth2/authorize?${new URLSearchParams({
          response_type: "code",
          client_id: clientId,
          redirect_uri: "https://check-ui.example/callback",
          scope: "metrics:read",
          state: "check-ui",
          resource: `${baseURL}/api/mcp`,
          code_challenge: createHash("sha256")
            .update(randomBytes(32).toString("base64url"))
            .digest("base64url"),
          code_challenge_method: "S256",
        }).toString()}`,
        { maxRedirects: 0 },
      );
      const address = new URL(authorized.headers().location ?? "", baseURL);
      if (address.pathname !== "/consent")
        throw new Error(
          `authorizing sent the person to ${address.pathname}, not /consent`,
        );
      return `${address.pathname}${address.search}`;
    };
    return {
      baseURL,
      storageState: await apiContext.storageState(),
      apiLog,
      consent,
      seed: seedDescriptor,
      orderKey,
      closeApi,
      freshAllowance,
      close,
    };
  } catch (error) {
    await runCleanup(() => {
      throw error;
    }, close);
    throw error;
  }
}

/**
 * The navigation waits for the brand and can arrive after the screen; its one
 * visible control is the side navigation's toggle or the phone bar's button.
 */
export async function navigation(page: Page) {
  await expect(
    page.getByRole("button", {
      name: /^(Open|Collapse|Expand) the navigation$/u,
    }),
  ).toBeVisible();
}

if (import.meta.main) {
  if (!process.send) throw new Error("The seeded stack requires an IPC parent");
  const closing = Promise.race([
    once(process, "message"),
    once(process, "disconnect"),
  ]);
  const stack = await startStack(process.argv[2] ?? "").catch(
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      if (process.connected) process.send?.({ error: message });
      throw new Error(message);
    },
  );
  await runCleanup(
    async () => {
      await stack.closeApi();
      if (process.connected) process.send?.(JSON.stringify(stack.seed));
      await closing;
    },
    () =>
      closeWithinDeadline(
        stack.close,
        CLEANUP_DEADLINE_MS,
        process.env.MB_WEB_SEED_LABEL,
        process.pid,
      ),
  );
  if (process.connected) process.disconnect();
}
