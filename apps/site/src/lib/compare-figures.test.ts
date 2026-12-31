import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { queryVolume, results } from "../../../docs/src/lib/costs";

// The server prices the comparisons write out by hand. The larger
// table is worked out where it stands (WarehouseBill.astro). A price change in
// the cost page's data fails here until the texts follow.
const text = (path: string) =>
  readFileSync(new URL(`../content/${path}.mdx`, import.meta.url), "utf8");
const usd = (n: number) => `$${Math.round(n).toLocaleString("en-US")}`;

describe("the prices written in the comparisons", () => {
  it("are the cost page's for 50 GB and 500 questions a day", () => {
    const small = results.find((r) => r.case.data_tb === 0.05);
    expect(small?.case.queries_per_day).toBe(500);
    const server = Math.round(small?.cheapest_vm_usd ?? 0);
    for (const page of ["compare/power-bi", "compare/tableau"]) {
      expect(text(page)).toContain(`usd: ${String(server)} }`);
      const rows = text(page).match(/^\| \d+ \| \$[\d,]+ \| \$\d+ \|$/gm) ?? [];
      expect(rows).toHaveLength(3);
      for (const row of rows)
        expect(row.endsWith(`| $${String(server)} |`)).toBe(true);
    }
  });

  it("are the cost page's for 1 TB and 3,000 questions a day", () => {
    const page = text("compare/data-stack");
    const middle = queryVolume[1];
    expect(middle.case.queries_per_day).toBe(3000);
    const server = Math.round(middle.cheapest_vm_usd);
    const bigquery = middle.options.find((o) => o.name.includes("BigQuery"));
    // The server for the rest of the stack is no part of BigQuery's own bill.
    const alone = Math.round(
      (bigquery?.lines ?? [])
        .filter((line) => line.kind !== "server")
        .reduce((sum, line) => sum + line.usd, 0),
    );
    expect(page).toContain(`| BigQuery | ${usd(alone)} |`);
    // Fivetran, one dbt developer and 50 Power BI Pro licences beside it.
    const total = 511 + 100 + alone + 50 * 14;
    expect(page).toContain(`**${usd(total)}** | **$${String(server)} for`);
    expect(page).toContain(`usd: ${String(total)} }`);
    expect(page).toContain(`usd: ${String(server)} }`);
  });

  it("are the same in the guide to BI as code, for the whole chain", () => {
    const page = text("blog/bi-as-code-tools");
    const [, middle, most] = queryVolume;
    const bigquery = (at: typeof middle) =>
      Math.round(
        (at.options.find((o) => o.name.includes("BigQuery"))?.lines ?? [])
          .filter((line) => line.kind !== "server")
          .reduce((sum, line) => sum + line.usd, 0),
      );
    const before = 511 + 100 + bigquery(middle);
    expect(page).toContain(`| ${usd(bigquery(middle))} | Included |`);
    expect(page).toContain(`**${usd(before)}**`);
    // Each BI tool for 50 people, on top of the steps before it.
    for (const tool of [700, 1055, 1200, 1800, 3000])
      expect(page).toContain(`value: ${String(before + tool)} }`);
    const server = usd(middle.cheapest_vm_usd);
    expect(page).toContain(`value: ${server.slice(1)}, loud`);
    expect(page).toContain(`about ${usd(bigquery(most))} a month`);
    expect(page).toContain(`our server costs ${usd(most.cheapest_vm_usd)}.`);
  });

  it("are the same in the other guides that price the whole chain", () => {
    const [, middle, most] = queryVolume;
    const bigquery = (at: typeof middle) =>
      Math.round(
        (at.options.find((o) => o.name.includes("BigQuery"))?.lines ?? [])
          .filter((line) => line.kind !== "server")
          .reduce((sum, line) => sum + line.usd, 0),
      );
    const before = 511 + 100 + bigquery(middle);
    const server = usd(middle.cheapest_vm_usd);
    // The steps before the first report, beside our server.
    for (const slug of [
      "row-level-security-bi-tools",
      "data-diff-dbt-pull-request",
      "semantic-layer-for-ai-agents",
      "run-dbt-on-a-schedule",
      "dbt-core-fusion-sqlmesh",
    ]) {
      expect(text(`blog/${slug}`), slug).toContain(usd(before));
      expect(text(`blog/${slug}`), slug).toContain(server);
    }
    const loading = text("blog/open-source-fivetran-alternatives");
    // With Power BI Pro for 50 people, and the same without Fivetran.
    expect(loading).toContain(`value: ${String(before + 700)} }`);
    expect(loading).toContain(`value: ${String(before + 700 - 511)} }`);
    expect(loading).toContain(`**${server} for the server**`);
    const database = text("blog/clickhouse-duckdb-postgres-dashboards");
    for (const at of [middle, most])
      expect(database).toContain(
        `| ${at.case.queries_per_day.toLocaleString("en-US")} | ${usd(bigquery(at))} | ${usd(at.cheapest_vm_usd)} |`,
      );
  });

  it("double with each size of a Fabric capacity", () => {
    // West Europe, per capacity unit an hour, for 30 days day and night.
    const month = (units: number) => usd(units * 0.22 * 24 * 30);
    const page = text("compare/power-bi");
    for (const size of [2, 8, 16, 32, 64])
      expect(page).toContain(`| F${String(size)} | ${month(size)} |`);
  });
});
