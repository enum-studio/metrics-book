import { act } from "react";
import { afterEach, expect, it } from "vitest";
import { treeQuery } from "../api/catalog";
import { pageQuery, type Page } from "./data";
import { close, openAt, PAGE } from "./test-open";

// jsdom draws no top layer.
HTMLDialogElement.prototype.showModal = function () {
  this.open = true;
};
afterEach(close);

const answer = (
  section: string,
  text: string,
  origin: "core" | "project" = "core",
) => ({
  section,
  name: section.charAt(0).toUpperCase() + section.slice(1),
  origin,
  text,
});
const REPORT: Page = {
  ...PAGE,
  hint: "Read it **monthly**.",
  about: [
    [
      answer("question", "Which orders wait?"),
      answer("decision", "The orders to chase."),
      answer("action", "Call the warehouse."),
    ],
    [answer("meeting", "Monday stand-up.", "project")],
  ],
  sections: [
    {
      title: "Orders",
      blocks: [
        { kpi_tiles: { metrics: [{ metric: "orders", dataset: "shop" }] } },
        {
          trend: {
            metrics: [
              { metric: "orders", dataset: "shop" },
              { metric: "margin", dataset: "finance" },
            ],
          },
        },
      ],
    },
  ],
};
const openReport = (page = REPORT, path = "/pages/sales/overview") =>
  openAt(path, (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, page);
    const tree = client.getQueryData(treeQuery.queryKey);
    if (tree === undefined) throw new Error("no tree");
    client.setQueryData(treeQuery.queryKey, {
      ...tree,
      domains: [
        {
          name: "sales",
          metrics: [
            {
              name: "orders",
              dataset: "shop",
              label: "Orders placed",
              tier: null,
              summary: "Orders the shop took.",
            },
          ],
        },
      ],
    });
  });
const button = () =>
  document.querySelector<HTMLButtonElement>(
    'main [aria-label="About Sales overview"]',
  );
const panel = () => document.querySelector("[data-about]");
async function press(element: HTMLElement | null | undefined) {
  await act(async () => {
    element?.click();
    await Promise.resolve();
  });
}

it("puts nothing on the page, and one (?) at the title that opens the answers", async () => {
  await openReport();
  expect(document.body.textContent).not.toContain("Which orders wait?");
  // The page's hint is in the panel, not behind a second button.
  expect(
    document.querySelectorAll(".page-title-line [data-hint]"),
  ).toHaveLength(1);
  expect(document.querySelector("h1")?.textContent).toBe("Sales overview");
  button()?.focus();
  await press(button());
  const rows = [...document.querySelectorAll("[data-about-row]")];
  expect(rows[0]?.querySelector("h3")?.textContent).toBe("Which orders wait?");
  expect(
    [...(rows[0]?.querySelectorAll("dt, dd") ?? [])].map(
      (each) => each.textContent,
    ),
  ).toEqual([
    "Decision",
    "The orders to chase.",
    "Action",
    "Call the warehouse.",
  ]);
  expect(rows[1]?.textContent).toBe("MeetingMonday stand-up.");
  expect(rows[1]?.querySelector("h3")).toBeNull();
  expect(panel()?.textContent).toContain("How to read it");
  await press(document.querySelector<HTMLElement>('[aria-label="Close"]'));
  expect(panel()).toBeNull();
  expect(document.activeElement).toBe(button());
});

it("lists each number of the page once, and none the catalog does not show this reader", async () => {
  await openReport();
  await press(button());
  const links = [...document.querySelectorAll("[data-about] ul a")];
  expect(links.map((link) => link.textContent)).toEqual(["Orders placed"]);
  expect(links[0]?.getAttribute("href")).toBe("/catalog/metrics/shop/orders");
  expect(panel()?.textContent).toContain("Orders the shop took.");
  expect(panel()?.textContent.toLowerCase()).not.toContain("margin");
});

it("keeps the hint on a page that does not say what it is for", async () => {
  await openReport({ ...REPORT, about: undefined });
  await press(button());
  expect(panel()).toBeNull();
  expect(document.querySelector("[data-hint-text]")).not.toBeNull();
});

it("draws no (?) on an export", async () => {
  await openReport(REPORT, "/pages/sales/overview?export=pdf");
  expect(document.querySelector("h1")?.textContent).toBe("Sales overview");
  expect(button()).toBeNull();
});
