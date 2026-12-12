import { beforeAll, expect, it } from "vitest";
import { warmAnfraFixture } from "../../test/anfra-fixture.js";
import type { Principal } from "../access/principal.js";
import { createSemanticEngine } from "../semantic/engine.js";

/**
 * Goals reads every window of a batch in one query, each measure filtered to
 * its window (`m | where(...)`). This proves on the pinned anfra that the
 * folded query answers each window exactly as a query filtered to it, for
 * sums, counts, ratios and splits, beside the freshness probe. A split is
 * also filtered to the span of its windows, as Goals does. The last two
 * windows hold a day some members have no order on and a month with no data:
 * a member with no row in a window reads as null there, counts included,
 * just as it is absent from that window's own query.
 */
const DATE = "dim_ecommerce_high_level__dates.calendar_date";
const CASES = [
  {
    dataset: "ecommerce_sales",
    metrics: ["total_net_sales_excl_vat", "average_order_value_excl_vat"],
    split: "fct_orders_base__orders.channel",
  },
  {
    dataset: "ecommerce_sales",
    metrics: ["number_of_orders", "total_net_sales_excl_vat"],
    split: "fct_orders_base__orders.shipping_country_code",
  },
  {
    dataset: "ecommerce_profit",
    metrics: ["gross_margin_rate"],
    split: null,
  },
  {
    dataset: "ecommerce_site",
    metrics: ["number_of_sessions", "conversion_rate"],
    split: null,
  },
];
const WINDOWS = [
  { start: "2026-10-01", end: "2026-10-19" },
  { start: "2025-10-01", end: "2025-10-19" },
  { start: "2026-10-01", end: "2026-12-31" },
  { start: "2025-10-01", end: "2025-12-31" },
  { start: "2026-10-19", end: "2026-10-19" },
  { start: "2031-01-01", end: "2031-01-31" },
];
const SPAN = {
  start: WINDOWS.map((window) => window.start).sort()[0] ?? "",
  end:
    WINDOWS.map((window) => window.end)
      .sort()
      .at(-1) ?? "",
};
// The engine admits each query by its reader, so the reader is a real one.
const reader: Principal = {
  kind: "person",
  id: "user_1",
  roles: ["viewer"],
  attributes: {},
  via: "api",
  client_id: null,
};
let engine: ReturnType<typeof createSemanticEngine>;
beforeAll(async () => {
  const anfra = await warmAnfraFixture();
  engine = createSemanticEngine({
    weekStarts: "monday",
    anfraUrl: new URL(anfra.url),
    timeoutMs: 60_000,
  });
}, 180_000);

it.each(CASES)(
  "answers every window of $dataset in one query as one query per window",
  async ({ dataset, metrics, split }) => {
    const run = async (aql: string) =>
      (await engine.query(reader, { dataset, aql, answerMaxBytes: 1 << 20 }))
        .result;
    const member = (fields: string[], row: unknown[]) =>
      split === null ? "" : JSON.stringify(row[fields.indexOf("member")]);
    for (const dimension of split === null ? [null] : [null, split]) {
      const dims =
        dimension === null ? "" : `dimensions { member: ${dimension} } `;
      const apart = new Map<string, unknown>();
      for (const [w, window] of WINDOWS.entries()) {
        const result = await run(
          `explore { ${dims}measures { ${metrics.map((m, f) => `m${String(f)}: ${m}`).join(", ")} } filters { ${DATE} >= @${window.start}, ${DATE} <= @${window.end} } }`,
        );
        for (const row of result.records)
          metrics.forEach((_, f) => {
            apart.set(
              `${member(result.fields, row)} w${String(w)}m${String(f)}`,
              row[result.fields.indexOf(`m${String(f)}`)],
            );
          });
      }
      const span =
        dimension === null
          ? ""
          : ` filters { ${DATE} >= @${SPAN.start}, ${DATE} <= @${SPAN.end} }`;
      const folded = await run(
        `explore { ${dims}measures { through: max(${DATE}), ${WINDOWS.flatMap(
          (window, w) =>
            metrics.map(
              (m, f) =>
                `w${String(w)}m${String(f)}: ${m} | where(${DATE} >= @${window.start}, ${DATE} <= @${window.end})`,
            ),
        ).join(", ")} }${span} }`,
      );
      const together = new Map<string, unknown>();
      for (const row of folded.records)
        WINDOWS.forEach((_, w) => {
          metrics.forEach((_, f) => {
            const key = `${member(folded.fields, row)} w${String(w)}m${String(f)}`;
            const value =
              row[folded.fields.indexOf(`w${String(w)}m${String(f)}`)];
            // A member with no row in a window reads as null in the folded answer.
            if (value !== null || apart.has(key)) together.set(key, value);
          });
        });
      expect(apart.size).toBeGreaterThan(0);
      expect(Object.fromEntries(together)).toEqual(Object.fromEntries(apart));
    }
  },
  120_000,
);
