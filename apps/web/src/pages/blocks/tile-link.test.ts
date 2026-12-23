import { describe, expect, it } from "vitest";
import type { ShellFilter } from "../filters";
import { tileLinkOf, tileLinkSearch, type TileLink } from "./tile-link";

const shell: ShellFilter[] = [
  { name: "period", kind: "period", default: "month_to_date" },
  { name: "compare", kind: "compare", default: "prior_year" },
  { name: "currency", kind: "currency", default: "EUR" },
  { name: "country", kind: "dimension", dimension: "orders.country" },
  { name: "market", kind: "dimension", dimension: "orders.country" },
  {
    name: "gift",
    kind: "dimension",
    dimension: "orders.is_gift",
    default: true,
  },
  // A default the opened page would narrow by: the link clears it.
  {
    name: "channel",
    kind: "dimension",
    dimension: "orders.channel",
    default: "app",
  },
  { name: "customer", kind: "dimension", dimension: "customers.customer" },
];
const link: TileLink = {
  page: "sales/orders",
  title: "Orders",
  filters: {
    period: [],
    compare: [],
    country: ["DK", "SE"],
    gift: ["true"],
    channel: [],
  },
};
/** This page's filters as the tile read with them. */
const read = (dimensions: Record<string, string[]> = {}) => ({
  period: "last_month" as const,
  compare: "prior_period" as const,
  currency: null,
  dimensions,
});

describe("the address a tile's number opens", () => {
  it("writes the where values as text, the period, the comparison, and clears the rest, defaults too", () => {
    expect(tileLinkSearch(link, shell, read(), null)).toEqual({
      period: "last_month",
      compare: "prior_period",
      country: ["DK", "SE"],
      gift: "true",
      channel: "",
    });
  });

  it("keeps of the where values only those this page's filters on the field kept", () => {
    const search = tileLinkSearch(
      link,
      shell,
      read({ market: ["SE", "NO"], channel: ["web"] }),
      null,
    );
    expect(search).toMatchObject({ country: "SE", channel: "web" });
  });

  it("opens nothing when this page's filters leave none of the where values", () => {
    expect(tileLinkSearch(link, shell, read({ market: ["NO"] }), null)).toBe(
      null,
    );
  });

  it("opens nothing while a filter is set that the opened page does not have", () => {
    const without = { ...link, filters: { country: ["DK", "SE"], gift: [] } };
    expect(
      tileLinkSearch(without, shell, read({ channel: ["web"] }), null),
    ).toBe(null);
    // Listed but not set, it narrows nothing; set on a field the page takes
    // under another name, it goes along.
    expect(
      tileLinkSearch(
        without,
        shell,
        read({ channel: [], market: ["SE"] }),
        null,
      ),
    ).toMatchObject({ country: "SE" });
  });

  it("carries an entity page's key into the filter that takes it, and this page's currency", () => {
    const keyed = { ...link, filters: { customer: [] }, entity: "customer" };
    expect(
      tileLinkSearch(keyed, shell, { ...read(), currency: "DKK" }, "c-1"),
    ).toEqual({ customer: "c-1" });
    expect(tileLinkSearch(keyed, shell, read(), null)).toBe(null);
    const priced = { ...link, filters: { currency: [] } };
    expect(
      tileLinkSearch(priced, shell, { ...read(), currency: "DKK" }, null),
    ).toEqual({ currency: "DKK" });
  });

  it("reads only a link as mb build writes it", () => {
    expect(tileLinkOf(link)).toEqual(link);
    expect(tileLinkOf({ page: "sales/orders" })).toBe(undefined);
    expect(tileLinkOf("sales/orders")).toBe(undefined);
  });
});

it("opens nothing where two values would go to a pick: one filter", () => {
  const single = shell.map((filter) =>
    filter.name === "country" ? { ...filter, pick: "one" as const } : filter,
  );
  expect(tileLinkSearch(link, single, read(), null)).toBeNull();
});
