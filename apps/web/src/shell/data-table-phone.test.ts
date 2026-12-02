// @vitest-environment node
import { chromium, type Browser } from "@playwright/test";
import { createServer } from "vite";
import { expect, it } from "vitest";

const path = "/data-table-phone-test";
const html = `<!doctype html><html lang="en"><meta name="viewport" content="width=device-width, initial-scale=1">
<body><main></main><script type="module">
  import "/src/styles.css";
  import { createElement as h } from "react";
  import { createRoot } from "react-dom/client";
  import { DataRow, DataTable } from "/src/shell/data-table.tsx";
  import { PolicyTags } from "/src/shell/policy-tags.tsx";
  // As the model preview draws them: the chips beside the heading, and on
  // their own line under the name in a card, out of the tab order.
  const table = (who, masked) => {
    const tags = [{ name: "pii", description: null, masked, mask: "sha256" }];
    return h("section", { key: who, "data-who": who }, h(DataTable, {
      label: "Preview rows " + who,
      head: [
        "customer_id",
        "created_at",
        {
          label: "customer_email",
          heading: h("span", null, "customer_email", h(PolicyTags, { tags, className: "ml-1" })),
          card: h("span", null, "customer_email",
            h("div", { className: "data-card-tags" }, h(PolicyTags, { tags, focusable: false }))),
        },
      ],
    }, h(DataRow, { cells: ["c_1", "2024-01-01T10:00:00Z", "h_3f9a1c27e0b4d855"] })));
  };
  createRoot(document.querySelector("main")).render([table("viewer", true), table("admin", false)]);
</script></body></html>`;

it("shows a column's policy tags in each phone card without hover, and in the heading on a wide screen", async () => {
  const server = await createServer({
    logLevel: "error",
    server: { host: "127.0.0.1", port: 0 },
    plugins: [
      {
        name: "data-table-phone-test",
        configureServer(server) {
          server.middlewares.use((request, response, next) => {
            if (request.url !== path) {
              next();
              return;
            }
            response.setHeader("content-type", "text/html");
            void server.transformIndexHtml(path, html).then((html) => {
              response.end(html);
            }, next);
          });
        },
      },
    ],
  });
  let browser: Browser | undefined;
  try {
    await server.listen();
    const address = server.httpServer?.address();
    if (!address || typeof address === "string")
      throw new Error("No data table test listener");
    browser = await chromium.launch();
    const url = `http://127.0.0.1:${String(address.port)}${path}`;
    const phone = await browser.newPage({
      viewport: { width: 375, height: 680 },
    });
    await phone.goto(url);
    const viewer = phone.locator('[data-who="viewer"]');
    const admin = phone.locator('[data-who="admin"]');
    const card = viewer.locator("tr.data-row td .data-card-label");
    await card.waitFor();
    expect(await card.isVisible()).toBe(true);
    const text = await card.innerText();
    expect(text).toContain("customer_email");
    expect(text).toContain("pii");
    expect(text).toContain("hashed for you");
    // The chips sit inside the card, and the card fits the phone.
    const box = await card.boundingBox();
    expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(375);
    expect(
      await phone.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(375);
    // The chips sit on their own line under the name and do not widen the
    // label column: each value is as wide as in the admin card, whose chip
    // is short, and a timestamp and a hash each stay on one line.
    const chips = await card.locator(".data-card-tags").boundingBox();
    expect(chips?.y ?? 0).toBeGreaterThan((box?.y ?? 0) + 8);
    const values = async (side: typeof viewer) =>
      side
        .locator("tr.data-row td:not(.data-title) .data-value")
        .evaluateAll((cells) =>
          cells.map((cell) => {
            const range = document.createRange();
            range.selectNodeContents(cell);
            return {
              text: cell.textContent,
              width: cell.getBoundingClientRect().width,
              lines: new Set(
                [...range.getClientRects()].map((rect) => Math.round(rect.top)),
              ).size,
            };
          }),
        );
    const shown = await values(viewer);
    const plain = await values(admin);
    expect(shown.map((value) => value.text)).toEqual([
      "2024-01-01T10:00:00Z",
      "h_3f9a1c27e0b4d855",
    ]);
    shown.forEach((value, index) => {
      expect(value.lines).toBe(1);
      expect(value.width).toBeGreaterThanOrEqual(
        (plain[index]?.width ?? Infinity) - 0.5,
      );
    });
    // A screen reader hears the value alone: the header announces the
    // column and its tags, so the card's label is hidden, and its chips
    // leave the tab order while a tap still opens them.
    expect(await card.getAttribute("aria-hidden")).toBe("true");
    const cell = viewer.locator("tr.data-row td.data-carded");
    expect(await cell.ariaSnapshot()).not.toMatch(/pii|hashed|customer_email/);
    expect(
      await card.locator("[data-policy-tag]").getAttribute("tabindex"),
    ).toBe("-1");

    const wide = await browser.newPage({
      viewport: { width: 1280, height: 680 },
    });
    await wide.goto(url);
    const heading = wide.locator('[data-who="viewer"] thead th').last();
    await heading.waitFor();
    expect(
      await wide
        .locator('[data-who="viewer"] tr.data-row td .data-card-label')
        .isVisible(),
    ).toBe(false);
    expect(await heading.innerText()).toContain("hashed for you");
  } finally {
    await browser?.close();
    await server.close();
  }
}, 30000);
