import type { QueryClient } from "@tanstack/react-query";
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { metricQuery } from "../catalog/metric/queries";
import { useDialogs } from "../shell/dialog-test";
import {
  optionsQuery,
  optionsSourceQuery,
  pageQuery,
  shellQuery,
  type Page,
} from "./data";
import { entitiesQuery } from "./entity";
import { FILTER_COMMAND } from "./filter-bar";
import { pageReadQuery } from "./page-read";
import { readShared, writeShared } from "./shared-filters";
import { close, openAt, PAGE, SHELL } from "./test-open";
import { viewsQuery } from "./views";

// The metric sheet is a dialog.
useDialogs();
afterEach(() => {
  vi.unstubAllGlobals();
  close();
});

const dimension = (name: string) => ({
  name,
  kind: "dimension" as const,
  dimension: `orders.${name}`,
});
const READS = pageReadQuery(PAGE.path, {}, null, null).queryKey.slice(0, 2);
const CHOICES = { dataset: "shop" };
type Definitions = NonNullable<Page["filter_definitions"]>;

/** The page with a needed customer, a market always shown and a plain country. */
const page = (
  needed: "one" | "several" = "one",
  definitions: Definitions = [
    { name: "period", kind: "period", default: "month_to_date" },
    { ...dimension("country") },
    { ...dimension("market"), show: "always" },
    { ...dimension("customer"), needed, choices: CHOICES },
  ],
): Page => ({
  ...PAGE,
  exports: ["present", "pdf"],
  sections: [{ title: "Trend", blocks: [{ prose: { text: "Their year" } }] }],
  filters: definitions.map(({ name }) => name),
  filter_definitions: definitions,
});
const seed =
  (open: Page = page(), customers = ["Globex", "Acme", "Initech"]) =>
  (client: QueryClient) => {
    client.setQueryData(shellQuery.queryKey, {
      ...SHELL,
      filters: (open.filter_definitions ?? []).map(
        // The shell says nothing of what one page needs.
        ({ name, kind, dimension: field, default: opens }) => ({
          name,
          kind,
          ...(field !== undefined && { dimension: field }),
          ...(opens !== undefined && { default: opens }),
        }),
      ),
    });
    client.setQueryData(pageQuery(PAGE.path).queryKey, open);
    client.setQueryData(
      entitiesQuery({
        ...dimension("customer"),
        value: "",
        choices: { ...CHOICES, label: null },
      }).queryKey,
      {
        entities: customers.map((key) => ({ key, name: key })),
        cut: false,
        masked: false,
        by: [],
      },
    );
  };
const AT = "/pages/sales/overview";
const bar = () => {
  const found = document.querySelector("fieldset");
  if (found === null) throw new Error("no filter bar");
  return found;
};
const chips = () =>
  [...bar().querySelectorAll<HTMLElement>(".chip")].map((each) =>
    [...each.querySelectorAll(".chip-k, .chip-v")]
      .map((part) => part.textContent)
      .join(" "),
  );
const opener = (name: string) => {
  const found = bar().querySelector<HTMLButtonElement>(
    `[data-filter='${name}'] .dim-open`,
  );
  if (found === null) throw new Error(`no chip ${name}`);
  return found;
};
const cross = (name: string) =>
  bar().querySelector<HTMLButtonElement>(`[data-filter='${name}'] .dim-x`);
const panel = () =>
  document.querySelector<HTMLElement>("[data-choose-filter='customer']");
const rows = (within: ParentNode | null) => [
  ...(within?.querySelectorAll<HTMLElement>(".opt-row") ?? []),
];
const pick = async (
  within: ParentNode | null,
  text: string,
  router: { invalidate: () => Promise<void> },
) => {
  const found = rows(within).find((each) => each.textContent === text);
  if (found === undefined) throw new Error(`no row ${text}`);
  await act(async () => {
    (found.querySelector("input") ?? found).click();
    await router.invalidate();
  });
};
const button = (text: string) =>
  [...document.querySelectorAll("button")].find(
    (each) => each.textContent === text,
  );
/** The page reads that run: the test client holds every query but these. */
const reads = (client: QueryClient) =>
  client
    .getQueryCache()
    .findAll({ queryKey: READS })
    .filter((query) => query.isActive()).length;

it("offers the needed filter's values in the page's place, and reads nothing until one is chosen", async () => {
  vi.stubGlobal("fetch", () => new Promise(() => undefined));
  const { router, client } = await openAt(AT, (each) => {
    seed()(each);
    each.setQueryDefaults(READS, { enabled: true });
  });
  expect(chips()).toEqual([
    "Period Month to date",
    "Customer Choose",
    "Market All",
    "",
  ]);
  expect(cross("customer")).toBeNull();
  expect(document.querySelector("h1")?.textContent).toBe("Sales overview");
  expect(panel()?.querySelector("h2")?.textContent).toBe("Choose one customer");
  expect(rows(panel()).map((each) => each.textContent)).toEqual([
    "Acme",
    "Globex",
    "Initech",
  ]);
  expect(document.body.textContent).not.toContain("Trend");
  expect(button("Export")).toBeUndefined();
  expect(reads(client)).toBe(0);

  await pick(panel(), "Globex", router);
  expect(router.state.location.search).toEqual({ customer: ["Globex"] });
  expect(panel()).toBeNull();
  expect(reads(client)).toBe(1);
  expect(document.body.textContent).toContain("Trend");
  expect(chips()[1]).toBe("Customer Globex");
  // Focus follows to the chip that changes it, which has no cross.
  expect(document.activeElement).toBe(opener("customer"));
  expect(cross("customer")).toBeNull();
});

it("changes the one value from its chip, replacing the last and closing the list", async () => {
  const { router } = await openAt(`${AT}?customer=Acme`, seed());
  act(() => {
    opener("customer").click();
  });
  const pop = document.querySelector(".pop");
  expect(
    rows(pop).map((each) => [
      each.textContent,
      each.getAttribute("aria-pressed"),
    ]),
  ).toEqual([
    ["Acme", "true"],
    ["Globex", "false"],
    ["Initech", "false"],
  ]);
  await pick(pop, "Initech", router);
  expect(router.state.location.search).toEqual({ customer: ["Initech"] });
  expect(document.querySelector(".pop")).toBeNull();
});

it("asks again for an address with several values where the page takes one", async () => {
  const several = encodeURIComponent(JSON.stringify(["Acme", "Globex"]));
  await openAt(`${AT}?customer=${several}`, seed());
  expect(chips()[1]).toBe("Customer Choose");
  expect(panel()).not.toBeNull();
});

it("takes several values where the page does, and keeps the last one", async () => {
  const { router } = await openAt(`${AT}?customer=Acme`, seed(page("several")));
  act(() => {
    opener("customer").click();
  });
  const pop = () => document.querySelector(".pop");
  const acme = () => rows(pop())[0]?.querySelector("input");
  expect(acme()?.checked).toBe(true);
  // The last one stays, and the keyboard still starts from it.
  expect(document.activeElement).toBe(acme());
  expect(acme()?.getAttribute("aria-disabled")).toBe("true");
  await pick(pop(), "Acme", router);
  expect(router.state.location.search).toEqual({ customer: "Acme" });
  await pick(pop(), "Globex", router);
  expect(router.state.location.search).toEqual({
    customer: ["Acme", "Globex"],
  });
  // The list stays open for the next one, and either may now go.
  expect(acme()?.getAttribute("aria-disabled")).toBeNull();
  expect(chips()[1]).toBe("Customer 2 chosen");
});

it("lists a chosen value the data no longer holds, so it can be taken off", async () => {
  const gone = encodeURIComponent(JSON.stringify(["Acme", "Left Inc"]));
  const { router } = await openAt(
    `${AT}?customer=${gone}`,
    seed(page("several")),
  );
  act(() => {
    opener("customer").click();
  });
  await pick(document.querySelector(".pop"), "Left Inc", router);
  expect(router.state.location.search).toEqual({ customer: ["Acme"] });
});

it("keeps the choice when a link opens the same page without it", async () => {
  const { router } = await openAt(`${AT}?customer=Acme&market=North`, seed());
  for (const search of [{}, { period: "last_month" }]) {
    await act(async () => {
      await router.navigate({ to: AT, search } as never);
    });
    await act(() => router.invalidate());
    // Only what the page needs comes back.
    expect(router.state.location.search).toEqual({
      ...search,
      customer: ["Acme"],
    });
    expect(panel()).toBeNull();
  }
});

it("leaves a needed filter with a default to open on it", async () => {
  const opening = page("one", [
    { name: "period", kind: "period", default: "month_to_date" },
    {
      ...dimension("customer"),
      needed: "one",
      default: "Acme",
      choices: CHOICES,
    },
  ]);
  const { router } = await openAt(AT, seed(opening));
  expect(chips()[1]).toBe("Customer Acme");
  act(() => {
    opener("customer").click();
  });
  await pick(document.querySelector(".pop"), "Globex", router);
  expect(readShared("viewer")).toEqual({ customer: ["Globex"] });
  // A link that names another filter, as from any other page, and one bare as
  // Back leaves it: neither is open, so neither takes the last choice.
  for (const search of [{ period: "last_month" }, {}]) {
    await act(async () => {
      await router.navigate({ to: AT, search } as never);
    });
    await act(() => router.invalidate());
    expect(router.state.location.search).toEqual(search);
    expect(chips()[1]).toBe("Customer Acme");
  }
});

it("shows the page for several values once they are all ticked", async () => {
  const { router } = await openAt(AT, seed(page("several")));
  const show = () =>
    panel()?.querySelector<HTMLButtonElement>(".mb-button.primary");
  expect(show()?.disabled).toBe(true);
  await pick(panel(), "Globex", router);
  await pick(panel(), "Acme", router);
  expect(router.state.location.search).toEqual({});
  expect(show()?.textContent).toBe("Show 2");
  await act(async () => {
    show()?.click();
    await router.invalidate();
  });
  expect(router.state.location.search).toEqual({
    customer: ["Globex", "Acme"],
  });
  expect(panel()).toBeNull();
  expect(document.activeElement).toBe(opener("customer"));
});

it("puts an always shown filter away with its cross, set or not, until Default or + Filter brings it back", async () => {
  vi.stubGlobal("fetch", () => new Promise(() => undefined));
  const { router, client } = await openAt(
    `${AT}?customer=Acme&market=North`,
    (each) => {
      seed()(each);
      each.setQueryDefaults(READS, { enabled: true });
      // Default stands beside a reader's own views, and only there.
      each.setQueryData(viewsQuery(PAGE.path).queryKey, {
        views: [
          {
            id: "11111111-1111-4111-8111-111111111111",
            name: "South",
            page_path: PAGE.path,
            search_params: { market: ["South"] },
            created_at: "2026-11-20T10:00:00Z",
          },
        ],
      });
    },
  );
  const press = async (found: HTMLElement | null | undefined) => {
    await act(async () => {
      found?.click();
      await router.invalidate();
    });
  };
  const started = () =>
    client.getQueryCache().findAll({ queryKey: READS }).length;
  expect(chips()).toContain("Market North");
  await press(cross("market"));
  // Off the bar with its value; the address says so, for Back and a link.
  expect(router.state.location.search).toEqual({
    customer: "Acme",
    market: "",
  });
  expect(chips().join()).not.toContain("Market");
  expect(document.activeElement).toBe(bar().querySelector("[data-filter-add]"));

  await press(button("Default"));
  expect(router.state.location.search).toEqual({ customer: "Acme" });
  expect(chips()).toContain("Market All");

  // Unset it goes the same way, and the page is not read again for it.
  const before = started();
  await press(cross("market"));
  expect(chips().join()).not.toContain("Market");
  expect(started()).toBe(before);

  // From + Filter it is back on the bar, its values open.
  await press(bar().querySelector<HTMLElement>("[data-filter-add]"));
  await press(
    document.querySelector<HTMLElement>("[data-filter-option='market']"),
  );
  expect(router.state.location.search).toEqual({ customer: "Acme" });
  expect(chips()).toContain("Market All");
  expect(opener("market").getAttribute("aria-expanded")).toBe("true");
});

it("keeps a filter put away in its own page's address, not on the next page", async () => {
  await openAt(`${AT}?customer=Acme&market=`, seed());
  expect(chips().join()).not.toContain("Market");
  expect(readShared("viewer")).toEqual({ customer: ["Acme"] });
});

it("offers only plain filters under + Filter, and leaves it out with none", async () => {
  await openAt(`${AT}?customer=Acme`, seed());
  act(() => {
    bar().querySelector<HTMLButtonElement>("[data-filter-add]")?.click();
  });
  expect(
    rows(document.querySelector(".pop")).map((each) => each.textContent),
  ).toEqual(["Country"]);
  close();

  await openAt(
    `${AT}?customer=Acme`,
    seed(
      page("one", [
        { ...dimension("market"), show: "always" },
        { ...dimension("customer"), needed: "one", choices: CHOICES },
      ]),
    ),
  );
  expect(bar().querySelector("[data-filter-add]")).toBeNull();
  // The shortcut opens the first of them instead.
  act(() => {
    window.dispatchEvent(
      new CustomEvent(FILTER_COMMAND, { detail: { action: "add-filter" } }),
    );
  });
  expect(opener("customer").getAttribute("aria-expanded")).toBe("true");
});

it("clears everything but the needed filter, and offers no Clear for it alone", async () => {
  const { router } = await openAt(
    `${AT}?customer=Acme&market=North&period=last_month`,
    seed(),
  );
  await act(async () => {
    button("Clear filters")?.click();
    await router.invalidate();
  });
  expect(router.state.location.search).toEqual({ customer: "Acme" });
  expect(button("Clear filters")).toBeUndefined();
});

it("opens on the customer this person last chose, beside what the link names", async () => {
  const { router, client } = await openAt(`${AT}?period=last_month`, (each) => {
    seed()(each);
    writeShared({ customer: ["Acme"], market: ["North"] }, "viewer");
  });
  await act(() => router.invalidate());
  expect(router.state.location.search).toEqual({
    period: "last_month",
    customer: ["Acme"],
  });
  expect(panel()).toBeNull();
  expect(client).toBeDefined();
  close();

  // Two customers kept from another page are not one: they stay for that page.
  await openAt(AT, (each) => {
    seed()(each);
    writeShared({ customer: ["Acme", "Globex"] }, "viewer");
  });
  expect(panel()).not.toBeNull();
  expect(readShared("viewer")).toEqual({ customer: ["Acme", "Globex"] });
});

it("keeps the needed choice on Default and on a view that names none, and can save it as a view", async () => {
  const view = (id: string, name: string, search_params: object) => ({
    id,
    name,
    page_path: PAGE.path,
    search_params,
    created_at: "2026-11-20T10:00:00Z",
  });
  const { router } = await openAt(
    `${AT}?customer=Acme&period=last_month`,
    (client) => {
      seed()(client);
      client.setQueryData(viewsQuery(PAGE.path).queryKey, {
        views: [
          view("1", "North", { market: ["North"] }),
          view("2", "Globex", { customer: ["Globex"] }),
        ],
      } as never);
    },
  );
  const open = async (name: string) => {
    await act(async () => {
      button(name)?.click();
      await router.invalidate();
    });
    return {
      search: router.state.location.search,
      pressed: [
        ...document.querySelectorAll(".view-tab[aria-pressed=true]"),
      ].map((each) => each.textContent),
      saves: button("Save view") !== undefined,
    };
  };
  expect(await open("Default")).toEqual({
    search: { customer: "Acme" },
    pressed: ["Default"],
    saves: true,
  });
  expect(await open("North")).toEqual({
    search: { customer: "Acme", market: ["North"] },
    pressed: ["North"],
    saves: false,
  });
  expect(await open("Globex")).toEqual({
    search: { customer: ["Globex"] },
    pressed: ["Globex"],
    saves: false,
  });
});

it("shows the choice, not an empty slide, for a Present link without it", async () => {
  await openAt(`${AT}?export=present&step=1`, seed());
  expect(panel()).not.toBeNull();
});

it("asks which of two values a pick: one filter takes, and reads nothing until then", async () => {
  vi.stubGlobal("fetch", () => new Promise(() => undefined));
  const single = page("one", [{ ...dimension("customer"), pick: "one" }]);
  const two = encodeURIComponent(JSON.stringify(["Initech", "Globex"]));
  const open = () =>
    openAt(`${AT}?customer=${two}`, (client) => {
      seed(single)(client);
      // The shell, unlike a needed option, carries pick.
      client.setQueryData(shellQuery.queryKey, (shell) =>
        shell === undefined
          ? undefined
          : {
              ...shell,
              filters: shell.filters.map((filter) => ({
                ...filter,
                pick: "one" as const,
              })),
            },
      );
      client.setQueryData(
        optionsSourceQuery("orders.customer", ["shop"]).queryKey,
        {
          dataset: "shop",
          detail: { dimensions: [], models: [], relationships: [] },
        } as never,
      );
      client.setQueryData(optionsQuery("orders.customer", "shop").queryKey, {
        values: ["Acme", "Globex", "Initech"],
        by: [],
        whole: true,
      });
      client.setQueryDefaults(READS, { enabled: true });
    });
  const first = await open();
  expect(panel()?.textContent).toContain(
    "This link or saved view has 2 chosen. This page shows one at a time.",
  );
  expect(rows(panel()).map((each) => each.textContent)).toEqual([
    "Initech",
    "Globex",
    "Acme",
  ]);
  expect(first.router.state.location.search).toEqual({
    customer: ["Initech", "Globex"],
  });
  expect(reads(first.client)).toBe(0);
  await pick(panel(), "Globex", first.router);
  expect(first.router.state.location.search).toEqual({ customer: ["Globex"] });
  expect(panel()).toBeNull();
  expect(reads(first.client)).toBe(1);
  close();

  const second = await open();
  await act(async () => {
    button("Clear this filter")?.click();
    await second.router.invalidate();
  });
  expect(second.router.state.location.search).toEqual({});
  expect(panel()).toBeNull();
  expect(reads(second.client)).toBe(1);
  // "+ Filter" comes with the cleared filter, and takes the focus.
  const add = bar().querySelector("[data-filter-add]");
  expect(add).not.toBeNull();
  expect(document.activeElement).toBe(add);
});

it("gives a guide's metric sheet nothing to read while a pick: one filter holds two", async () => {
  const guide: Page = {
    ...page("one", [{ ...dimension("customer"), pick: "one" }]),
    kind: "guide",
  };
  const open = async (customers: string[]) => {
    const value = encodeURIComponent(JSON.stringify(customers));
    const { client } = await openAt(
      `${AT}?customer=${value}&metric=shop.orders`,
      (each) => {
        seed(guide)(each);
        each.setQueryData(shellQuery.queryKey, (shell) =>
          shell === undefined
            ? undefined
            : {
                ...shell,
                groups: shell.groups.map((group) => ({
                  ...group,
                  pages: group.pages.map((entry) =>
                    entry.path === PAGE.path
                      ? { ...entry, kind: "guide" as const }
                      : entry,
                  ),
                })),
              },
        );
        each.setQueryData(metricQuery("shop", "orders").queryKey, {
          name: "orders",
          dataset: "shop",
          label: null,
          definition: "Orders placed.",
          formula: null,
          format: "0",
          tags: [],
          documentation: {},
          moves_with: [],
          who_may_see: null,
          where_it_sits: { parent: null, siblings: [], children: [] },
        } as never);
      },
    );
    return {
      sheet: document.querySelector("[data-metric-sheet='shop.orders']"),
      // What the sheet asks for its value, under the page's filters.
      values: client.getQueryCache().findAll({ queryKey: ["pages", "tile"] }),
    };
  };
  // With one value the sheet is there, and reads its value.
  const one = await open(["Globex"]);
  expect(one.sheet).not.toBeNull();
  expect(one.values).toHaveLength(1);
  close();

  const two = await open(["Initech", "Globex"]);
  expect(panel()).not.toBeNull();
  expect(two.sheet).toBeNull();
  expect(two.values).toEqual([]);
});
