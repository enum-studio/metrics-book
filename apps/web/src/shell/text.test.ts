import { expect, it } from "vitest";
import { readable, sentence, valueText } from "./text";

it("spells a name in words, with acronyms in capitals", () => {
  expect(sentence("total_net_sales_excl_vat")).toBe("Total net sales excl VAT");
  expect(sentence("total_net_sales_excl_vat_aed")).toBe(
    "Total net sales excl VAT AED",
  );
  expect(sentence("try_all_top_sellers")).toBe("Try all top sellers");
  expect(sentence("order_line_id")).toBe("Order line ID");
  expect(sentence("video_ids")).toBe("Video ids");
});

it("reads a table without its layer prefix and a field with its table", () => {
  expect(readable("fct_orders_base__order_lines")).toBe(
    "Orders base: order lines",
  );
  expect(readable("stg_shop__refunds.refund_id")).toBe(
    "Shop: refunds · Refund ID",
  );
  expect(readable("customers")).toBe("Customers");
});

it("writes a cell as text: plain values as String() does, objects as JSON", () => {
  expect(valueText("2026-01-01")).toBe("2026-01-01");
  expect(valueText(12.5)).toBe("12.5");
  expect(valueText(null)).toBe("null");
  expect(valueText({ a: 1 })).toBe('{"a":1}');
});
