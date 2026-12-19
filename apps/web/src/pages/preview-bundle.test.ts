// @vitest-environment node
import { fileURLToPath } from "node:url";
import { build, type Rolldown } from "vite";
import { expect, it } from "vitest";

const root = fileURLToPath(new URL("../..", import.meta.url));

/** The isolated renderer's script, as vite.page-preview.config.ts builds it. */
async function previewScript() {
  const built = (await build({
    root,
    configFile: `${root}/vite.page-preview.config.ts`,
    logLevel: "error",
    build: { write: false },
  })) as Rolldown.RolldownOutput;
  return built.output
    .flatMap((item) => (item.type === "chunk" ? [item.code] : []))
    .join("\n");
}

// The renderer's browser draws one page and its one read. A shell, person or
// settings route in its bundle means a block imported a query of the app
// shell; report_previews_security_test.py holds the built bundle to the same.
it("keeps the app shell's routes out of the page preview bundle", async () => {
  const script = await previewScript();
  const found = [
    "/api/v1/shell",
    "/api/v1/me",
    "/admin/people",
    "/admin/access",
    "/settings/connections",
  ].filter((route) =>
    new RegExp(`["\`]${route.replaceAll("/", "\\/")}["\`/]`, "u").test(script),
  );
  expect(found).toEqual([]);
}, 60_000);
