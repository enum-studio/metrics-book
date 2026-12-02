import { expect, it } from "vitest";
import { readable, sentence } from "./text";

it("spells a name in words, with acronyms in capitals", () => {
  expect(sentence("total_net_sales_excl_vat")).toBe("Total net sales excl VAT");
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
