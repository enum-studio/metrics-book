import { type ChildProcess, execFileSync, spawn } from "node:child_process";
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
// teardown gives it this long and then kills the seed.
export const CLEANUP_DEADLINE_MS = 120_000;

/** Waits for the seed to exit, killing it at the deadline. */
export async function awaitCleanup(
  child: Pick<ChildProcess, "kill">,
  exited: Promise<unknown[]>,
  deadlineMs = CLEANUP_DEADLINE_MS,
): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<"deadline">((resolve) => {
    timer = setTimeout(() => {
      resolve("deadline");
    }, deadlineMs);
  });
  const outcome = await Promise.race([exited, deadline]).finally(() => {
    clearTimeout(timer);
  });
  if (outcome === "deadline") {
    child.kill("SIGKILL");
    throw seedFailure(
      `Web seed cleanup did not exit within ${String(deadlineMs / 1000)} s`,
    );
  }
  const code: unknown = outcome[0];
  if (code !== 0)
    throw seedFailure(`Web seed cleanup exited with ${String(code)}`);
}

export default async function buildWebApp() {
  const root = fileURLToPath(new URL("../../..", import.meta.url));
  execFileSync("pnpm", ["--filter", "@metrics-book/web", "build"], {
    cwd: root,
    env: { ...process.env, NODE_ENV: "production" },
    stdio: "inherit",
  });
  // Playwright's setup runs under Node rather than Vite's main module loader.
  const child = spawn(
    process.execPath,
    [
      "--import",
      `${root}/apps/api/node_modules/tsx/dist/loader.mjs`,
      fileURLToPath(new URL("./check-ui-stack.ts", import.meta.url)),
      `${root}/apps/web/dist`,
    ],
    {
      cwd: root,
      env: { ...process.env, MB_WEB_SEEDING: "1" },
      stdio: ["ignore", "inherit", "inherit", "ipc"],
    },
  );
  const exited = once(child, "exit");
  process.env.MB_WEB_SEEDED_STACK = await new Promise<string>(
    (resolve, reject) => {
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
    },
  );
  return async () => {
    delete process.env.MB_WEB_SEEDED_STACK;
    if (child.connected) child.send("close");
    await awaitCleanup(child, exited);
  };
}
