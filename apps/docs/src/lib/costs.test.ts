import { describe, expect, it } from "vitest";

import data from "../data/cost-comparison.json" with { type: "json" };
import {
  builtInBigQuery,
  caseFor,
  compare,
  gibPerThreadSecond,
  need,
  queryVolume,
  results,
  runaway,
  serversFor,
  snowflakeHours,
  sources,
  stuckFor,
} from "./costs";

function result(id: string) {
  const found = results.find((r) => r.case.id === id);
  if (!found) throw new Error(`no case ${id}`);
  return found;
}

function option(id: string, name: string) {
  const found = result(id).options.find((o) => o.name === name);
  if (!found) throw new Error(`no option ${name} in case ${id}`);
  return found;
}

const vms = (r: (typeof results)[number]) =>
  r.options.filter((o) => o.kind === "vm");

describe("prices", () => {
  it("gives every price a source page and the quote it was read from", () => {
    for (const s of sources) {
      expect(s.source_url).toMatch(/^https:\/\//);
      expect(s.quote.length).toBeGreaterThan(0);
    }
  });

  it("links every line of every bill to the page its price came from", () => {
    for (const r of results)
      for (const o of r.options)
        for (const l of o.lines) expect(l.source_url).toMatch(/^https:\/\//);
  });

  it("converts Netcup's price from euros with VAT to dollars without", () => {
    const vm = option("medium", "Netcup RS 4000 G12.5");
    expect(vm.lines[0]?.usd).toBeCloseTo(
      (77.83 / 1.19) * data.fx.usd_per_eur,
      6,
    );
  });
});

describe("BigQuery", () => {
  it("bills the TiB scanned beyond the free one", () => {
    const perDay = 0.15 + (500 * 0.6) / 1024;
    const expected = (perDay * data.days_per_month - 1) * 6.25;
    const line = option("small", "BigQuery on-demand").lines[0];
    expect(line.usd).toBeCloseTo(expected, 6);
  });
});

describe("built in BigQuery, asked on a server", () => {
  it("bills what dbt and the copy read, and no question", () => {
    const quiet = builtInBigQuery(caseFor(1, 300));
    const busy = builtInBigQuery(caseFor(1, 30_000));
    const tib = 1.5 * 1.1 * data.days_per_month;
    const storage = (1000 ** 4 / 1024 ** 3 - 10) * 0.02;
    expect(quiet.scanned_tib).toBeCloseTo(tib, 9);
    expect(quiet.bigquery_usd).toBeCloseTo((tib - 1) * 6.25 + storage, 6);
    expect(busy.bigquery_usd).toBe(quiet.bigquery_usd);
    expect(busy.server.monthly_usd).toBeGreaterThan(quiet.server.monthly_usd);
  });

  it("compares with the same bill the BigQuery option gets", () => {
    for (const r of results)
      expect(builtInBigQuery(r.case).all_on_bigquery_usd).toBeCloseTo(
        option(r.case.id, "BigQuery on-demand").monthly_usd,
        6,
      );
  });

  it("loses to BigQuery alone at 300 questions a day and wins from 3,000, as the cost page says", () => {
    const cheaper = queryVolume.map((r) => {
      const built = builtInBigQuery(r.case);
      const most = built.monthly_usd + built.possible_network_usd;
      return [
        built.monthly_usd < built.all_on_bigquery_usd,
        most < built.all_on_bigquery_usd,
      ];
    });
    expect(cheaper).toEqual([
      [false, false],
      [true, true],
      [true, true],
    ]);
  });

  it("prices what sending the copy could add", () => {
    const built = builtInBigQuery(caseFor(1, 3_000));
    expect(built.possible_network_usd).toBeCloseTo(
      1.5 * 0.1 * 0.25 * 1024 * data.days_per_month * 0.12,
      6,
    );
  });

  it("never costs less than building on the server, as the cost page says", () => {
    for (const r of queryVolume)
      expect(builtInBigQuery(r.case).monthly_usd).toBeGreaterThan(
        r.cheapest_vm_usd,
      );
  });
});

describe("Snowflake", () => {
  it("bills the hours a warehouse stays awake until it auto-suspends, not the seconds its queries run", () => {
    const c = result("small").case;
    const window = 10 * 3600;
    const awake =
      (window * (1 - Math.exp((-500 * (600 + 20)) / window))) / 3600 + 0.25;
    expect(snowflakeHours(c).awake).toBeCloseTo(awake, 9);
    expect(snowflakeHours(c).awake).toBeGreaterThan((500 * 20) / 3600 + 0.25);
    const line = option("small", "Snowflake Enterprise").lines[0];
    expect(line.usd).toBeCloseTo(1 * awake * data.days_per_month * 3.9, 6);
  });

  it("starts an extra cluster when the busiest hour runs more queries at once than one cluster takes", () => {
    const quiet = snowflakeHours(caseFor(1, 3_000));
    const busy = snowflakeHours(caseFor(1, 30_000));
    expect(quiet.clusters).toBe(1);
    expect(busy.clusters).toBe(Math.ceil((30_000 * 0.2 * 8) / 3600 / 8));
    expect(busy.extra_cluster_hours).toBe(busy.clusters - 1);
  });

  it("costs far more than its queries' run time at little data and many questions", () => {
    const small = result("small");
    const snowflake = option("small", "Snowflake Enterprise").monthly_usd;
    expect(snowflake / small.cheapest_vm_usd).toBeGreaterThan(10);
  });
});

describe("the server", () => {
  it("measures DuckDB's speed per server thread from the benchmark", () => {
    const m = data.server.sizing.measured;
    expect(gibPerThreadSecond).toBeCloseTo(
      (m.gib_billed / m.seconds) * data.server.sizing.server_thread_share,
      12,
    );
  });

  it("picks the cheapest server from each vendor that has the cores, memory and disk", () => {
    for (const r of results) {
      for (const vm of vms(r)) {
        const specs = vm.machine?.specs;
        expect(specs?.cores).toBeGreaterThanOrEqual(r.need.cores);
        expect(specs?.ram_gb).toBeGreaterThanOrEqual(r.need.ram_gb);
        expect(specs?.disk_gb).toBeGreaterThanOrEqual(r.need.disk_gb);
      }
      expect(r.cheapest_vm_usd).toBe(
        Math.min(...vms(r).map((o) => o.monthly_usd)),
      );
    }
  });

  it("grows with the data", () => {
    const small = need(caseFor(0.1, 3_000));
    const large = need(caseFor(5, 3_000));
    expect(large.disk_gb).toBeGreaterThan(small.disk_gb);
    expect(large.ram_gb).toBeGreaterThan(small.ram_gb);
  });

  it("grows with the questions once the busiest hour needs more threads", () => {
    const [few, some, many] = queryVolume.map((r) => r.need);
    expect(few.threads).toBe(some.threads);
    expect(many.threads).toBeGreaterThan(some.threads);
    expect(many.threads_for).toBe("busiest hour");
    expect(queryVolume[2].cheapest_vm_usd).toBeGreaterThan(
      queryVolume[1].cheapest_vm_usd,
    );
  });

  it("adds Netcup's extra NVMe when the data outgrows a server's own disk", () => {
    const large = vms(result("large"));
    expect(large.map((o) => o.machine?.vendor)).toEqual(["Netcup"]);
    expect(large[0].lines.some((l) => l.kind === "storage")).toBe(true);
  });

  it("finds no server when the need is bigger than every server in the list", () => {
    expect(serversFor(need(caseFor(10, 30_000)))).toEqual([]);
    expect(() => compare(caseFor(10, 30_000))).toThrow(/no server/);
  });
});

describe("cases", () => {
  it("gives each case's own figures back from its data and queries", () => {
    for (const r of results) {
      const sized = compare(caseFor(r.case.data_tb, r.case.queries_per_day));
      expect(sized.options.map((o) => o.monthly_usd)).toEqual(
        r.options.map((o) => o.monthly_usd),
      );
    }
  });

  it("grows dbt's daily scan with the data, at its case's rate", () => {
    expect(caseFor(0.5, 3000).dbt_tib_scanned_per_day).toBeCloseTo(0.75, 9);
  });

  it("refuses more data than a case sizes the warehouses for", () => {
    expect(() => caseFor(20, 500)).toThrow(/no case sizes the warehouses/);
  });
});

describe("a stuck loop", () => {
  it("bills BigQuery up to its default quota, and the server the same as before", () => {
    const stuck = runaway.stuck.options.find(
      (o) => o.name === "BigQuery on-demand",
    );
    expect(runaway.tib_per_day_asked).toBeGreaterThan(
      runaway.quota_tib_per_day,
    );
    expect(stuck?.lines[0]?.usd).toBeCloseTo(
      (runaway.quota_tib_per_day * data.days_per_month - 1) * 6.25,
      6,
    );
    const servers = (options: typeof runaway.planned.options) =>
      options.filter((o) => o.kind === "vm").map((o) => o.monthly_usd);
    expect(servers(runaway.stuck.options)).toEqual(
      servers(runaway.planned.options),
    );
  });

  it("keeps Snowflake awake around the clock", () => {
    const line = runaway.stuck.options.find(
      (o) => o.name === "Snowflake Enterprise",
    )?.lines[0];
    const credits =
      data.snowflake_credits_per_hour[runaway.stuck.case.snowflake_size];
    expect(line?.usd).toBeCloseTo(credits * 24 * data.days_per_month * 3.9, 6);
  });

  it("tells the cost page's stuck loop from the case it ran on", () => {
    const base = runaway.planned.case;
    const stuck = stuckFor(caseFor(base.data_tb, base.queries_per_day));
    expect(stuck.options.map((o) => o.monthly_usd)).toEqual(
      runaway.stuck.options.map((o) => o.monthly_usd),
    );
  });
});
