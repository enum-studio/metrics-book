import { execFileSync } from "node:child_process";

let excluded: Set<string> | undefined;

// An inherited GIT_DIR or GIT_INDEX_FILE would point a test's git at the shared
// repository, so tests run git without git's local variables.
export function gitEnvironment(root: string): NodeJS.ProcessEnv {
  excluded ??= new Set([
    ...execFileSync("git", ["rev-parse", "--local-env-vars"], {
      cwd: root,
      env: { PATH: process.env.PATH },
      encoding: "utf8",
    })
      .trim()
      .split("\n"),
    "GIT_NAMESPACE",
  ]);
  const local = excluded;
  return Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !local.has(name)),
  );
}
