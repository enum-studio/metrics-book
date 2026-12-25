import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it } from "vitest";
import { treeQuery } from "../api/catalog";
import { PageTitle } from "./about";
import { pageQuery, type Page } from "./data";
import { PreviewIdentity } from "./preview-context";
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

it("says how far the data runs", async () => {
  await openReport({
    ...REPORT,
    data_freshness: {
      complete: true,
      inputs: [
        {
          node_id: "source:shop.orders",
          label: "Orders",
          behind: false,
          loaded_at: "2026-08-13T04:00:00Z",
          source_updated_at: "2026-08-12T22:00:00Z",
        },
      ],
      transformed_at: "2026-08-13T05:00:00Z",
    },
  });
  await press(button());
  expect(panel()?.textContent).toContain("Data through 12 August 2026");
});

it("draws no (?) in a stored preview, where nobody can open it", () => {
  const title = (
    <PageTitle page={REPORT}>
      <h1>Sales overview</h1>
    </PageTitle>
  );
  expect(renderToStaticMarkup(title)).toContain("data-hint");
  expect(
    renderToStaticMarkup(
      <PreviewIdentity value="person">{title}</PreviewIdentity>,
    ),
  ).toBe("<h1>Sales overview</h1>");
});

it("draws no (?) on an export", async () => {
  await openReport(REPORT, "/pages/sales/overview?export=pdf");
  expect(document.querySelector("h1")?.textContent).toBe("Sales overview");
  expect(button()).toBeNull();
});

const asks = (text: string) => [answer("question", text)];
it("lists what each chart and table answers, under its title or its section's", async () => {
  await openReport({
    ...REPORT,
    sections: [
      {
        title: "Orders",
        blocks: [
          {
            trend: {
              title: "Orders by week",
              metrics: [{ metric: "orders", dataset: "shop" }],
              about: [
                asks("Is demand growing?"),
                [...asks("Which week fell?"), answer("action", "Ask why.")],
              ],
            },
          },
          {
            table: {
              about: [asks("Which orders are oldest?")],
            },
          },
          { table: {} },
        ],
      },
    ],
  });
  await press(button());
  expect(
    [...document.querySelectorAll("[data-about-block]")].map((block) =>
      [...block.querySelectorAll("h4, p, dt, dd")].map(
        (each) => each.textContent,
      ),
    ),
  ).toEqual([
    [
      "Orders by week",
      "Is demand growing?",
      "Which week fell?",
      "Action",
      "Ask why.",
    ],
    ["Orders", "Which orders are oldest?"],
  ]);
  // The page's own rows are as they were.
  expect(document.querySelectorAll("[data-about-row]")).toHaveLength(2);
});
