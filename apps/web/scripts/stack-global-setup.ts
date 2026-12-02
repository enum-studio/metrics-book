import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { isObject } from "../../api/src/semantic/parse.ts";

export function seedFailure(message: string): Error {
  const error = new Error(message);
  // Vite cannot map the startup module's source; preserve the child's message.
  error.stack = `Error: ${message}`;
  return error;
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
    child.send("close");
    const code: unknown = (await exited)[0];
    if (code !== 0)
      throw seedFailure(`Web seed cleanup exited with ${String(code)}`);
  };
}
