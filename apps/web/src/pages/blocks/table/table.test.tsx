import { notifyManager } from "@tanstack/react-query";
import { act } from "react";
import { afterEach, expect, it } from "vitest";
import { pageQuery } from "../../data";
import { pageFilters } from "../../filters";
import { close, openAt, PAGE, SHELL, TODAY } from "../../test-open";
import { tableQuery } from "./data";
import { record } from "../records/fixtures";
import { recordsQuery } from "../records/data";
import { ACTION } from "../records/fixtures";
import { meQuery } from "../../../shell/theme";

const FILTERS = pageFilters(
  SHELL.filters,
  {},
  { today: TODAY, weekStarts: "monday" },
);
const INPUTS = {
  rows: "shop.name",
  columns: [
    { dimension: "shop.status" },
    { metric: "sales", dataset: "shop", bar: true },
    { record: "note", show: "latest" },
  ],
  search: true,
  segments: { "shop.status": ["watch", "healthy"], mine: "shop.owner" },
  page_size: 2,
  link: "sales/[partner]",
  actions: ["add_note"],
};
const ROWS = [
  ["Amber", "a", "watch", "viewer@example.test", 20],
  ["Birch", "b", "healthy", "other@example.test", 40],
  ["Cedar", "c", "watch", "Viewer", 10],
].map(([name, id, status, owner, sales]) => ({
  "shop.name": name,
  "shop.id": id,
  "shop.status": status,
  "shop.owner": owner,
  sales,
}));
afterEach(close);
const show = (csv = true, records = true) =>
  openAt("/pages/sales/overview", (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      csv,
      sections: [{ blocks: [{ table: INPUTS }] }],
    });
    client.setQueryData(
      tableQuery(INPUTS, FILTERS, null, undefined, "person:viewer").queryKey,
      {
        rows: ROWS,
        key: "shop.id",
        data: { columns: [], rows: [] },
        formats: { sales: "€#,##0.00" },
        csv: "/api/v1/query-results/result.csv",
        capped: false,
      },
    );
    client.setQueryData(
      recordsQuery("note", ["a", "b"], "person:viewer").queryKey,
      {
        records: records
          ? [{ ...record("n", TODAY, "Call again"), key: "b" }]
          : [],
      },
    );
    client.setQueryData(recordsQuery("note", ["c"], "person:viewer").queryKey, {
      records: [],
    });
    client.setQueryData(recordsQuery("note", ["b"], "person:viewer").queryKey, {
      records: [{ ...record("n", TODAY, "Call again"), key: "b" }],
    });
    client.setQueryData(
      recordsQuery("note", ["a", "c"], "person:viewer").queryKey,
      {
        records: [],
      },
    );
  });
const button = (name: string) => {
  const found = [...document.querySelectorAll("button")].find(
    (each) => each.textContent === name,
  );
  if (!found) throw new Error(`Missing button ${name}`);
  return found;
};
const click = async (name: string) => {
  await act(async () => {
    button(name).click();
    await new Promise<void>((resolve) => {
      notifyManager.schedule(resolve);
    });
  });
};
const titles = () =>
  [...document.querySelectorAll(".data-title")].map((each) => each.textContent);

it("keeps anonymous table rows and links without private notes, history or actions", async () => {
  const { client } = await openAt("/pages/sales/overview", (client) => {
    client.setQueryData(meQuery.queryKey, {
      kind: "anonymous",
      id: "anonymous",
      name: "Public demo",
      email: "",
      may_admin: false,
      theme: "system",
    });
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      actions: [{ ...ACTION, name: "add_note" }],
      parameter: { name: "account", dimension: "shop.id", value: "b" },
      sections: [
        { blocks: [{ table: INPUTS }] },
        {
          title: "Notes and history",
          blocks: [{ records: { type: "note", history: true } }],
        },
      ],
    });
    const parameter = { name: "account", dimension: "shop.id", value: "b" };
    const data = {
      rows: ROWS,
      key: "shop.id",
      data: { columns: [], rows: [] },
      formats: {},
      csv: "/api/v1/query-results/public-result.csv",
      capped: false,
    };
    client.setQueryData(
      tableQuery(INPUTS, FILTERS, parameter, undefined, "anonymous").queryKey,
      data,
    );
    client.setQueryData(
      tableQuery(INPUTS, FILTERS, parameter, undefined, "person:viewer")
        .queryKey,
      {
        ...data,
        rows: [{ ...ROWS[0], "shop.name": "Private row" }],
        csv: "/api/v1/query-results/private-result.csv",
        capped: false,
      },
    );
    client.setQueryData(recordsQuery("note", ["b"], "person:viewer").queryKey, {
      records: [record("private", TODAY, "Private note")],
    });
  });
  expect(titles()).toEqual(["Birch", "Amber"]);
  expect(document.querySelector("a[href='/pages/sales/b']")).not.toBeNull();
  expect(document.querySelector("a[download]")?.getAttribute("href")).toBe(
    "/api/v1/query-results/public-result.csv",
  );
  const body = document.querySelector("main");
  expect(body?.textContent).not.toMatch(
    /Private row|Private note|Notes and history|Actions|Record:note|Mine/,
  );
  expect(
    client.getQueryCache().findAll({ queryKey: ["pages", "records"] }),
  ).toHaveLength(1);
});

it("pages rows, links by their key, scales bars, joins records by key and downloads the stored result", async () => {
  await show();
  expect(titles()).toEqual(["Birch", "Amber"]);
  expect(document.querySelector("a[href='/pages/sales/a']")).not.toBeNull();
  expect(
    document.querySelector("[data-bar] rect:last-child")?.getAttribute("width"),
  ).toBe("100%");
  expect(
    document.querySelector("[data-bar] rect:last-child")?.getAttribute("class"),
  ).toContain("fill-(--mb-accent)");
  expect(document.querySelector("progress")).toBeNull();
  expect(
    document
      .querySelectorAll("[data-bar] rect:last-child")[1]
      ?.getAttribute("width"),
  ).toBe("50%");
  expect(
    document
      .querySelector("a[href='/pages/sales/a']")
      ?.classList.contains("link"),
  ).toBe(true);
  // Each row is its title's link as a card: one stretched link, buttons lifted above it.
  const linked = document.querySelectorAll("tr.data-row.link-card");
  expect(linked.length).toBe(document.querySelectorAll(".data-row").length);
  expect(linked[0]?.querySelectorAll("a.link-card-target")).toHaveLength(1);
  expect(
    linked[0]?.querySelector("th.data-title a.link-card-target"),
  ).not.toBeNull();
  expect(document.querySelectorAll(".data-row")[0]?.textContent).toContain(
    "Call again",
  );
  expect(document.querySelectorAll(".data-row")[1]?.textContent).not.toContain(
    "Call again",
  );
  expect(document.querySelector("a[download]")?.getAttribute("href")).toBe(
    "/api/v1/query-results/result.csv",
  );
  await click("Next");
  expect(titles()).toEqual(["Cedar"]);
  expect(document.querySelector(".data-cell[data-label]")).not.toBeNull();
});
it("sorts any column, searches dimensions and counts segments before paging", async () => {
  await show();
  await click("Sales");
  expect(titles()).toEqual(["Cedar", "Amber"]);
  await click("Watch (2)");
  expect(titles()).toEqual(["Cedar", "Amber"]);
  await click("Mine (2)");
  expect(titles()).toEqual(["Cedar", "Amber"]);
  const search = document.querySelector(
    "[data-block=table] input[type=search]",
  );
  if (!(search instanceof HTMLInputElement)) throw new Error("Missing search");
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )?.set?.call(search, "Cedar");
    search.dispatchEvent(new Event("input", { bubbles: true }));
    await new Promise<void>((resolve) => {
      notifyManager.schedule(resolve);
    });
  });
  expect(titles()).toEqual(["Cedar"]);
});
it("turns CSV off at the page", async () => {
  await show(false);
  expect(titles()).toEqual(["Birch", "Amber"]);
  expect(document.querySelector("a[download]")).toBeNull();
});

it("formats currency cells and aligns the metric header and values", async () => {
  const { client } = await show();
  await act(async () => {
    client.setQueryData(
      tableQuery(INPUTS, FILTERS, null, undefined, "person:viewer").queryKey,
      {
        rows: [
          { ...ROWS[0], sales: "87.7954" },
          { ...ROWS[1], sales: "0.0040" },
        ],
        key: "shop.id",
        data: { columns: [], rows: [] },
        formats: { sales: "€#,##0.00" },
        csv: "/api/v1/query-results/result.csv",
        capped: false,
      },
    );
    await new Promise<void>((resolve) => {
      notifyManager.schedule(resolve);
    });
  });
  expect(document.querySelectorAll(".data-row")[0]?.textContent).toContain(
    "€87.80",
  );
  expect(document.querySelectorAll(".data-row")[1]?.textContent).toContain(
    "€0.00",
  );
  // A number column is the kit's: right aligned in tabular figures.
  expect(
    document.querySelector("th[aria-sort=descending]")?.className,
  ).toContain("mb-table-num");
  expect(
    document.querySelector("[data-bar]")?.parentElement?.className,
  ).toContain("justify-end");
  expect(
    document.querySelector("select[aria-label='Sort rows']")?.closest("label")
      ?.className,
  ).toContain("whitespace-nowrap");
});

it("shows a conditional format's label as a chip in its section's kit status", async () => {
  const { client } = await show();
  await act(async () => {
    client.setQueryData(
      tableQuery(INPUTS, FILTERS, null, undefined, "person:viewer").queryKey,
      {
        rows: [
          { ...ROWS[0], sales: "2" },
          { ...ROWS[1], sales: "0" },
        ],
        key: "shop.id",
        data: { columns: [], rows: [] },
        formats: {
          sales: '[>=2][status:worse]"At risk";[>=1]"Watch";"Healthy"',
        },
        csv: "/api/v1/query-results/result.csv",
        capped: false,
      },
    );
    await new Promise<void>((resolve) => {
      notifyManager.schedule(resolve);
    });
  });
  const rows = document.querySelectorAll(".data-row");
  expect(rows[0]?.textContent).toContain("At risk");
  expect(rows[1]?.textContent).toContain("Healthy");
  expect(rows[0]?.querySelector("[data-status=worse]")?.className).toContain(
    "bg-worse-soft text-worse",
  );
  expect(rows[1]?.querySelector("[data-status]")).toBeNull();
});

it("reverses the default metric order with the phone direction control", async () => {
  await show();
  await click("Descending");
  expect(titles()).toEqual(["Cedar", "Amber"]);
  await click("Ascending");
  expect(titles()).toEqual(["Birch", "Amber"]);
});

it("scales fractional bars to the column maximum", async () => {
  const { client } = await show();
  await act(async () => {
    client.setQueryData(
      tableQuery(INPUTS, FILTERS, null, undefined, "person:viewer").queryKey,
      {
        rows: [
          { ...ROWS[0], sales: "0.0040" },
          { ...ROWS[1], sales: "0.0020" },
        ],
        key: "shop.id",
        data: { columns: [], rows: [] },
        formats: { sales: "€#,##0.00" },
        csv: "/api/v1/query-results/result.csv",
        capped: false,
      },
    );
    await new Promise<void>((resolve) => {
      notifyManager.schedule(resolve);
    });
  });
  expect(
    [...document.querySelectorAll("[data-bar] rect:last-child")].map((fill) =>
      fill.getAttribute("width"),
    ),
  ).toEqual(["100%", "50%"]);
});

it("breaks equal metric values by key and retains missing segment values only in All", async () => {
  const { client } = await show();
  await act(async () => {
    client.setQueryData(
      tableQuery(INPUTS, FILTERS, null, undefined, "person:viewer").queryKey,
      {
        rows: [
          { ...ROWS[2], sales: 40, "shop.status": null },
          { ...ROWS[1], sales: 40 },
          { ...ROWS[0], sales: 40, "shop.status": "" },
        ],
        key: "shop.id",
        data: { columns: [], rows: [] },
        formats: { sales: "€#,##0.00" },
        csv: "/api/v1/query-results/result.csv",
        capped: false,
      },
    );
    await new Promise<void>((resolve) => {
      notifyManager.schedule(resolve);
    });
  });
  expect(titles()).toEqual(["Amber", "Birch"]);
  expect(button("All (3)")).toBeDefined();
  expect(button("Watch (0)")).toBeDefined();
  expect(button("Healthy (1)")).toBeDefined();
  await click("Healthy (1)");
  expect(titles()).toEqual(["Birch"]);
  await click("All (3)");
  await click("Next");
  expect(titles()).toEqual(["Cedar"]);
});
