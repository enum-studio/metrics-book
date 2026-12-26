import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { cloudBuilds, queryVolume, results } from "../../../docs/src/lib/costs";

// The server prices the comparisons and the blog write out by hand. The larger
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

  it("are the cost page's on the BigQuery post's cover", () => {
    const busy = cloudBuilds[2];
    expect(busy.case.queries_per_day).toBe(30000);
    expect(text("blog/cut-your-bigquery-bill")).toContain(
      `${usd(busy.all_on_bigquery_usd)} to ${usd(busy.monthly_usd)} a month`,
    );
  });
});
