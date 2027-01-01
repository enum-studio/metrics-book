import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { brandQuery } from "../shell/brand";
import {
  optionsQuery,
  optionsSourceQuery,
  pageQuery,
  shellQuery,
} from "./data";
import { entityPagePath } from "./filters";
import { FILTER_COMMAND, type FilterCommand } from "./filter-bar";
import { close, openAt, PAGE, SHELL } from "./test-open";

afterEach(close);

const bar = () => {
  const found = document.querySelector("fieldset");
  if (found === null) throw new Error("no filter bar");
  return found;
};
const chip = (name: string) => {
  const found = bar().querySelector<HTMLElement>(`[data-filter='${name}']`);
  if (found === null) throw new Error(`no chip ${name}`);
  return found;
};
const addButton = () => {
  const found = bar().querySelector<HTMLButtonElement>("[data-filter-add]");
  if (found === null) throw new Error("no + Filter");
  return found;
};
const popover = () => document.querySelector<HTMLElement>(".pop");
const row = (text: string) => {
  const found = [
    ...(popover()?.querySelectorAll<HTMLElement>(".opt-row") ?? []),
  ].find((each) => each.textContent === text);
  if (found === undefined) throw new Error(`no row ${text}`);
  return found;
};
const command = (action: FilterCommand) => {
  act(() => {
    window.dispatchEvent(
      new CustomEvent(FILTER_COMMAND, { detail: { action } }),
    );
  });
};
const type = (input: HTMLInputElement, value: string) => {
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
/** A dataset whose joins narrow nothing. */
const NO_JOINS = {
  dataset: "shop",
  detail: { dimensions: [], models: [], relationships: [] },
} as never;
const seedCountries =
  (values: string[]) =>
  (client: Parameters<NonNullable<Parameters<typeof openAt>[1]>>[0]) => {
    client.setQueryData(
      optionsSourceQuery("partners.country", ["shop"]).queryKey,
      NO_JOINS,
    );
    client.setQueryData(optionsQuery("partners.country", "shop").queryKey, {
      values,
      by: [],
      whole: true,
    });
  };

it("shows period and comparison as chips at their defaults, and an unset dimension only under + Filter", async () => {
  await openAt("/pages/sales/overview");
  expect(
    [...bar().querySelectorAll(".chip")].map((each) =>
      [...each.querySelectorAll(".chip-k, .chip-v")].map(
        (part) => part.textContent,
      ),
    ),
  ).toEqual([["Period", "Month to date"], ["Compare", "Prior period"], []]);
  expect(addButton().textContent).toBe("Filter");
  expect(bar().querySelector("[data-filter='country']")).toBeNull();
  expect(document.querySelector("[aria-label=Currency]")).toBeNull();
});

it("reads a link's filters and writes a chosen period and comparison back to the URL", async () => {
  const { router } = await openAt(
    "/pages/sales/overview?period=last_month&country=DK&country=SE",
  );
  expect(chip("period").querySelector(".chip-v")?.textContent).toBe(
    "Last month",
  );
  expect(chip("compare").getAttribute("aria-description")).toMatch(
    /1\D+30 Sept? 2026/u,
  );
  expect(chip("country").textContent).toContain("2 chosen");
  act(() => {
    chip("compare").click();
  });
  expect(chip("compare").getAttribute("aria-expanded")).toBe("true");
  expect(row("Prior period").getAttribute("aria-pressed")).toBe("true");
  expect(document.activeElement).toBe(row("Prior period"));
  await act(async () => {
    row("None").click();
    await router.invalidate();
  });
  expect(router.state.location.search).toEqual({
    period: "last_month",
    country: ["DK", "SE"],
    compare: "none",
  });
  expect(popover()).toBeNull();
  expect(chip("compare").querySelector(".chip-v")?.textContent).toBe("None");
  expect(chip("compare").hasAttribute("aria-description")).toBe(false);
});

it("shows the comparison dates in the project's locale on the chip and in its menu", async () => {
  await openAt("/pages/sales/overview?period=last_quarter", (client) => {
    client.setQueryData(brandQuery.queryKey, (brand) =>
      brand === undefined ? undefined : { ...brand, locale: "fr-FR" },
    );
  });
  const dates = chip("compare").getAttribute("aria-description");
  expect(dates).toMatch(/1(?:er)? avr.*30 juin 2026/u);
  expect(chip("compare").querySelector(".filter-dates")?.textContent).toBe(
    dates,
  );
  act(() => {
    chip("compare").click();
  });
  expect(popover()?.querySelector(".pop-note")?.textContent).toBe(dates);
});

it("keeps the chosen period's name on its first day, with the dates it covers and why", async () => {
  const onFirst = (period: string, locale = "en-GB") =>
    openAt(`/pages/sales/overview?period=${period}`, (client) => {
      const days = { today: "2027-01-01", through: "2026-12-31" };
      client.setQueryData(pageQuery("sales/overview").queryKey, {
        ...PAGE,
        days,
      });
      client.setQueryData(brandQuery.queryKey, (brand) =>
        brand === undefined ? undefined : { ...brand, locale },
      );
    });
  await onFirst("month_to_date");
  const why = "January has no complete day yet, so this is December.";
  const dates = chip("period").querySelector(".filter-dates")?.textContent;
  expect(chip("period").querySelector(".chip-v")?.textContent).toBe(
    "Month to date",
  );
  expect(dates).toMatch(/^1\D+31 Dec 2026$/u);
  expect(chip("period").title).toBe(why);
  expect(chip("period").getAttribute("aria-description")).toBe(
    `${String(dates)}. ${why}`,
  );
  // Compared as any whole month, so neither chip says there is nothing yet.
  expect(chip("compare").getAttribute("aria-description")).toMatch(
    /^1\D+30 Nov 2026$/u,
  );
  act(() => {
    chip("period").click();
  });
  expect(popover()?.querySelector(".pop-note")?.textContent).toContain(why);
  close();
  await onFirst("month_to_date", "fr-FR");
  expect(chip("period").title).toBe(
    "janvier has no complete day yet, so this is décembre.",
  );
  close();
  await onFirst("today");
  expect(chip("period").hasAttribute("title")).toBe(false);
  expect(chip("period").getAttribute("aria-description")).toMatch(/, so far$/u);
});

it("adds a filter from + Filter: the unset declared dimensions, then the chosen one's values to search and check", async () => {
  const { router } = await openAt(
    "/pages/sales/overview",
    seedCountries(["DK", "SE", "NO"]),
  );
  act(() => {
    addButton().click();
  });
  expect(popover()?.textContent).toContain("Add a filter");
  expect(
    [...(popover()?.querySelectorAll(".opt-row") ?? [])].map(
      (each) => each.textContent,
    ),
  ).toEqual(["Country"]);
  act(() => {
    row("Country").click();
  });
  const boxes = () => [
    ...(popover()?.querySelectorAll<HTMLInputElement>("input[type=checkbox]") ??
      []),
  ];
  expect(boxes()).toHaveLength(3);
  const search = popover()?.querySelector<HTMLInputElement>(
    "[aria-label='Search Country']",
  );
  if (search === null || search === undefined) throw new Error("no search");
  type(search, "s");
  expect(boxes()).toHaveLength(1);
  await act(async () => {
    boxes()[0]?.click();
    await router.invalidate();
  });
  expect(router.state.location.search).toEqual({ country: ["SE"] });
  expect(chip("country").querySelector(".chip-v")?.textContent).toBe("SE");
});

it("keeps focus in + Filter by keyboard: the values' search after a dimension, + Filter after Escape, the dimensions on reopening", async () => {
  await openAt("/pages/sales/overview", seedCountries(["DK", "SE", "NO"]));
  act(() => {
    addButton().click();
  });
  expect(document.activeElement).toBe(row("Country"));
  // Enter on a focused button activates it, as a click.
  act(() => {
    row("Country").click();
  });
  const search = popover()?.querySelector<HTMLInputElement>(
    "[aria-label='Search Country']",
  );
  expect(search).toBeTruthy();
  expect(document.activeElement).toBe(search);
  act(() => {
    document.activeElement?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
  });
  expect(popover()).toBeNull();
  expect(document.activeElement).toBe(addButton());
  act(() => {
    addButton().click();
  });
  expect(popover()?.textContent).toContain("Add a filter");
  expect(document.activeElement).toBe(row("Country"));
});

it("reopens + Filter on the dimensions after a press outside closed it, and after another chip opened", async () => {
  await openAt("/pages/sales/overview", seedCountries(["DK", "SE", "NO"]));
  const pickCountry = () => {
    act(() => {
      addButton().click();
    });
    act(() => {
      row("Country").click();
    });
    expect(
      popover()?.querySelector("[aria-label='Search Country']"),
    ).toBeTruthy();
  };
  const reopensOnDimensions = () => {
    act(() => {
      addButton().click();
    });
    expect(popover()?.textContent).toContain("Add a filter");
    expect(
      [...(popover()?.querySelectorAll(".opt-row") ?? [])].map(
        (each) => each.textContent,
      ),
    ).toEqual(["Country"]);
  };

  pickCountry();
  act(() => {
    document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  });
  expect(popover()).toBeNull();
  reopensOnDimensions();
  act(() => {
    addButton().click();
  });

  pickCountry();
  act(() => {
    chip("period").click();
  });
  expect(chip("period").getAttribute("aria-expanded")).toBe("true");
  expect(addButton().getAttribute("aria-expanded")).toBe("false");
  act(() => {
    chip("period").click();
  });
  reopensOnDimensions();
});

it("moves focus to + Filter after removing a dimension's chip", async () => {
  const { router } = await openAt("/pages/sales/overview?country=DK");
  const remove = chip("country").querySelector<HTMLButtonElement>(".dim-x");
  remove?.focus();
  await act(async () => {
    remove?.click();
    await router.invalidate();
  });
  expect(bar().querySelector("[data-filter='country']")).toBeNull();
  expect(document.activeElement).toBe(addButton());
});

it("leaves + Filter out when every declared dimension is already set", async () => {
  await openAt("/pages/sales/overview?country=DK");
  expect(bar().querySelector("[data-filter-add]")).toBeNull();
  // The shortcut then opens the chip there is.
  act(() => {
    window.dispatchEvent(
      new CustomEvent("mb:filter-command", {
        detail: { action: "add-filter" },
      }),
    );
  });
  expect(
    chip("country").querySelector(".dim-open")?.getAttribute("aria-expanded"),
  ).toBe("true");
});

it("removes a set dimension with its chip's remove button", async () => {
  const { router } = await openAt(
    "/pages/sales/overview?country=DK&period=last_month",
  );
  const remove = chip("country").querySelector<HTMLButtonElement>(
    "button[aria-label='Remove the country filter']",
  );
  await act(async () => {
    remove?.click();
    await router.invalidate();
  });
  expect(router.state.location.search).toEqual({ period: "last_month" });
  expect(bar().querySelector("[data-filter='country']")).toBeNull();
});

it("opens on a dimension's default, clears it to a link that stays clear, and resets to it", async () => {
  const { router } = await openAt("/pages/sales/overview", (client) => {
    client.setQueryData(shellQuery.queryKey, {
      ...SHELL,
      filters: SHELL.filters.map((filter) =>
        filter.name === "country" ? { ...filter, default: "DK" } : filter,
      ),
    });
  });
  const button = (text: string) =>
    [...bar().querySelectorAll("button")].find(
      (each) => each.textContent === text,
    );
  expect(chip("country").textContent).toContain("DK");
  expect(router.state.location.search).toEqual({});
  expect(button("Reset filters")).toBeUndefined();
  await act(async () => {
    chip("country").querySelector<HTMLButtonElement>(".dim-x")?.click();
    await router.invalidate();
  });
  expect(bar().querySelector("[data-filter='country']")).toBeNull();
  expect(router.state.location.searchStr).toBe("?country=");
  // The last of the filters' own controls; the page's actions follow it.
  expect(
    [...bar().querySelectorAll("button")]
      .filter((each) => each.closest("[data-strip-end]") === null)
      .at(-1),
  ).toBe(button("Reset filters"));
  await act(async () => {
    button("Reset filters")?.click();
    await router.invalidate();
  });
  expect(chip("country").textContent).toContain("DK");
  expect(router.state.location.search).toEqual({});
});

it("shows a dimension's values as words, keeping the raw value as the filter value and in title", async () => {
  const { router } = await openAt(
    "/pages/sales/overview?country=no_tracked_visit",
    seedCountries(["no_tracked_visit", "web"]),
  );
  const open = chip("country").querySelector<HTMLButtonElement>(".dim-open");
  expect(open?.querySelector(".chip-v")?.textContent).toBe("No Tracked Visit");
  expect(open?.getAttribute("title")).toBe("no_tracked_visit");
  act(() => {
    open?.click();
  });
  const option = row("No Tracked Visit");
  expect(option.getAttribute("title")).toBe("no_tracked_visit");
  expect(option.querySelector("input")?.checked).toBe(true);
  await act(async () => {
    row("Web").querySelector("input")?.click();
    await router.invalidate();
  });
  expect(router.state.location.search).toEqual({
    country: ["no_tracked_visit", "web"],
  });
});

it("leaves the entity to the title: the bar holds the page's own filters", async () => {
  await openAt("/pages/sales/overview", (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      filters: ["period"],
      parameter: {
        name: "partner",
        dimension: "partners.partner",
        value: "no_tracked_visit",
      },
    });
  });
  expect(
    [...bar().querySelectorAll("[data-filter]")].map((each) =>
      each.getAttribute("data-filter"),
    ),
  ).toEqual(["period"]);
  expect(bar().textContent).not.toContain("Compare");
});

it("follows mb:filter-command: opens the period, opens + Filter and toggles the comparison", async () => {
  const { router } = await openAt("/pages/sales/overview");
  command("open-period");
  expect(chip("period").getAttribute("aria-expanded")).toBe("true");
  expect(popover()?.textContent).toContain("Month to date");
  command("add-filter");
  expect(chip("period").getAttribute("aria-expanded")).toBe("false");
  expect(addButton().getAttribute("aria-expanded")).toBe("true");
  await act(async () => {
    window.dispatchEvent(
      new CustomEvent(FILTER_COMMAND, { detail: { action: "toggle-compare" } }),
    );
    await router.invalidate();
  });
  expect(router.state.location.search).toEqual({ compare: "none" });
  await act(async () => {
    window.dispatchEvent(
      new CustomEvent(FILTER_COMMAND, { detail: { action: "toggle-compare" } }),
    );
    await router.invalidate();
  });
  expect(router.state.location.search).toEqual({ compare: "prior_period" });
});

it("does nothing on a command for a filter the page lacks", async () => {
  const { router } = await openAt("/pages/sales/overview", (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      filters: ["period"],
    });
  });
  command("add-filter");
  await act(async () => {
    window.dispatchEvent(
      new CustomEvent(FILTER_COMMAND, { detail: { action: "toggle-compare" } }),
    );
    await router.invalidate();
  });
  command("open-period");
  expect(router.state.location.search).toEqual({});
  expect(bar().querySelector("[data-filter-add]")).toBeNull();
  expect(chip("period").getAttribute("aria-expanded")).toBe("true");
  expect(document.querySelectorAll(".pop")).toHaveLength(1);
});

it.each(["AE:12", "AE:12/3 b", "50%", "A%2FB"])(
  "shows the default an entity page opens on when its key is %s",
  async (key) => {
    const path = entityPagePath("sales/[partner]", key);
    const { router } = await openAt(
      `/pages/${path.split("/").map(encodeURIComponent).join("/")}`,
      (client) => {
        client.setQueryData(shellQuery.queryKey, {
          ...SHELL,
          filters: SHELL.filters.map((filter) =>
            filter.name === "country" ? { ...filter, default: "DK" } : filter,
          ),
        });
        client.setQueryData(pageQuery(path).queryKey, { ...PAGE, path });
      },
    );
    expect(router.state.matches.at(-1)?.params).toMatchObject({ _splat: path });
    expect(chip("country").querySelector(".chip-v")?.textContent).toBe("DK");
  },
);

const DEFINED = [
  { name: "period", kind: "period", default: "month_to_date" },
  { name: "compare", kind: "compare", default: "prior_period" },
  {
    name: "market",
    kind: "dimension",
    dimension: "markets.name",
    show: "always",
  },
  { name: "campaign_name", kind: "dimension", dimension: "campaigns.name" },
  { name: "plan_tier", kind: "dimension", dimension: "plans.tier" },
] as const;
const openDefined = (names: readonly string[]) =>
  openAt("/pages/sales/overview", (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      filters: [...names],
      filter_definitions: DEFINED.filter(({ name }) => names.includes(name)),
    });
  });

it("keeps + Filter for a page's secondary filters beside the market it always shows, with the page's actions at the row's end", async () => {
  await openDefined([
    "period",
    "compare",
    "market",
    "campaign_name",
    "plan_tier",
  ]);
  expect(chip("market").textContent).toContain("All");
  expect(addButton().textContent).toBe("Filter");
  act(() => {
    addButton().click();
  });
  expect(
    [...(popover()?.querySelectorAll(".opt-row") ?? [])].map(
      (each) => each.textContent,
    ),
  ).toEqual(["Campaign name", "Plan tier"]);
  // The buttons of the page end the row; + Filter stays with the filters.
  expect(bar().querySelector("[data-filter-end] [data-filter-add]")).toBeNull();
});

it("has no + Filter where the page lists nothing but period, comparison and an always shown filter", async () => {
  await openDefined(["period", "compare", "market"]);
  expect(chip("market")).not.toBeNull();
  expect(bar().querySelector("[data-filter-add]")).toBeNull();
});

it("draws a filter value that has a description as something to hover, and one without as text", async () => {
  await openAt("/pages/sales/overview", (client) => {
    seedCountries(["DK", "SE"])(client);
    client.setQueryData(shellQuery.queryKey, {
      ...SHELL,
      value_names: {
        "partners.country": {
          descriptions: { DK: "Denmark, the home market." },
        },
      },
    });
  });
  act(() => {
    addButton().click();
  });
  act(() => {
    row("Country").click();
  });
  const rows = [...(popover()?.querySelectorAll(".opt-row") ?? [])];
  expect(rows.map((each) => each.textContent)).toEqual(["DK", "SE"]);
  expect(rows[0]?.querySelector(".explained")).not.toBeNull();
  expect(rows[1]?.querySelector(".explained")).toBeNull();
  // The row's checkbox is the control: it is described by the meaning, and the
  // row's own title no longer covers the panel.
  const boxes = rows.map((each) => each.querySelector("input"));
  expect(boxes[0]?.getAttribute("aria-description")).toContain(
    "Denmark, the home market.",
  );
  expect(boxes[1]?.getAttribute("aria-description")).toBeNull();
  expect(rows[0]?.getAttribute("title")).toBeNull();
  expect(rows[1]?.getAttribute("title")).toBe("SE");
});

/** A phone's window; jsdom has no modal dialog, so it opens as a plain one. */
async function openOnPhone() {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: 375 < Number(/width < (\d+)px/u.exec(query)?.[1]),
  }));
  Object.assign(HTMLDialogElement.prototype, {
    showModal(this: HTMLDialogElement) {
      this.open = true;
    },
    close(this: HTMLDialogElement) {
      this.open = false;
    },
  });
  await openAt("/pages/sales/overview", (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      exports: ["pdf", "present"],
    });
  });
}

it("keeps a phone's buttons in one box at the strip's end, and opens them in a sheet", async () => {
  await openOnPhone();
  const end = bar().querySelector("[data-strip-end]");
  const exporter = end?.querySelector(".filter-actions [data-export-menu]");
  expect(exporter).toBeTruthy();
  const more = end?.querySelector<HTMLButtonElement>("[data-strip-more]");
  const sheet = end?.querySelector("dialog");
  expect(more?.getAttribute("aria-label")).toBe("More actions");
  expect(sheet?.open).toBe(false);
  act(() => {
    more?.click();
  });
  expect(sheet?.open).toBe(true);
  // The same buttons, not drawn again.
  expect(sheet?.querySelector("[data-export-menu]")).toBe(exporter);
  act(() => {
    sheet?.querySelector<HTMLButtonElement>("[aria-label='Close']")?.click();
  });
  expect(sheet?.open).toBe(false);
  expect(document.activeElement).toBe(more);
});

it("draws the same boxes around the buttons on a wide window, shut", async () => {
  await openAt("/pages/sales/overview", (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      exports: ["pdf"],
    });
  });
  // One tree at every width, so a window that crosses 640 loses nothing.
  expect(bar().querySelector("[data-strip-menu] .filter-actions")).toBeTruthy();
  expect(bar().querySelector("dialog")?.open).toBe(false);
});

it("replaces the value of a pick: one filter, and takes it off when chosen again", async () => {
  const { router } = await openAt("/pages/sales/overview", (client) => {
    seedCountries(["DK", "SE"])(client);
    client.setQueryData(shellQuery.queryKey, {
      ...SHELL,
      filters: SHELL.filters.map((filter) =>
        filter.name === "country"
          ? { ...filter, pick: "one" as const }
          : filter,
      ),
    });
  });
  const press = async (found: HTMLElement) => {
    await act(async () => {
      found.click();
      await router.invalidate();
    });
  };
  const opener = () => chip("country").querySelector<HTMLElement>(".dim-open");
  act(() => {
    addButton().click();
  });
  act(() => {
    row("Country").click();
  });
  expect(popover()?.querySelector("input[type=checkbox]")).toBeNull();
  await press(row("SE"));
  expect(router.state.location.search).toEqual({ country: ["SE"] });
  expect(popover()).toBeNull();

  act(() => {
    opener()?.click();
  });
  expect(row("SE").getAttribute("aria-pressed")).toBe("true");
  await press(row("DK"));
  expect(router.state.location.search).toEqual({ country: ["DK"] });
  expect(popover()).toBeNull();

  act(() => {
    opener()?.click();
  });
  await press(row("DK"));
  expect(router.state.location.search).toEqual({});
  expect(bar().querySelector("[data-filter='country']")).toBeNull();
  expect(document.activeElement).toBe(addButton());
});
