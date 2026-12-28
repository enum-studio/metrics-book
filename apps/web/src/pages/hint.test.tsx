import { act } from "react";
import { afterEach, expect, it } from "vitest";
import { pageQuery, type Page } from "./data";
import { plainHint } from "./hint";
import { close, openAt, PAGE } from "./test-open";

afterEach(close);

const TILES = { metrics: [{ metric: "visits", dataset: "shop" }] };
const HINTED: Page = {
  ...PAGE,
  exports: ["pdf"],
  hint: "Read it monthly.",
  sections: [
    {
      title: "Retention",
      hint: "Counts **new** customers only.",
      blocks: [
        {
          kpi_tiles: { ...TILES, title: "First orders", hint: "Before VAT." },
        },
        { kpi_tiles: { ...TILES, hint: "Returns are in." } },
      ],
    },
  ],
};
const open = (path = "/pages/sales/overview", page = HINTED) =>
  openAt(path, (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, page);
  });
const names = () =>
  [...document.querySelectorAll("main [data-hint]")].map((button) =>
    button.getAttribute("aria-label"),
  );

it("draws a (?) beside the page's, a section's and the tiles' title, and above tiles without one", async () => {
  await open();
  expect(names()).toEqual([
    "About Sales overview",
    "About Retention",
    "About First orders",
    "About these numbers",
  ]);
  // The words stay out of the headings' names and off the page.
  expect(document.querySelector("h1")?.textContent).toBe("Sales overview");
  expect(document.querySelector("main h2")?.textContent).toBe("Retention");
  expect(document.querySelector("[data-hint-text]")).toBeNull();
});

it("draws a chart's (?) once, in its row of tools before View large", async () => {
  await open("/pages/sales/overview", {
    ...HINTED,
    sections: [
      { title: "Visits", blocks: [{ trend: { ...TILES, hint: "By day." } }] },
    ],
  });
  expect(names()).toEqual(["About Sales overview", "About this trend"]);
  const large = document.querySelector("[data-large-view]");
  expect(
    large?.previousElementSibling
      ?.querySelector("[data-hint]")
      ?.getAttribute("aria-label"),
  ).toBe("About this trend");
});

it("opens a section's hint as Markdown and leaves the section unfolded", async () => {
  await open();
  const button = document.querySelector<HTMLElement>(
    '[aria-label="About Retention"]',
  );
  await act(async () => {
    button?.click();
    await Promise.resolve();
  });
  await expect
    .poll(() => document.querySelector("[data-hint-text] strong")?.textContent)
    .toBe("new");
  const toggle = document.querySelector(".report-section-toggle");
  expect(toggle?.getAttribute("aria-expanded")).toBe("true");
  expect(toggle?.contains(button)).toBe(false);
});

it("draws no (?) on an export, where nobody can open one", async () => {
  await open("/pages/sales/overview?export=pdf");
  expect(document.querySelector("main h2")?.textContent).toBe("Retention");
  expect(names()).toEqual([]);
  expect(document.body.textContent).not.toContain("Read it monthly.");
});

it("never turns a hint into markup of its own", async () => {
  await open("/pages/sales/overview", {
    ...HINTED,
    hint: '<img src=x onerror="alert(1)"> [go](javascript:alert(1)) <b>bold</b>',
  });
  await act(async () => {
    document
      .querySelector<HTMLElement>('[aria-label="About Sales overview"]')
      ?.click();
    await Promise.resolve();
  });
  await expect
    .poll(() => document.querySelector("[data-hint-text] p"))
    .not.toBeNull();
  const text = document.querySelector("[data-hint-text]");
  expect(text?.querySelector("img, b, script")).toBeNull();
  expect(text?.querySelector("a")).toBeNull();
});

it("says Markdown as plain words", () => {
  expect(
    plainHint(
      "Uses [[net_sales]] and [the term](/catalog/terms/market).\n\n- **Two** `days` late\n- snake_case stays",
      (key) => (key === "net_sales" ? "Net sales" : undefined),
    ),
  ).toBe("Uses Net sales and the term. Two days late snake_case stays");
  expect(plainHint("[[net_sales]]")).toBe("Net sales");
  expect(
    plainHint("Less [what *we* sold](/catalog/metrics/shop/net_sales)."),
  ).toBe("Less what we sold.");
});
