import { act } from "react";
import { afterEach, expect, it } from "vitest";
import { shellQuery } from "../pages/data";
import { close, openAt, SHELL } from "../pages/test-open";
import { press, useDialogs } from "./dialog-test";

useDialogs();
afterEach(() => {
  close();
});

const menu = () => {
  const found = document.querySelector<HTMLDialogElement>(
    'dialog[aria-label="Search and commands"]',
  );
  if (found === null) throw new Error("no command menu");
  return found;
};
const field = () => {
  const found = menu().querySelector<HTMLInputElement>("[role=combobox]");
  if (found === null) throw new Error("no command field");
  return found;
};
const groups = () =>
  [...menu().querySelectorAll("[role=listbox] > [role=group]")].map((group) =>
    group.getAttribute("aria-label"),
  );
const options = () => [...menu().querySelectorAll("[role=option]")];
const labels = () =>
  options().map(
    (option) => option.querySelector(".command-label")?.textContent,
  );
const selected = () =>
  menu().querySelector("[role=option][aria-selected=true] .command-label")
    ?.textContent;

function openMenu() {
  act(() => {
    press("k", window, { metaKey: true });
  });
}

async function type(value: string) {
  const input = field();
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    // The metric search waits 150 ms after the last key.
    await new Promise((resolve) => setTimeout(resolve, 200));
  });
}

it("opens on ⌘K with Go to and Actions, the field focused", async () => {
  await openAt("/catalog");
  expect(menu().open).toBe(false);
  openMenu();
  expect(menu().open).toBe(true);
  expect(document.activeElement).toBe(field());
  expect(groups()).toEqual(["Go to", "Actions"]);
  expect(labels()).toEqual(
    expect.arrayContaining([
      "Sales overview",
      "How it works",
      "Catalog",
      "Search",
      "Alerts",
      "Reports",
      "Copy link to this page",
      "Keyboard shortcuts",
    ]),
  );
  // An entity page opens on the choice of its entity.
  expect(labels()).toContain("Partner");
  // The filter bar's actions belong to a dashboard page.
  expect(labels()).not.toContain("Add a filter");
  expect(field().getAttribute("aria-activedescendant")).toBe(options()[0]?.id);
});

it("offers no page or place of a section the project turned off", async () => {
  await openAt("/", (client) => {
    client.setQueryData(shellQuery.queryKey, {
      ...SHELL,
      ui: {
        enabled: true,
        sections: { off: ["catalog", "reports", "inbox", "pages"] },
        links: {},
      },
    });
  });
  openMenu();
  expect(labels()).toContain("Search");
  for (const label of [
    "Catalog",
    "Reports",
    "Alerts",
    "Sales overview",
    "How it works",
  ])
    expect(labels()).not.toContain(label);
});

it("filters pages and actions, marks the matching letters, and ends with search everything", async () => {
  await openAt("/catalog");
  openMenu();
  await type("cat");
  expect(groups()).toEqual(["Pages", "Search"]);
  expect(labels()).toEqual(["Catalog", 'Search everything for "cat"']);
  expect(options()[0]?.querySelector("mark")?.textContent).toBe("Cat");
  await type("dark");
  expect(labels()).toEqual([
    "Use the dark theme",
    'Search everything for "dark"',
  ]);
});

it("lists matching metrics from the search API", async () => {
  await openAt("/catalog", (client) => {
    client.setQueryData(
      ["search", "command-menu", "net", "entity,metric,block"],
      {
        anchors: [
          {
            id: "metric:shop.net_sales",
            name: "shop.net_sales",
            kind: "metric",
            aliases: [],
            from_template: false,
            score: 0.9,
            summary: "",
          },
        ],
        mode: "words",
        truncated: false,
      },
    );
  });
  openMenu();
  await type("net");
  expect(groups()).toContain("Metrics");
  const metric = options().find(
    (option) => option.getAttribute("title") === "shop.net_sales",
  );
  expect(metric?.querySelector(".command-kind")?.textContent).toBe("Metric");
});

it("lists what carries the name first, with its kind, and opens its page", async () => {
  const { router } = await openAt("/catalog", (client) => {
    client.setQueryData(
      ["search", "command-menu", "harbour", "entity,metric,block"],
      {
        anchors: [
          {
            id: "entity:partners/AE:12",
            name: "Harbour Club",
            kind: "entity",
            aliases: [],
            from_template: false,
            score: 2.9,
            summary: "Partner",
          },
        ],
        mode: "words",
        truncated: false,
      },
    );
  });
  openMenu();
  await type("harbour");
  expect(groups()).toEqual(["By name", "Search"]);
  expect(selected()).toBe("Harbour Club");
  expect(options()[0]?.querySelector(".command-kind")?.textContent).toBe(
    "Partner",
  );
  await act(async () => {
    press("Enter", field());
    await router.load();
  });
  expect(router.state.location.pathname).toBe("/pages/partners/AE%3A12");
});

it("says under the results what it could not search by name, found or not", async () => {
  const hit = {
    id: "entity:partners/AE:12",
    name: "Harbour Club",
    kind: "entity",
    aliases: [],
    from_template: false,
    score: 2.9,
    summary: "Partner",
  };
  await openAt("/catalog", (client) => {
    for (const [q, anchors, unsearched] of [
      ["harbour", [hit], ["Order", "Venue"]],
      ["harbours", [], ["Order"]],
      ["harbou", [hit], undefined],
    ] as const)
      client.setQueryData(
        ["search", "command-menu", q, "entity,metric,block"],
        {
          anchors,
          mode: "words",
          truncated: false,
          ...(unsearched && { unsearched }),
        },
      );
  });
  const note = () => document.querySelector(".command-note");
  openMenu();
  expect(note()).toBeNull();
  await type("harbour");
  expect(note()?.textContent).toBe("Not searched by name: Order, Venue.");
  // It is no row: the arrow keys and a screen reader's count pass it by.
  expect(note()?.closest("[role=listbox]")).toBeNull();
  await type("harbours");
  expect(note()?.textContent).toBe("Not searched by name: Order.");
  await type("harbou");
  expect(note()).toBeNull();
});

it("keeps the row the reader moved to when names arrive above it", async () => {
  const { client } = await openAt("/catalog");
  openMenu();
  await type("rep");
  act(() => {
    press("ArrowDown", field());
  });
  expect(selected()).toBe('Search everything for "rep"');
  await act(async () => {
    client.setQueryData(
      ["search", "command-menu", "rep", "entity,metric,block"],
      {
        anchors: [
          {
            id: "entity:partners/AE:7",
            name: "Rep Room",
            kind: "entity",
            aliases: [],
            from_template: false,
            score: 2.9,
            summary: "Partner",
          },
        ],
        mode: "words",
        truncated: false,
      },
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  expect(labels()[0]).toBe("Rep Room");
  expect(selected()).toBe('Search everything for "rep"');
});

it("moves with the arrow keys and the pointer, and Enter runs the active row", async () => {
  const { router } = await openAt("/catalog");
  openMenu();
  await type("rep");
  expect(selected()).toBe("Reports");
  act(() => {
    press("ArrowDown", field());
  });
  expect(selected()).toBe('Search everything for "rep"');
  act(() => {
    press("ArrowDown", field());
  });
  expect(selected()).toBe("Reports");
  act(() => {
    press("ArrowUp", field());
  });
  expect(selected()).toBe('Search everything for "rep"');
  act(() => {
    options()[0]?.dispatchEvent(
      new MouseEvent("pointermove", { bubbles: true }),
    );
  });
  expect(selected()).toBe("Reports");
  expect(field().getAttribute("aria-activedescendant")).toBe(options()[0]?.id);
  await act(async () => {
    press("Enter", field());
    await router.load();
  });
  expect(menu().open).toBe(false);
  expect(router.state.location.pathname).toBe("/reports");
});

it("opens /search with the query from its last row", async () => {
  const { router } = await openAt("/catalog");
  openMenu();
  await type("net sales");
  act(() => {
    press("End", field());
  });
  expect(selected()).toBe('Search everything for "net sales"');
  await act(async () => {
    press("Enter", field());
    await router.load();
  });
  expect(router.state.location.pathname).toBe("/search");
  expect(router.state.location.search).toMatchObject({ q: "net sales" });
});

it("drives the dashboard's filter bar through the mb:filter-command event", async () => {
  await openAt("/pages/sales/overview");
  const actions: unknown[] = [];
  const listen = (event: Event) => {
    if (event instanceof CustomEvent) actions.push(event.detail);
  };
  window.addEventListener("mb:filter-command", listen);
  try {
    openMenu();
    expect(labels()).toEqual(
      expect.arrayContaining([
        "Change the period",
        "Add a filter",
        "Compare, on or off",
      ]),
    );
    await type("filter");
    expect(selected()).toBe("Add a filter");
    act(() => {
      press("Enter", field());
    });
    expect(menu().open).toBe(false);
    expect(actions).toEqual([{ action: "add-filter" }]);
  } finally {
    window.removeEventListener("mb:filter-command", listen);
  }
});

it("closes on Escape", async () => {
  await openAt("/catalog");
  openMenu();
  act(() => {
    press("Escape", field());
  });
  expect(menu().open).toBe(false);
});

it("marks matches as elements and never parses a label as HTML", async () => {
  await openAt("/catalog", (client) => {
    const shell = structuredClone(SHELL);
    const page = shell.groups[0]?.pages[0];
    if (page === undefined) throw new Error("no page");
    page.title = "Sales <b>overview</b> & <img src=x>";
    client.setQueryData(shellQuery.queryKey, shell);
  });
  openMenu();
  await type("overview");
  const row = options().find((option) =>
    option.textContent.includes("Sales <b>"),
  );
  const label = row?.querySelector(".command-label");
  expect(label?.textContent).toBe("Sales <b>overview</b> & <img src=x>");
  expect(label?.querySelector("b, img")).toBeNull();
  expect(
    [...(label?.querySelectorAll("mark") ?? [])].map(
      (mark) => mark.textContent,
    ),
  ).toEqual(["overview"]);
});

it("lists a few charts and tables under the names, and opens one at its block", async () => {
  const block = (at: number, name: string, strong = true) => ({
    id: `block:sales/week/0.${String(at)}-0123456789ab`,
    name,
    kind: "block",
    aliases: [],
    from_template: false,
    score: 0.016,
    summary: "",
    strong,
    page: { path: "sales/week", title: "Weekly sales" },
  });
  const { router } = await openAt("/catalog", (client) => {
    client.setQueryData(
      ["search", "command-menu", "sales", "entity,metric,block"],
      {
        anchors: [
          block(0, "Barely about it", false),
          block(1, "Sales by market"),
          block(2, "Sales by week"),
          block(3, "Sales by channel"),
          block(4, "Sales by brand"),
        ],
        mode: "words",
        truncated: false,
      },
    );
  });
  openMenu();
  await type("sales");
  expect(groups()).toEqual(["On your pages", "Pages", "Search"]);
  expect(labels().slice(0, 3)).toEqual([
    "Sales by market",
    "Sales by week",
    "Sales by channel",
  ]);
  expect(labels()).not.toContain("Sales by brand");
  expect(options()[0]?.querySelector(".command-kind")?.textContent).toBe(
    "Weekly sales",
  );
  await act(async () => {
    press("Enter", field());
    await router.load();
  });
  expect(router.state.location.pathname).toBe("/pages/sales/week");
  expect(router.state.location.hash).toBe("block=0.1-0123456789ab");
});
