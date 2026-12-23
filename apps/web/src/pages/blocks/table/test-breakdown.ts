import type { QueryClient } from "@tanstack/react-query";
import { act } from "react";
import { afterEach, vi } from "vitest";
import { pageQuery, type Page } from "../../data";
import { close, openAt, OVER, PAGE } from "../../test-open";
import { METRICS, served } from "./test-breakdown-client";

afterEach(() => {
  close();
  served.queries.length = 0;
  served.rereads.length = 0;
  served.versions = 0;
  served.version = "v1";
  served.again = undefined;
  served.answer = undefined;
  served.table = undefined;
  served.total = undefined;
  served.comparison = undefined;
});

export const TABLE = {
  rows: "products.category",
  dataset: "shop",
  breakdown: { by: "products.sub_category", kind: "one" },
  columns: METRICS.map((metric) => ({ metric, dataset: "shop" })),
};
export const settle = () =>
  act(async () => {
    for (let turn = 0; turn < 8; turn += 1)
      await new Promise((resolve) => setTimeout(resolve, 0));
  });
export const open = async (
  search = "",
  table: Record<string, unknown> = TABLE,
  page: Partial<Page> = {},
  seed: (client: QueryClient) => void = () => undefined,
  viewer = "person:viewer",
) => {
  const metric = (label: string, rollup: string) => ({
    label,
    format: "#,##0.##",
    tags: ["unit:count", `rollup:${rollup}`],
    values: { date: "orders.ordered_at" },
  });
  const opened = await openAt(`/pages/sales/overview${search}`, (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      days: OVER,
      metric_descriptors: {
        viewer,
        items: {
          "shop.net_sales": metric("Net sales", "sum"),
          "shop.customers": metric("Customers", "distinct"),
          "shop.rating": metric("Rating", "average"),
        },
      },
      sections: [{ blocks: [{ table }] }],
      ...page,
    } as unknown as Page);
    seed(client);
    for (const name of ["read", "table"])
      client.setQueryDefaults(["pages", name], { enabled: true });
  });
  await settle();
  return opened;
};
export const button = (name: string) => {
  const found = [...document.querySelectorAll("button")].find(
    (each) => (each.ariaLabel ?? each.textContent) === name,
  );
  if (found === undefined) throw new Error(`no button ${name}`);
  return found;
};
export const press = async (name: string) => {
  act(() => {
    button(name).click();
  });
  await settle();
};
/** Opens or closes the block's download menu; a desktop width draws it as a panel. */
export const downloads = async () => {
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  act(() => {
    document.querySelector<HTMLButtonElement>("[data-download]")?.click();
  });
  await settle();
};
export const rows = () =>
  [...document.querySelectorAll("tbody tr")].map((row) =>
    [...row.querySelectorAll("th, td")].map((cell) => cell.textContent),
  );
export const notes = () =>
  [...document.querySelectorAll("[data-parts-note]")].map(
    (each) => each.textContent,
  );
