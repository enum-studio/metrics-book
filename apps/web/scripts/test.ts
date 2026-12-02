import { spawnSync } from "node:child_process";

// pnpm 11 preserves the separator; Vitest 5 ignores filters after it.
const args = process.argv.slice(2);
if (args[0] === "--") args.shift();
const result = spawnSync("vitest", ["run", ...args], { stdio: "inherit" });
if (result.error) throw result.error;
process.exit(result.status ?? 1);
