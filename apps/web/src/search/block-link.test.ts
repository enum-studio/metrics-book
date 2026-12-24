import { expect, it } from "vitest";
import { blockLink, blockTarget } from "./block-link";

it("turns a block hit into its page at the block, with the split it needs", () => {
  const target = blockTarget({
    id: "block:sales/week/1.2-0123456789ab",
    opens: { split: "orders.country", key: "table.orders.channel.by" },
  });
  if (target === undefined) throw new Error("not a block");
  expect(blockLink(target)).toEqual({
    to: "/pages/$",
    params: { _splat: "sales/week" },
    search: { "table.orders.channel.by": "orders.country" },
    hash: "block=1.2-0123456789ab",
  });
  expect(blockTarget({ id: "page:sales/week" })).toBeUndefined();
});

it("sets a page filter by the field it reads, beside nothing else", () => {
  const link = blockLink(
    {
      path: "sales",
      place: "0.0",
      key: "0123456789ab",
      filters: [
        { field: "orders.country", values: ["DK", "SE"] },
        { field: "orders.channel", values: ["web"] },
      ],
    },
    [
      { name: "country", kind: "dimension", dimension: "orders.country" },
      { name: "period", kind: "period" },
    ],
  );
  // A field no filter reads is left out rather than guessed at.
  expect(link.search).toEqual({ country: ["DK", "SE"] });
});
