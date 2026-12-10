import { execFileSync } from "node:child_process";
import { copyFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";

// dist/ is what npm ships: tsc compiles src/, and the generated schema.d.ts,
// which tsc reads but never emits, is copied beside the declarations. The API's
// OpenAPI document is copied too, as the export
// `@metrics-book/client/openapi.json`, so a frontend can run openapi-typescript
// (or any generator) on a file from node_modules, with no credential.
// src/package.test.ts packs the package and checks the copy against the api's.
const root = fileURLToPath(new URL("..", import.meta.url));
const document = fileURLToPath(
  new URL("../../../apps/api/openapi.json", import.meta.url),
);
rmSync(`${root}dist`, { recursive: true, force: true });
execFileSync("tsc", ["--project", "tsconfig.build.json"], {
  cwd: root,
  stdio: "inherit",
});
copyFileSync(`${root}src/schema.d.ts`, `${root}dist/schema.d.ts`);
copyFileSync(document, `${root}dist/openapi.json`);
