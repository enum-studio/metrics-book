import { describe, expect, it } from "vitest";
import { caseFor, compare, maxDataTb } from "./costs";
import {
  DATA_TB,
  ROWS,
  VENDOR,
  dataText,
  needText,
  priceFor,
  verdict,
} from "./bill-case";
import type { Month } from "./bill-case";

function month(dataTb: number, perDay: number, stuck = false): Month {
  const priced = priceFor({ dataTb, perDay, stuck });
  if (!("month" in priced))
    throw new Error(`no server for ${String(dataTb)} TB`);
  return priced.month;
}

describe("priceFor", () => {
  it("gives the cost model's figures for the same data and questions", () => {
    const r = compare(caseFor(1, 3_000));
    const m = month(1, 3_000);
    expect(m.highUsd).toBe(
      Math.max(
        ...r.options
          .filter((o) => o.kind === "warehouse")
          .map((o) => o.monthly_usd),
      ),
    );
    expect(m.need).toEqual(r.need);
  });

  it("prices a Hetzner server while one holds the choice", () => {
    for (const tb of [0.01, 0.1, 1, 2]) {
      const m = month(tb, 3_000);
      expect(m.server.name.startsWith(VENDOR)).toBe(true);
      expect(m.server.note).toBe("");
    }
  });

  it("falls back to the cheapest server that holds the data, and says why", () => {
    const m = month(10, 100);
    const r = compare(caseFor(10, 100));
    expect(m.server.name.startsWith(VENDOR)).toBe(false);
    expect(m.serverUsd).toBe(r.cheapest_vm_usd);
    expect(m.server.note).toMatch(/extra NVMe/);
  });

  it("keeps the server's price when an agent gets stuck, while the warehouses' grow", () => {
    const planned = month(1, 3_000);
    const stuck = month(1, 3_000, true);
    expect(stuck.serverUsd).toBe(planned.serverUsd);
    expect(stuck.highUsd).toBeGreaterThan(planned.highUsd * 10);
  });

  it("says when no server holds the choice, with what it would need", () => {
    const priced = priceFor({ dataTb: 10, perDay: 30_000, stuck: false });
    if (!("tooBig" in priced))
      throw new Error("10 TB at 30,000 a day found a server");
    expect(priced.tooBig.ram_gb).toBeGreaterThan(128);
  });
});

describe("the breakdown", () => {
  it("adds each column's rows up to its total", () => {
    for (const c of month(1, 3_000).columns) {
      const sum = ROWS.reduce((s, r) => s + c.cells[r.kind].usd, 0);
      expect(sum).toBeCloseTo(c.total, 9);
    }
  });

  it("links every priced cell to the vendor's price page and explains every empty one", () => {
    for (const c of month(1, 3_000).columns) {
      for (const r of ROWS) {
        const cell = c.cells[r.kind];
        if (cell.usd > 0) expect(cell.source_url).toMatch(/^https:\/\//);
        else expect(cell.note.length).toBeGreaterThan(0);
      }
    }
  });

  it("splits a warehouse's bill into compute, storage and the stack's server", () => {
    const bigquery = month(1, 3_000).columns.find((c) => c.name === "BigQuery");
    expect(bigquery?.cells.compute.note).toMatch(/TiB scanned a month/);
    expect(bigquery?.cells.storage.usd).toBeGreaterThan(0);
    expect(bigquery?.cells.server.usd).toBeGreaterThan(0);
  });
});

describe("the data slider", () => {
  it("stops at no more data than a case sizes the warehouses for", () => {
    expect(Math.max(...DATA_TB)).toBeLessThanOrEqual(maxDataTb);
  });

  it("names data in GB below a terabyte", () => {
    expect(dataText(0.25)).toBe("250 GB");
    expect(dataText(2)).toBe("2 TB");
  });
});

describe("the text", () => {
  it("says how many times the server's price the warehouses cost", () => {
    const m = month(1, 3_000);
    const text = verdict({ ...m, serverUsd: 100, lowUsd: 80, highUsd: 450 });
    expect(text).toContain("$80 to $450, 0.8 to 5 times as much");
    expect(text).toContain("$100 a month");
  });

  it("names what the server needs and why", () => {
    expect(needText(month(1, 30_000).need)).toMatch(
      /to answer the busiest hour/,
    );
  });
});
