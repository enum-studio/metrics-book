import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { basename } from "node:path";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse, stringify } from "yaml";
import { z } from "zod";
import {
  createSemanticEngine,
  type SemanticEngine,
} from "../src/semantic/engine.js";
import { databaseNetwork, databasePeerUrl, superuserUrl } from "./database.js";

const CHECKOUT = fileURLToPath(new URL("../../../", import.meta.url));
const SEMANTIC = join(CHECKOUT, "templates/ecommerce/semantic");
// The API and web tests and the report previews share this semantic build.
export let STATE = join(CHECKOUT, ".metrics_book/state/test/semantic");
const BUILD_SCRIPT = join(SEMANTIC, "scripts/dev_anfra.py");
const LOGS = join(CHECKOUT, ".metrics_book/state/test/anfra-logs");
// Running fixture containers, so a failed test can keep why anfra answered as it did.
/** The anfra container's CPU limit; the check scheduler reads it from here. */
export const ANFRA_SERVER_CPUS = "2.0";
/** CORE_ANFRA_SETTINGS of metrics_book.anfra_check.check: AQL compiler v2. */
export const CORE_ANFRA_SETTINGS = "aql:\n  compiler:\n    version: v2\n";

const live = new Set<string>();
const SIDECARS =
  "/home/anfra/.anfra:size=512m,uid=1000,gid=1000,mode=0700,exec";

const inspectionShape = z.array(
  z.object({
    Config: z.object({ User: z.string() }),
    HostConfig: z.object({
      ReadonlyRootfs: z.boolean(),
      CapDrop: z.array(z.string()),
      SecurityOpt: z.array(z.string()),
      Memory: z.number(),
      NanoCpus: z.number(),
      Tmpfs: z.record(z.string(), z.string()),
    }),
  }),
);

export type AnfraFixture = {
  /** This fixture's own container, for bounded failure probes. */
  container: string;
  origin: URL;
  engine: SemanticEngine;
  /** The published address, for a process that reads ANFRA_URL. */
  url: URL;
  inspect(): {
    user: string;
    readOnlyRootfs: boolean;
    droppedCapabilities: string[];
    securityOptions: string[];
    memoryBytes: number;
    nanoCpus: number;
    tmpfs: string[];
  };
  close(): void;
};

function run(command: string, commandArguments: string[]): string {
  const done = spawnSync(command, commandArguments, {
    cwd: CHECKOUT,
    encoding: "utf8",
  });
  if (done.status !== 0) {
    throw new Error(
      `${command} ${commandArguments.join(" ")} failed: ${done.stderr.slice(-2000)}`,
    );
  }
  return done.stdout.trim();
}

export function fixtureSemanticDigest(): string {
  return run("uv", [
    "run",
    "--frozen",
    "--no-sync",
    "python",
    "-m",
    "metrics_book.semantic_source",
    "digest",
    SEMANTIC,
  ]);
}

function anfraImage(): string {
  const compose: unknown = parse(
    readFileSync(join(CHECKOUT, "stack/compose.yml"), "utf8"),
  );
  const bases =
    typeof compose === "object" &&
    compose !== null &&
    "x-base-images" in compose
      ? compose["x-base-images"]
      : undefined;
  const image =
    typeof bases === "object" && bases !== null && "anfra" in bases
      ? bases.anfra
      : undefined;
  if (typeof image !== "string")
    throw new Error("stack/compose.yml names no anfra image");
  return image;
}

/**
 * docker run's arguments for anfra's health check and restart policy in
 * stack/compose.yml, so a test sees what the stack's Docker does.
 */
function composeRestart(): string[] {
  const compose = z
    .object({
      services: z.object({
        anfra: z.object({
          restart: z.string().optional(),
          healthcheck: z.object({
            test: z.tuple([z.literal("CMD-SHELL"), z.string()]),
            interval: z.string(),
            timeout: z.string(),
            retries: z.number(),
            start_period: z.string(),
          }),
        }),
      }),
      "x-hardened": z.object({ restart: z.string() }),
    })
    .parse(parse(readFileSync(join(CHECKOUT, "stack/compose.yml"), "utf8")));
  const { healthcheck, restart } = compose.services.anfra;
  return [
    "--restart",
    restart ?? compose["x-hardened"].restart,
    // Compose reads $$ as a literal $.
    "--health-cmd",
    healthcheck.test[1].replaceAll("$$", "$"),
    "--health-interval",
    healthcheck.interval,
    "--health-timeout",
    healthcheck.timeout,
    "--health-retries",
    String(healthcheck.retries),
    "--health-start-period",
    healthcheck.start_period,
  ];
}

/** The anfra version stack/compose.yml pins, such as 0.24.0. */
export function anfraVersion(): string {
  const version = /:([\w.-]+)@sha256:/.exec(anfraImage())?.[1];
  if (!version) throw new Error("stack/compose.yml pins no anfra version tag");
  return version;
}

/** Saves the log tail of every running anfra fixture and returns each file. */
export function keepAnfraLogs(test: string): string[] {
  mkdirSync(LOGS, { recursive: true });
  return [...live].map((container) => {
    const logs = spawnSync("docker", ["logs", "--tail", "300", container], {
      cwd: CHECKOUT,
      encoding: "utf8",
    });
    const path = join(LOGS, `${container}-${String(Date.now())}.log`);
    writeFileSync(
      path,
      `${test}\n--- stdout\n${logs.stdout}\n--- stderr\n${logs.stderr}`,
    );
    return path;
  });
}

export function prepareAnfraFixture(): string {
  const cached = process.env.MB_API_SEMANTIC_STATE;
  if (cached) {
    STATE = cached;
    return STATE;
  }
  const prepared = run("uv", [
    "run",
    "--frozen",
    "--no-sync",
    "python",
    "apps/web/scripts/check_ui_project.py",
    "api-semantic",
  ]);
  STATE = prepared.slice(prepared.lastIndexOf("\n") + 1);
  process.env.MB_API_SEMANTIC_STATE = STATE;
  return STATE;
}

/** This checkout's part of every fixture container name. */
export function checkoutName(): string {
  const worktree = basename(CHECKOUT)
    .toLowerCase()
    .replace(/[^a-z0-9_.-]/g, "-");
  const suffix = createHash("sha256")
    .update(CHECKOUT)
    .digest("hex")
    .slice(0, 8);
  return `${worktree.replaceAll("-", "_")}_${suffix}`;
}

/** The label every warm container of one Vitest run carries. */
export const RUN_LABEL = "metrics-book.api-run";

/**
 * The label mb dev clean reads: which checkout made a container, volume or
 * network. A leaked object whose checkout is gone, or older than its limit,
 * is removed; one without it never is.
 */
const CHECKOUT_LABEL = `org.metrics-book.test-checkout=${realpathSync(CHECKOUT)}`;

/**
 * The labels every test object of this checkout carries: the checkout, and
 * the owner whose end lets mb dev clean remove a running one. Started from a
 * Python test session (MB_TEST_DOCKER_*), as the report preview fixture is,
 * an object carries that session's run, owner and check run, as its own
 * objects do (test_resources.py), so the session's cleanup removes it.
 * Under Vitest alone, the owner is the Vitest process (vitest.config.ts).
 */
export function testLabels(): string[] {
  const session = process.env.MB_TEST_DOCKER_CHECKOUT
    ? {
        "org.metrics-book.test-run": process.env.MB_TEST_DOCKER_RUN_ID,
        "org.metrics-book.test-owner": process.env.MB_TEST_DOCKER_OWNER,
        "org.metrics-book.check-run": process.env.MB_CHECK_DOCKER_RUN_ID,
      }
    : { "org.metrics-book.test-owner": process.env.MB_API_RUN_OWNER };
  return [
    CHECKOUT_LABEL,
    ...Object.entries(session)
      .filter((entry): entry is [string, string] => Boolean(entry[1]))
      .map(([key, value]) => `${key}=${value}`),
  ];
}

/** testLabels() as docker --label arguments. */
export function testLabelArguments(): string[] {
  return testLabels().flatMap((label) => ["--label", label]);
}

function engineFor(url: URL): SemanticEngine {
  return createSemanticEngine({
    weekStarts: "monday",
    anfraUrl: url,
    timeoutMs: 30_000,
  });
}

function fixtureOver(
  container: string,
  url: URL,
  close: () => void,
): AnfraFixture {
  let closed = false;
  return {
    container,
    origin: new URL(url.href),
    engine: engineFor(url),
    url,
    inspect() {
      if (closed) throw new Error("anfra fixture is closed");
      const [running] = inspectionShape.parse(
        JSON.parse(run("docker", ["inspect", container])),
      );
      if (running === undefined)
        throw new Error("docker inspect returned no anfra container");
      return {
        user: running.Config.User,
        readOnlyRootfs: running.HostConfig.ReadonlyRootfs,
        droppedCapabilities: running.HostConfig.CapDrop,
        securityOptions: running.HostConfig.SecurityOpt,
        memoryBytes: running.HostConfig.Memory,
        nanoCpus: running.HostConfig.NanoCpus,
        tmpfs: Object.keys(running.HostConfig.Tmpfs),
      };
    },
    close() {
      if (closed) return;
      closed = true;
      close();
    },
  };
}

function publishedUrl(container: string): URL {
  const published = run("docker", ["port", container, "7878/tcp"]).split(
    "\n",
  )[0];
  return new URL(`http://${String(published)}`);
}

let warm: Promise<{ container: string; url: URL }> | undefined;

/**
 * The Vitest worker's warm anfra. The first file in a worker that asks starts
 * it; every later file in that worker reuses it, found by its name, and gets
 * an engine of its own. The run's global teardown removes it
 * (`removeWarmAnfra`). It serves the API semantic state with the stack's data
 * sources, read-only, so no caller can change what another reads.
 *
 * Never pause, stop, restart or rename it. A test whose proof is about
 * anfra's own container, its failure or its data sources starts its own with
 * startAnfraFixture.
 */
export async function warmAnfraFixture(): Promise<AnfraFixture> {
  const runId = process.env.MB_API_RUN_ID;
  const slot = process.env.VITEST_POOL_ID;
  if (!runId || !/^[a-f0-9]{32}$/.test(runId) || !slot || !/^\d+$/.test(slot))
    throw new Error(
      "warm anfra belongs to a Vitest worker of an API run; use startAnfraFixture",
    );
  warm ??= (async () => {
    const name = `mb_anfra_${checkoutName()}_warm_${runId.slice(0, 12)}_${slot}`;
    const found = spawnSync(
      "docker",
      ["inspect", "--format", "{{.State.Running}}", name],
      { cwd: CHECKOUT, encoding: "utf8" },
    );
    if (found.status === 0 && found.stdout.trim() === "true") {
      live.add(name);
      const url = publishedUrl(name);
      const status = await engineFor(url).status();
      if (!status.ok)
        throw new Error(
          `warm anfra ${name} stopped answering; a test paused, stopped or broke a shared container`,
        );
      return { container: name, url };
    }
    if (found.status === 0) run("docker", ["rm", "--force", "--volumes", name]);
    prepareAnfraFixture();
    const repo = join(CHECKOUT, ".metrics_book/state/test/anfra-warm", name);
    rmSync(repo, { recursive: true, force: true });
    mkdirSync(repo, { recursive: true });
    const started = await launch({
      name,
      state: STATE,
      repo,
      labels: [`${RUN_LABEL}=${runId}`],
    });
    return { container: started.container, url: started.url };
  })();
  const { container, url } = await warm;
  return fixtureOver(container, url, () => undefined);
}

/** Removes every warm anfra of one API run and its repository copies. */
export function removeWarmAnfra(runId: string): void {
  const containers = run("docker", [
    "ps",
    "--all",
    "--quiet",
    "--filter",
    `label=${RUN_LABEL}=${runId}`,
  ])
    .split("\n")
    .filter((id) => id !== "");
  if (containers.length > 0)
    run("docker", ["rm", "--force", "--volumes", ...containers]);
  const prefix = `mb_anfra_${checkoutName()}_warm_${runId.slice(0, 12)}_`;
  const root = join(CHECKOUT, ".metrics_book/state/test/anfra-warm");
  if (!existsSync(root)) return;
  for (const entry of readdirSync(root, { withFileTypes: true }).filter(
    (entry) => entry.name.startsWith(prefix),
  ))
    rmSync(join(root, entry.name), { recursive: true, force: true });
}

/**
 * A container of this test's own, for a proof about anfra's own container:
 * pausing or stopping it, or other data sources. Every other test reads the
 * worker's warm anfra (warmAnfraFixture), which is started by the same launch,
 * so engine.test.ts checks the hardening on the warm container.
 */
export async function startAnfraFixture(
  purpose: "engine" | "rest" | "mcp" | "cli" | "ui",
  dataSources?: string,
  repositoryVolume = false,
  options: {
    anfraConfig?: string;
    semanticRoot?: string;
    network?: string;
    /** Labels beside testLabels(), such as the web seed's own. */
    labels?: string[];
    /**
     * Docker runs anfra's health check from stack/compose.yml and starts
     * anfra again when it stops, as the stack's restart policy does.
     */
    restartLikeCompose?: boolean;
  } = {},
): Promise<AnfraFixture> {
  const state = prepareAnfraFixture();
  const repo = mkdtempSync(
    join(CHECKOUT, `.metrics_book/state/${purpose}-anfra-`),
  );
  const name = `mb_anfra_${checkoutName()}_${purpose}_${randomUUID().slice(0, 8)}`;
  try {
    const { container, url, volume } = await launch({
      name,
      state,
      repo,
      dataSources,
      repositoryVolume,
      network: options.network,
      anfraConfig: options.anfraConfig,
      semanticRoot: options.semanticRoot,
      labels: options.labels,
      restartLikeCompose: options.restartLikeCompose,
    });
    return fixtureOver(container, url, () => {
      live.delete(container);
      run("docker", ["rm", "--force", "--volumes", container]);
      if (volume !== undefined) run("docker", ["volume", "rm", volume]);
      rmSync(repo, { recursive: true, force: true });
    });
  } catch (error) {
    rmSync(repo, { recursive: true, force: true });
    throw error;
  }
}

/**
 * An anfra of this test's own over the template's semantic files with `aml`
 * added inside the `dataset` definition, as a project's own definitions in
 * git would add it, over the template's DuckDB marts.
 */
export const startAnfraFixtureWithDefinitions = (
  dataset: string,
  aml: string,
): Promise<AnfraFixture> =>
  startAnfraFixtureWithSemantics((root) => {
    const file = join(root, "datasets", `${dataset}.dataset.aml`);
    const text = readFileSync(file, "utf8").trimEnd();
    if (!text.endsWith("}")) throw new Error(`${file} does not end in }`);
    writeFileSync(file, `${text.slice(0, -1)}\n${aml}\n}\n`);
  });

/**
 * The same over the template's semantic files as `change` leaves them in their
 * folder, on the template's DuckDB marts or as `start` serves that folder.
 */
export async function startAnfraFixtureWithSemantics(
  change: (root: string) => void,
  start = (semanticRoot: string): Promise<AnfraFixture> =>
    startAnfraFixture("engine", undefined, false, { semanticRoot }),
): Promise<AnfraFixture> {
  const root = mkdtempSync(
    join(CHECKOUT, ".metrics_book/state/anfra-definitions-"),
  );
  try {
    for (const part of ["models", "datasets"])
      cpSync(join(SEMANTIC, part), join(root, part), { recursive: true });
    change(root);
    const fixture = await start(root);
    return {
      ...fixture,
      close() {
        try {
          fixture.close();
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      },
    };
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

/** The read-only login anfra uses on a test database; the caller grants to it. */
export const SOURCE_READER = "anfra_source_reader";
const SOURCE_READER_PASSWORD = "anfra_source_reader_test";

export const createSourceReader = `do $$ begin
  create role ${SOURCE_READER} login password '${SOURCE_READER_PASSWORD}';
exception when duplicate_object then null;
end $$`;

/** Serve tables created in the caller's isolated Postgres test database. */
export async function startPostgresWarehouseAnfraFixture(
  databaseName: string,
  semanticRoot?: string,
): Promise<AnfraFixture> {
  if (!/^api_[a-f0-9]{32}_worker_\d+$/u.test(databaseName))
    throw new Error("Requires the isolated API worker database");
  const reader = new URL(superuserUrl());
  reader.username = SOURCE_READER;
  reader.password = SOURCE_READER_PASSWORD;
  const connection = new URL(databasePeerUrl(reader.href, "postgres"));
  const directory = mkdtempSync(
    join(CHECKOUT, ".metrics_book/state/anfra-postgres-"),
  );
  const dataSources = join(directory, "data_sources.yml");
  const removeDataSources = () => {
    rmSync(directory, { recursive: true, force: true });
  };
  try {
    writeFileSync(
      dataSources,
      stringify({
        data_sources: {
          serve: {
            type: "postgresql",
            connection: {
              host: connection.hostname,
              port: 5432,
              user: connection.username,
              password: decodeURIComponent(connection.password),
              dbname: databaseName,
            },
          },
        },
      }),
      { mode: 0o600 },
    );
    const fixture = await startAnfraFixture("engine", dataSources, false, {
      network: databaseNetwork(),
      ...(semanticRoot !== undefined && { semanticRoot }),
    });
    return {
      ...fixture,
      close() {
        try {
          fixture.close();
        } finally {
          removeDataSources();
        }
      },
    };
  } catch (error) {
    removeDataSources();
    throw error;
  }
}

/** Serve tables these statements create in a DuckDB file of the test's own. */
export async function startDuckdbWarehouseAnfraFixture(
  statements: readonly string[],
): Promise<AnfraFixture> {
  const state = prepareAnfraFixture();
  const directory = mkdtempSync(
    join(CHECKOUT, ".metrics_book/state/anfra-duckdb-"),
  );
  const removeDirectory = () => {
    rmSync(directory, { recursive: true, force: true });
  };
  try {
    const served = z
      .object({
        data_sources: z.object({
          serve: z.object({
            type: z.literal("duckdb"),
            connection: z.object({ path: z.string() }),
          }),
        }),
      })
      .parse(
        parse(
          readFileSync(join(state, "anfra_config/data_sources.yml"), "utf8"),
        ),
      );
    const { serve } = served.data_sources;
    // The stack's own options, read-only among them, on this file.
    const options = serve.connection.path.replace(/^[^?]*/u, "");
    const file = join(directory, "serve.duckdb");
    run("uv", [
      "run",
      "--frozen",
      "--no-sync",
      "python",
      "-c",
      "import duckdb, json, sys\nwith duckdb.connect(sys.argv[1]) as c:\n  for s in json.loads(sys.argv[2]): c.execute(s)",
      file,
      JSON.stringify(statements),
    ]);
    // anfra's uid 1000 reads the mounted folder through the other-read bits.
    chmodSync(directory, 0o755);
    chmodSync(file, 0o644);
    writeFileSync(
      join(directory, "data_sources.yml"),
      stringify({
        data_sources: {
          serve: { ...serve, connection: { path: `${file}${options}` } },
        },
      }),
    );
    const fixture = await startAnfraFixture("engine", undefined, false, {
      anfraConfig: directory,
    });
    return {
      ...fixture,
      close() {
        try {
          fixture.close();
        } finally {
          removeDirectory();
        }
      },
    };
  } catch (error) {
    removeDirectory();
    throw error;
  }
}

/**
 * Starts one anfra over a copy of the template's semantic files in repo and
 * waits until it serves a nonempty catalog. On failure it removes what it made
 * except repo, which the caller owns.
 */
async function launch(options: {
  name: string;
  state: string;
  repo: string;
  dataSources?: string;
  repositoryVolume?: boolean;
  labels?: string[];
  network?: string;
  anfraConfig?: string;
  semanticRoot?: string;
  restartLikeCompose?: boolean;
}): Promise<{ container: string; url: URL; volume?: string }> {
  const { name, state, repo } = options;
  const anfraConfig = options.anfraConfig ?? join(state, "anfra_config");
  const marts = join(state, "build/marts");
  const dataSources =
    options.dataSources ?? join(anfraConfig, "data_sources.yml");
  let container: string | undefined;
  let volume: string | undefined;
  let seed: string | undefined;
  try {
    chmodSync(repo, 0o755);
    for (const part of ["models", "datasets"])
      cpSync(join(options.semanticRoot ?? SEMANTIC, part), join(repo, part), {
        recursive: true,
      });
    run("uv", [
      "run",
      "--frozen",
      "--no-sync",
      "python",
      "-m",
      "metrics_book.semantic_source",
      "prepare",
      repo,
    ]);
    mkdirSync(join(repo, "apps/fixtures"), { recursive: true });
    cpSync(
      join(CHECKOUT, "stack/testkit/fixtures/reports/ecommerce"),
      join(repo, "apps/fixtures/ecommerce"),
      { recursive: true },
    );
    // As in the anfra image, .anfra holds the stack's data_sources.yml and the
    // core's config.yml.
    mkdirSync(join(repo, ".anfra"));
    cpSync(dataSources, join(repo, ".anfra/data_sources.yml"));
    // The state copy is 0640. docker cp makes the volume copy root-owned, so
    // anfra's uid 1000 reads it only through the other-read bit.
    chmodSync(join(repo, ".anfra/data_sources.yml"), 0o644);
    // The core's anfra settings, as stack/project/anfra.Dockerfile bakes them
    // (CORE_ANFRA_SETTINGS in metrics_book.anfra_check.check).
    writeFileSync(join(repo, ".anfra/config.yml"), CORE_ANFRA_SETTINGS);
    chmodSync(join(repo, ".anfra/config.yml"), 0o644);

    if (options.repositoryVolume) {
      // Keep repeated compiler file checks inside Docker rather than the host mount.
      volume = name;
      run("docker", ["volume", "create", ...testLabelArguments(), volume]);
      seed = run("docker", [
        "create",
        ...testLabelArguments(),
        "--name",
        `${name}-seed`,
        "--network",
        "none",
        "--read-only",
        "--user",
        "1000:1000",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges:true",
        "--memory",
        "2g",
        "--cpus",
        "2.0",
        "--volume",
        `${volume}:/repo`,
        anfraImage(),
      ]);
      run("docker", ["cp", `${repo}/.`, `${seed}:/repo`]);
      run("docker", ["rm", seed]);
      seed = undefined;
    }
    container = run("docker", [
      "run",
      "--pids-limit",
      "512",
      "--init",
      "--detach",
      ...(options.restartLikeCompose ? composeRestart() : ["--rm"]),
      "--name",
      name,
      ...(options.network ? ["--network", options.network] : []),
      ...[...testLabels(), ...(options.labels ?? [])].flatMap((label) => [
        "--label",
        label,
      ]),
      "--publish",
      "127.0.0.1::7878",
      "--read-only",
      "--user",
      "1000:1000",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges:true",
      "--memory",
      "2g",
      "--cpus",
      ANFRA_SERVER_CPUS,
      "--tmpfs",
      "/tmp:size=64m",
      "--tmpfs",
      SIDECARS,
      "--volume",
      `${volume ?? repo}:/repo:ro`,
      "--volume",
      `${anfraConfig}:${anfraConfig}:ro`,
      "--volume",
      `${marts}:${marts}:ro`,
      "--workdir",
      "/repo",
      "--env",
      "ANFRA_QUERY_CACHE_ENABLED=0",
      // The engine the stack serves with, its library unpacked where /tmp's
      // noexec does not reach; a project image holds the library instead.
      "--env",
      "ANFRA_NODE_ENV_ANFRA_AML_ENGINE=rust",
      "--env",
      "ANFRA_NODE_ENV_ANFRA_WORKERS=1",
      "--env",
      "ANFRA_NODE_ENV_TMPDIR=/home/anfra/.anfra",
      anfraImage(),
      "serve",
      "--addr",
      "0.0.0.0:7878",
    ]);
    live.add(container);
    const url = publishedUrl(container);
    const engine = engineFor(url);
    for (let attempt = 0; ; attempt += 1) {
      const status = await engine.status().catch((error: unknown) => {
        if (attempt === 120) throw error;
        return { ok: false };
      });
      if (status.ok) break;
      await new Promise((wait) => setTimeout(wait, 500));
    }

    const sample = await engine.query(
      {
        kind: "person",
        id: "anfra_fixture",
        roles: ["viewer"],
        attributes: {},
        via: "api",
        client_id: null,
      },
      {
        dataset: "ecommerce_sales",
        aql: "explore { measures { number_of_orders } }",
        limit: 1,
        answerMaxBytes: 64 * 1024,
      },
    );
    const orders = sample.result.records[0]?.[0];
    if (
      typeof orders !== "string" ||
      !Number.isFinite(Number(orders)) ||
      Number(orders) <= 0
    )
      throw new Error(
        `anfra fixture has an empty served catalog; rebuild with uv run python ${BUILD_SCRIPT} build --state ${state}`,
      );
    return { container, url, volume };
  } catch (error) {
    if (seed !== undefined) run("docker", ["rm", seed]);
    if (container !== undefined) {
      live.delete(container);
      run("docker", ["rm", "--force", "--volumes", container]);
    }
    if (volume !== undefined) run("docker", ["volume", "rm", volume]);
    throw error;
  }
}
