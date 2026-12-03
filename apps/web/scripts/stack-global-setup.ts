import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { isObject } from "../../api/src/semantic/parse.ts";

export function seedFailure(message: string): Error {
  const error = new Error(message);
  // Vite cannot map the startup module's source; preserve the child's message.
  error.stack = `Error: ${message}`;
  return error;
}

// The seed's cleanup stops the api, anfra and the database clone. Under a
// loaded Docker engine it once outlived the check's own deadline, so the
// teardown gives it this long and then stops the seed.
export const CLEANUP_DEADLINE_MS = 120_000;
// Starting the seeded stack takes under two minutes on a quiet machine; a hang
// there must not take the whole 1,800 second check deadline.
export const SETUP_DEADLINE_MS = 600_000;

/** The label the seed's containers carry, unique to this setup. */
export const SEED_LABEL_KEY = "org.metrics-book.web-seed";

export interface StopDependencies {
  kill: (pid: number, signal: NodeJS.Signals) => void;
  docker: (args: string[]) => string;
}

const system: StopDependencies = {
  kill: (pid, signal) => process.kill(pid, signal),
  docker: (args) => execFileSync("docker", args, { encoding: "utf8" }),
};

/** Removes the containers labelled as one seed's; returns what failed. */
export function removeSeedContainers(
  label: string,
  dependencies: StopDependencies = system,
): string[] {
  try {
    const ids = dependencies
      .docker(["ps", "--all", "--quiet", "--filter", `label=${label}`])
      .split("\n")
      .filter(Boolean);
    if (ids.length > 0)
      dependencies.docker(["rm", "--force", "--volumes", ...ids]);
    return [];
  } catch (error) {
    return [`docker: ${(error as Error).message}`];
  }
}

/**
 * Runs the seed's own close, bounded. The seed leads its own process group, so
 * the check's deadline kill does not reach it; when its parent dies and the
 * close then hangs, it removes its labelled containers and kills its own group
 * so nothing outlives the check.
 */
export async function closeWithinDeadline(
  close: () => unknown,
  deadlineMs: number,
  label: string | undefined,
  pid: number,
  dependencies: StopDependencies = system,
): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<true>((resolve) => {
    timer = setTimeout(() => {
      resolve(true);
    }, deadlineMs);
  });
  const outcome = await Promise.race([
    Promise.resolve().then(close),
    expired,
  ]).finally(() => {
    clearTimeout(timer);
  });
  if (outcome !== true) return;
  if (label !== undefined) removeSeedContainers(label, dependencies);
  dependencies.kill(-pid, "SIGKILL");
}

/**
 * Kills the seed's process group, so its docker calls and stack.close stop
 * with it, then removes the containers labelled as this seed's. Returns what
 * could not be done, so the caller's failure says so.
 */
export function stopSeed(
  pid: number | undefined,
  label: string,
  dependencies: StopDependencies = system,
): string[] {
  const problems: string[] = [];
  if (pid !== undefined) {
    try {
      dependencies.kill(-pid, "SIGKILL");
    } catch (error) {
      // ESRCH: the group has already exited.
      if ((error as NodeJS.ErrnoException).code !== "ESRCH")
        problems.push(`kill: ${(error as Error).message}`);
    }
  }
  problems.push(...removeSeedContainers(label, dependencies));
  return problems;
}

const DEADLINE = Symbol("deadline");

/** Resolves with `work`, or calls `stop` and rejects at the deadline. */
export async function withinDeadline<T>(
  work: Promise<T>,
  deadlineMs: number,
  stop: () => string[],
  what: string,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<typeof DEADLINE>((resolve) => {
    timer = setTimeout(() => {
      resolve(DEADLINE);
    }, deadlineMs);
  });
  const outcome = await Promise.race([work, deadline]).finally(() => {
    clearTimeout(timer);
  });
  if (outcome === DEADLINE) {
    const problems = stop();
    throw seedFailure(
      `${what} within ${String(deadlineMs / 1000)} s` +
        (problems.length > 0
          ? `; stopping it failed: ${problems.join("; ")}`
          : ""),
    );
  }
  return outcome;
}

/** Waits for the seed to exit, stopping it at the deadline. */
export async function awaitCleanup(
  stop: () => string[],
  exited: Promise<unknown[]>,
  deadlineMs = CLEANUP_DEADLINE_MS,
): Promise<void> {
  const [code] = await withinDeadline(
    exited,
    deadlineMs,
    stop,
    "Web seed cleanup did not exit",
  );
  if (code !== 0)
    throw seedFailure(`Web seed cleanup exited with ${String(code)}`);
}

/**
 * Starts the seed detached, so it leads its own process group, with the label
 * its containers carry in its environment: stopSeed relies on both.
 */
export function spawnSeed(
  root: string,
  label: string,
  start: typeof spawn = spawn,
): ChildProcess {
  return start(
    process.execPath,
    [
      "--import",
      `${root}/apps/api/node_modules/tsx/dist/loader.mjs`,
      fileURLToPath(new URL("./check-ui-stack.ts", import.meta.url)),
      `${root}/apps/web/dist`,
    ],
    {
      cwd: root,
      env: { ...process.env, MB_WEB_SEEDING: "1", MB_WEB_SEED_LABEL: label },
      stdio: ["ignore", "inherit", "inherit", "ipc"],
      detached: true,
    },
  );
}

export default async function buildWebApp() {
  const root = fileURLToPath(new URL("../../..", import.meta.url));
  execFileSync("pnpm", ["--filter", "@metrics-book/web", "build"], {
    cwd: root,
    env: { ...process.env, NODE_ENV: "production" },
    stdio: "inherit",
  });
  const label = `${SEED_LABEL_KEY}=${randomUUID()}`;
  // Playwright's setup runs under Node rather than Vite's main module loader.
  // Detached, the seed leads its own process group, which a deadline kills
  // whole. If this process dies first, the seed's IPC channel disconnects and
  // the seed closes its stack itself.
  const child = spawnSeed(root, label);
  const stop = () => stopSeed(child.pid, label);
  const exited = once(child, "exit");
  const started = new Promise<string>((resolve, reject) => {
    child.once("message", (seed: unknown) => {
      if (isObject(seed) && typeof seed.error === "string")
        reject(seedFailure(seed.error));
      else if (typeof seed !== "string")
        reject(seedFailure("Invalid web seed descriptor"));
      else resolve(seed);
    });
    child.once("error", (error) => {
      reject(seedFailure(error.message));
    });
    child.once("exit", (code) => {
      reject(seedFailure(`Web seed exited with ${String(code)}`));
    });
  });
  process.env.MB_WEB_SEEDED_STACK = await withinDeadline(
    started,
    SETUP_DEADLINE_MS,
    stop,
    "Web seed setup did not finish",
  );
  return async () => {
    delete process.env.MB_WEB_SEEDED_STACK;
    if (child.connected) child.send("close");
    await awaitCleanup(stop, exited);
  };
}
