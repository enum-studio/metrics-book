import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { expect, it } from "vitest";

// mb check runs this package's tsc and Vitest, not its build: this test is
// what proves `pnpm build` still bundles the example with the client.
it("builds the example into a static site", async () => {
  const outDir = mkdtempSync(join(tmpdir(), "custom-frontend-"));
  try {
    await build({
      root: fileURLToPath(new URL("..", import.meta.url)),
      logLevel: "silent",
      build: { outDir, emptyOutDir: true },
    });
    expect(existsSync(join(outDir, "index.html"))).toBe(true);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});
