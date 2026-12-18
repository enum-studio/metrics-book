import { randomUUID, createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { z } from "zod";
import { startCerbosPolicy } from "../../test/cerbos-policy.js";
import {
  startCliStack,
  opsTestQuery,
  credentialState,
} from "../../test/cli/cli-stack.js";
import type { PageCatalog } from "../access/page-catalog.js";
import { STANDARD_LAYOUT } from "../../test/page-layouts.js";

const pages: PageCatalog = {
  shell: {
    groups: [{ name: "Finance", pages: ["group-hidden"] }],
    filters: [],
    exports: [],
    csv: true,
  },
  pages: [
    "overview",
    "hidden",
    "group-hidden",
    "cross-role",
    "hidden/tab",
    "group-hidden/tab",
  ].map((path) => ({
    path,
    title: path,
    subtitle: "",
    // Each sub page is everyone's; only its parent hides it.
    parent: path.endsWith("/tab") ? path.slice(0, -"/tab".length) : null,
    subpages: ["hidden", "group-hidden"].includes(path) ? [`${path}/tab`] : [],
    tab: path,
    kind: "dashboard",
    layout_definition: STANDARD_LAYOUT,
    parameter: null,
    dimension: null,
    filters: [],
    exports: [],
    csv: true,
    audience:
      path === "hidden"
        ? ["finance_viewer"]
        : path === "group-hidden"
          ? ["viewer"]
          : path === "cross-role"
            ? ["viewer", "sales_viewer"]
            : "everyone",
    sections: [{ blocks: [{ prose: { text: "Overview" } }] }],
  })),
  actions: [],
  record_types: [],
  connections: [],
  alert_rules: [],
};
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/ZfoAAAAASUVORK5CYII=",
  "base64",
);

it("keeps hidden, missing, stale and unfinished previews identical and downloads the stored PNG through the real CLI", async () => {
  const policy = startCerbosPolicy({
    "page.yaml": `
    - actions: [view]
      effect: EFFECT_DENY
      roles: [viewer]
      condition:
        match:
          expr: R.attr.group == "Finance"
`,
  });
  const stack = await startCliStack({
    pages,
    access: true,
    cerbosUrl: policy.url,
  });
  const directory = await mkdtemp(
    join(import.meta.dirname, "../../../../.metrics_book/state/page-download-"),
  );
  const run = randomUUID();
  try {
    await opsTestQuery(
      stack,
      "insert into run(id,job,trigger,git_sha,started_at,finished_at,status) values($1,'chain','manual','cli-harness',now(),now(),'passed')",
      [run],
    );
    for (const path of [
      "overview",
      "hidden",
      "group-hidden",
      "cross-role",
      "hidden/tab",
      "group-hidden/tab",
    ])
      await opsTestQuery(
        stack,
        "insert into page_preview(page_path,role,theme,png,sha256,rendered_at,run_id,catalog_datasets) values($1,'viewer','light',$2,$3,now(),$4,'{scope:page-alerts-v1}')",
        [path, png, createHash("sha256").update(png).digest("hex"), run],
      );
    const viewer = await stack.apiKey("viewer");
    const headers = {
      authorization: `Bearer ${String(viewer.environment.MB_API_KEY)}`,
    };
    const get = (path: string, extra = {}) =>
      fetch(`${stack.baseUrl}/api/v1/pages/${path}/preview?theme=light`, {
        headers: { ...headers, ...extra },
      });
    const missing = await get("missing");
    const missingBody = await missing.text();
    expect(missing.status, missingBody).toBe(404);
    for (const path of [
      "hidden",
      "group-hidden",
      "hidden/tab",
      "group-hidden/tab",
    ]) {
      const hidden = await get(path);
      expect.soft(hidden.status, path).toBe(404);
      expect.soft(await hidden.text(), path).toBe(missingBody);
    }
    // Both roles may view this page, but the PNG belongs only to viewer.
    expect((await get("cross-role")).status).toBe(200);
    const roleB = await stack.deviceIdentity("sales_viewer");
    const login = z
      .object({
        logins: z.record(z.string(), z.object({ access_token: z.string() })),
      })
      .parse(await credentialState(roleB)).logins[stack.baseUrl];
    if (login === undefined) throw new Error("fixture login missing");
    const roleBHeaders = { authorization: `Bearer ${login.access_token}` };
    expect(
      (
        await fetch(`${stack.baseUrl}/api/v1/pages/cross-role`, {
          headers: roleBHeaders,
        })
      ).status,
    ).toBe(200);
    const roleBMissing = await fetch(
      `${stack.baseUrl}/api/v1/pages/missing/preview?theme=light`,
      { headers: roleBHeaders },
    );
    const roleBPreview = await fetch(
      `${stack.baseUrl}/api/v1/pages/cross-role/preview?theme=light`,
      { headers: roleBHeaders },
    );
    expect.soft(roleBPreview.status).toBe(404);
    expect.soft(await roleBPreview.text()).toBe(await roleBMissing.text());
    expect(
      (
        await fetch(
          `${stack.baseUrl}/api/v1/pages/overview/preview?theme=light`,
        )
      ).status,
    ).toBe(401);
    const allowed = await get("overview");
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get("cache-control")).toContain("no-store");
    expect(allowed.headers.get("x-preview-git-sha")).toBe("cli-harness");
    expect(allowed.headers.get("x-preview-rendered-at")).toMatch(/^\d{4}-/);
    expect(Buffer.from(await allowed.arrayBuffer())).toEqual(png);
    const output = join(directory, "overview.png");
    const cli = await stack.run(
      ["page", "preview", "overview", "--png", "--out", output, "--json"],
      viewer,
    );
    expect(cli.exitCode, cli.stderr).toBe(0);
    expect(JSON.stringify(cli.document)).toContain('"git_sha":"cli-harness"');
    expect(JSON.stringify(cli.document)).toContain('"rendered_at":');
    expect(await readFile(output)).toEqual(png);
    for (const status of ["running", "failed"]) {
      await opsTestQuery(stack, "update run set status=$1 where id=$2", [
        status,
        run,
      ]);
      const response = await get("overview");
      expect(response.status).toBe(404);
      expect(await response.text()).toBe(missingBody);
    }
    await opsTestQuery(
      stack,
      "update run set status='passed',git_sha='old' where id=$1",
      [run],
    );
    expect((await get("overview")).status).toBe(404);
  } finally {
    await rm(directory, { recursive: true, force: true });
    await stack.close();
    policy.close();
  }
});
