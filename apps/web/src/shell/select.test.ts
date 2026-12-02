// @vitest-environment node
import { chromium, type Browser, type Locator } from "@playwright/test";
import { createServer } from "vite";
import { expect, it } from "vitest";

const path = "/select-picker-test";
const html = `<!doctype html><html lang="en"><meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  :root {
    --mb-surface-raised: Canvas;
    --mb-sunken: Field;
    --mb-nav-highlight: ButtonFace;
    --mb-ink: CanvasText;
    --mb-accent: Highlight;
    --mb-accent-ink: HighlightText;
  }
</style>
<body><main></main><script type="module">
  import "/src/styles.css";
  import { createElement as h, useState } from "react";
  import { createRoot } from "react-dom/client";
  import { Select } from "/src/shell/page.tsx";
  function Example() {
    const [team, setTeam] = useState("");
    const options = [
      ["", "All teams"],
      ["marketing", "Marketing"],
      ["operations", "Operations"]
    ].map(([value, name]) => h("option", { key: value, value }, name));
    return h("form", {
      onSubmit(event) {
        event.preventDefault();
        document.querySelector("output").value = new FormData(event.currentTarget).get("team");
      }
    },
      h("div", { className: "h-12 w-48 overflow-hidden p-1" },
        h(Select, {
          className: "w-full",
          "aria-label": "Team", name: "team", required: true, value: team,
          onChange: event => setTeam(event.currentTarget.value),
        }, options)
      ),
      h("button", { type: "submit", className: "mt-40" }, "Apply"),
      h("output")
    );
  }
  createRoot(document.querySelector("main")).render(h(Example));
</script></body></html>`;

async function expectActiveOption(option: Locator) {
  const paint = await option.evaluate((node) => {
    const sample = document.createElement("span");
    sample.style.backgroundColor = "var(--mb-accent)";
    sample.style.color = "var(--mb-accent-ink)";
    document.body.append(sample);
    const active = getComputedStyle(node);
    const palette = getComputedStyle(sample);
    const actual = [active.backgroundColor, active.color];
    const expected = [palette.backgroundColor, palette.color];
    sample.remove();
    return { actual, expected };
  });
  expect(paint.actual).toEqual(paint.expected);
}

it("keeps the styled select usable outside an overflowed rail and in a form", async () => {
  const server = await createServer({
    logLevel: "error",
    server: { host: "127.0.0.1", port: 0 },
    plugins: [
      {
        name: "select-picker-test",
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
      throw new Error("No select test listener");
    browser = await chromium.launch();
    const page = await browser.newPage({
      viewport: { width: 390, height: 680 },
    });
    await page.goto(`http://127.0.0.1:${String(address.port)}${path}`);
    const select = page.getByRole("combobox", { name: "Team" });
    const open = page.locator("select:open");
    const marketing = page.getByRole("option", { name: "Marketing" });
    expect(
      await select.evaluate((node) => getComputedStyle(node).appearance),
    ).toBe("base-select");
    await page.keyboard.press("Tab");
    expect(
      await select.evaluate((node) => node.matches(":focus-visible")),
    ).toBe(true);
    await select.press("Space");
    await open.waitFor();
    await page.keyboard.press("ArrowDown");
    expect(
      await marketing.evaluate((node) => node.matches(":focus-visible")),
    ).toBe(true);
    await expectActiveOption(marketing);
    expect(await select.inputValue()).toBe("");
    await select.press("Escape");
    await open.waitFor({ state: "detached" });
    expect(
      await select.evaluate((node) => document.activeElement === node),
    ).toBe(true);

    await select.press("Space");
    await open.waitFor();
    await page.keyboard.press("o");
    await page.keyboard.press("Enter");
    await open.waitFor({ state: "detached" });
    expect(await select.inputValue()).toBe("operations");

    await select.click();
    await open.waitFor();
    await marketing.hover();
    await expectActiveOption(marketing);
    const selected = page.getByRole("option", { name: "Operations" });
    expect(await selected.evaluate((node) => node.matches(":checked"))).toBe(
      true,
    );
    await selected.hover();
    await expectActiveOption(selected);
    expect(
      await selected.evaluate((node) => {
        const check = getComputedStyle(node, "::checkmark");
        return {
          trailing: check.order,
          visible: check.color === getComputedStyle(node).color,
        };
      }),
    ).toEqual({ trailing: "1", visible: true });
    const clippedParent = page.locator("form > div");
    const optionBounds = await marketing.boundingBox();
    const parentBounds = await clippedParent.boundingBox();
    expect(optionBounds?.y ?? 0).toBeGreaterThan(parentBounds?.height ?? 0);
    await marketing.click();
    expect(await select.inputValue()).toBe("marketing");

    await select.click();
    await open.waitFor();
    await page.mouse.click(320, 275);
    await open.waitFor({ state: "detached" });
    await page.getByRole("button", { name: "Apply" }).click();
    expect(await page.locator("output").innerText()).toBe("marketing");
  } finally {
    await browser?.close();
    await server.close();
  }
}, 30000);
