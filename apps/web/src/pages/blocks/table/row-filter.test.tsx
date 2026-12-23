import { act } from "react";
import { afterEach, expect, it } from "vitest";
import { pageQuery, shellQuery, type Shell } from "../../data";
import { pageFilters, type FilterSearch } from "../../filters";
import { close, openAt, PAGE, SHELL, TODAY } from "../../test-open";
import { tableQuery } from "./data";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Inputs = { [key: string]: Json };
const INPUTS: Inputs = {
  rows: "partners.country",
  columns: [{ metric: "sales", dataset: "shop" }],
  filter: "country",
};
const ROWS = [
  { "partners.country": "DK", sales: 30 },
  { "partners.country": "SE", sales: 20 },
  { "partners.country": "", sales: 10 },
];
const ANSWER = {
  rows: ROWS,
  key: "partners.country",
  types: {},
  data: { columns: [], rows: [] },
  formats: {},
  csv: "/api/v1/query-results/result.csv",
  capped: false,
};

afterEach(close);

/** The page's filters for an address, as the open page reads them. */
const filtersFor = (search: FilterSearch, shell: Shell) =>
  pageFilters(shell.filters, search, {
    today: TODAY,
    weekStarts: "monday",
    shown: PAGE.filters,
  });

/** The shell with the country filter opening on DK. */
const OPENS_ON_DK: Shell = {
  ...SHELL,
  filters: SHELL.filters.map((filter) =>
    filter.name === "country" ? { ...filter, default: "DK" } : filter,
  ),
};

/**
 * The page with one table, answered for the filters of `search`, which is
 * also the address it opens at.
 */
const show = ({
  search = {},
  inputs = INPUTS,
  answer = ANSWER,
  shell = SHELL,
}: {
  search?: FilterSearch;
  inputs?: Inputs;
  answer?: typeof ANSWER & { masked?: string[] };
  shell?: Shell;
} = {}) => {
  const query = new URLSearchParams(
    Object.entries(search).flatMap(([name, value]) =>
      [value].flat().map((each): [string, string] => [name, each]),
    ),
  ).toString();
  return openAt(
    `/pages/sales/overview${query === "" ? "" : `?${query}`}`,
    (client) => {
      client.setQueryData(shellQuery.queryKey, shell);
      client.setQueryData(pageQuery(PAGE.path).queryKey, {
        ...PAGE,
        sections: [{ blocks: [{ table: inputs }] }],
      });
      client.setQueryData(
        tableQuery(
          inputs,
          filtersFor(search, shell),
          null,
          undefined,
          "person:viewer",
        ).queryKey,
        answer,
      );
    },
  );
};

const buttons = () => [
  ...document.querySelectorAll<HTMLButtonElement>(
    "[data-block=table] button.row-filter",
  ),
];
const named = (name: string) => {
  const found = buttons().find((each) => each.textContent === name);
  if (found === undefined) throw new Error(`no row button ${name}`);
  return found;
};
const press = async (
  router: { invalidate: () => Promise<void> },
  name: string,
) => {
  await act(async () => {
    named(name).click();
    await router.invalidate();
  });
};

it("makes each row's name a button, and a row without a value none", async () => {
  await show();
  expect(buttons().map((each) => each.textContent)).toEqual(["DK", "SE"]);
  expect(buttons().map((each) => each.getAttribute("aria-pressed"))).toEqual([
    "false",
    "false",
  ]);
  expect(buttons().every((each) => each.type === "button")).toBe(true);
  // The blank row is still a row, and its name is no choice.
  expect(
    document.querySelectorAll("[data-block=table] tbody tr.data-row"),
  ).toHaveLength(3);
});

it("sets the filter in the address, keeps every other value, and Back undoes it", async () => {
  const { router } = await show({ search: { period: "last_month" } });
  await press(router, "SE");
  expect(router.state.location.search).toEqual({
    period: "last_month",
    country: ["SE"],
  });
  await act(async () => {
    router.history.back();
    await router.invalidate();
  });
  expect(router.state.location.search).toEqual({ period: "last_month" });
});

it("holds the pressed row, and a second press takes the filter off", async () => {
  const { router } = await show({ search: { country: ["DK"] } });
  expect(named("DK").getAttribute("aria-pressed")).toBe("true");
  expect(named("SE").getAttribute("aria-pressed")).toBe("false");
  await press(router, "DK");
  expect(router.state.location.search).toEqual({});
});

it("is not pressed while the filter holds this value and another", async () => {
  await show({ search: { country: ["DK", "SE"] } });
  expect(buttons().map((each) => each.getAttribute("aria-pressed"))).toEqual([
    "false",
    "false",
  ]);
});

it("takes a filter that opens on a default off as the bar's cross does", async () => {
  // The default is the open value, so the first press on it clears it.
  const { router } = await show({ shell: OPENS_ON_DK });
  expect(named("DK").getAttribute("aria-pressed")).toBe("true");
  await press(router, "DK");
  expect(router.state.location.searchStr).toBe("?country=");
});

it("offers no button for a filter the page does not list", async () => {
  await show({ inputs: { ...INPUTS, filter: "partner" } });
  expect(buttons()).toEqual([]);
  expect(
    document.querySelectorAll("[data-block=table] tbody tr"),
  ).not.toHaveLength(0);
});

it("offers no button where the rows' value came masked, and the address stays as it was", async () => {
  const { router } = await show({
    search: { period: "last_month" },
    answer: { ...ANSWER, masked: ["partners.country"] },
  });
  expect(buttons()).toEqual([]);
  // Nothing in the table can write the masked value to the address.
  expect(router.state.location.search).toEqual({ period: "last_month" });
});

it("leaves a row that opens a page its link", async () => {
  await show({ inputs: { ...INPUTS, link: "sales/[partner]" } });
  expect(buttons()).toEqual([]);
  expect(document.querySelector("a[href='/pages/sales/DK']")).not.toBeNull();
});

it("offers none on a table without the setting", async () => {
  await show({
    inputs: {
      rows: "partners.country",
      columns: [{ metric: "sales", dataset: "shop" }],
    },
  });
  expect(buttons()).toEqual([]);
  expect(
    document.querySelectorAll("[data-block=table] tbody tr"),
  ).not.toHaveLength(0);
});

it("replaces the value of a pick: one filter with the pressed row's", async () => {
  const { router } = await show({
    search: { country: ["DK"] },
    shell: {
      ...SHELL,
      filters: SHELL.filters.map((filter) =>
        filter.name === "country"
          ? { ...filter, pick: "one" as const }
          : filter,
      ),
    },
  });
  await press(router, "SE");
  expect(router.state.location.search).toEqual({ country: ["SE"] });
});
