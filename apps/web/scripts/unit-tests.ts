import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { unitFiles } from "./unit-files.ts";

// unit-tests.ts plain|browser [vitest options]: one half of the unit tests.
const [half, ...options] = process.argv.slice(2);
if (half !== "plain" && half !== "browser") {
  console.error("Name the half to run: plain or browser");
  process.exit(2);
}
const root = fileURLToPath(new URL("..", import.meta.url));
const files = unitFiles(root)[half];
console.log(`${String(files.length)} ${half} unit test files`);
const result = spawnSync(
  "vitest",
  ["run", "--project", "unit", ...options, ...files],
  { cwd: root, stdio: "inherit" },
);
if (result.error) throw result.error;
process.exit(result.status ?? 1);
