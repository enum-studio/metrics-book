import type { QueryClient } from "@tanstack/react-query";
import { act } from "react";
import { afterEach } from "vitest";
import { pageQuery, type Page } from "../../data";
import { close, openAt, PAGE } from "../../test-open";
import { METRICS, served } from "./test-breakdown-client";

afterEach(() => {
  close();
  served.queries.length = 0;
  served.answer = undefined;
  served.table = undefined;
  served.comparison = undefined;
});

export const TABLE = {
  rows: "venues.kind",
  dataset: "shop",
  breakdown: { by: "venues.sub_kind", kind: "one" },
  columns: METRICS.map((metric) => ({ metric, dataset: "shop" })),
};
const settle = () =>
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
    values: { date: "visits.visited_at" },
  });
  const opened = await openAt(`/pages/sales/overview${search}`, (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      metric_descriptors: {
        viewer,
        items: {
          "shop.visits": metric("Visits", "sum"),
          "shop.members": metric("Members", "distinct"),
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
export const rows = () =>
  [...document.querySelectorAll("tbody tr")].map((row) =>
    [...row.querySelectorAll("th, td")].map((cell) => cell.textContent),
  );
export const notes = () =>
  [...document.querySelectorAll("[data-parts-note]")].map(
    (each) => each.textContent,
  );
