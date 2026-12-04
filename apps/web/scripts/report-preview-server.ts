import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { request } from "@playwright/test";
import { roleUrl, startStack } from "./check-ui-stack.ts";
import { loadReportCatalog } from "../../api/src/access/report-catalog.ts";
import { deadlinedPool } from "../../api/src/services/deadlined-pool.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const output = process.argv[2];
const publicKey: unknown = JSON.parse(
  readFileSync(process.argv[3] ?? "", "utf8"),
);
if (!output) throw new Error("A fixture output path is required");
let project = "";
const stack = await startStack(
  process.env.MB_PREVIEW_SPA_DIR ?? join(root, "apps/web/dist"),
  (folder) => {
    project = folder;
    const brandPath = join(folder, "brand/brand.json");
    const brand: unknown = JSON.parse(readFileSync(brandPath, "utf8"));
    if (typeof brand !== "object" || brand === null)
      throw new Error("Missing fixture brand");
    writeFileSync(
      brandPath,
      JSON.stringify({ ...brand, locale: "da-DK", currency: "DKK" }),
    );
    const reports = [...loadReportCatalog(folder).values()].map((report) => ({
      ...report,
      audience: report.path.endsWith("/executive/profit.html")
        ? ["admin"]
        : report.audience,
    }));
    writeFileSync(
      join(folder, "catalog/reports.json"),
      JSON.stringify({ reports }),
    );
    const accounts = join(folder, "access/service_accounts.yml");
    writeFileSync(
      accounts,
      `- name: report_preview
  owner: data@example.com
  roles: [viewer, finance_viewer, no_access]
  attributes: {}
  credential_kinds: [key_pair]
  max_key_age_days: 90
`,
    );
  },
  false,
  false,
  "report_previews",
);
const context = await request.newContext({
  baseURL: stack.baseURL,
  storageState: stack.storageState,
});
const uploaded = await context.post(
  "/api/v1/admin/service-accounts/report_preview/keys",
  { data: publicKey, headers: { origin: stack.baseURL } },
);
if (uploaded.status() !== 201)
  throw new Error(`Key enrollment failed: ${String(uploaded.status())}`);
const pool = deadlinedPool(roleUrl("migrator"));
const before = await pool.query<{ id: number }>(
  "select coalesce(max(id),0) as id from audit_event",
);
mkdirSync(join(root, ".metrics_book/state/i-6diz"), { recursive: true });
writeFileSync(
  output,
  JSON.stringify({
    origin: stack.baseURL,
    project,
    api_log: stack.apiLog,
    server_pid: process.pid,
    database_port: new URL(roleUrl("jobs_rw")).port,
    database_name: new URL(roleUrl("jobs_rw")).pathname.slice(1),
    git_sha: (await import("node:child_process"))
      .execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: root,
        encoding: "utf8",
      })
      .trim(),
    audit_after: before.rows[0]?.id,
  }),
);
await new Promise<void>((resolve) => {
  process.once("SIGTERM", resolve);
  process.once("SIGINT", resolve);
});
await context.dispose();
await pool.end();
await stack.close();
