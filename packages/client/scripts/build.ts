import { execFileSync } from "node:child_process";
import { copyFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";

// dist/ is what npm ships: tsc compiles src/, and the generated schema.d.ts,
// which tsc reads but never emits, is copied beside the declarations.
const root = fileURLToPath(new URL("..", import.meta.url));
rmSync(`${root}dist`, { recursive: true, force: true });
execFileSync("tsc", ["--project", "tsconfig.build.json"], {
  cwd: root,
  stdio: "inherit",
});
copyFileSync(`${root}src/schema.d.ts`, `${root}dist/schema.d.ts`);
