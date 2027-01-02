// @vitest-environment node
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "@playwright/test";
import { afterAll, beforeAll, expect, it } from "vitest";
import { sampleLook } from "../../shell/test-palettes";
import { startTestVite } from "../../test-vite-server";

// A table drawn by a script, in a real browser: the table keeps its own
// frame, the script draws the rows in the table's order, writes each number
// with mb.format, and draws only what adds up as bars. With MB_SHOTS_DIR set,
// it is shot at 1920 and 375, in light and dark.
const path = "/drawn-table-test";
const SHOTS = process.env["MB_SHOTS_DIR"];

let vite: Awaited<ReturnType<typeof startTestVite>> | undefined;
let browser: Browser | undefined;
beforeAll(async () => {
  const html = `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1">${sampleLook()}</head>
<body><div id="root"></div><script type="module" src="/src/pages/blocks/drawn-table.fixture.tsx"></script></body></html>`;
  vite = await startTestVite({
    name: "drawn-table-test",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const url = request.url ?? "";
        if (url === "/report-frame") {
          response.setHeader("content-type", "text/html");
          response.end("<!doctype html><title>Report</title>");
        } else if (url.split("?")[0] === path) {
          response.setHeader("content-type", "text/html");
          void server.transformIndexHtml(path, html).then((page) => {
            response.end(page);
          }, next);
        } else next();
      });
    },
  });
  browser = await chromium.launch();
}, 60_000);
afterAll(async () => {
  await browser?.close();
  await vite?.close();
});

async function open(width: number, search = "", dark = false) {
  if (!browser || !vite) throw new Error("No browser");
  const page = await browser.newPage({
    viewport: { width, height: width < 640 ? 812 : 1000 },
    colorScheme: dark ? "dark" : "light",
  });
  await page.goto(`${vite.origin}${path}${search}`);
  return page;
}

/** The drawing's own document, two frames down. */
const drawing = (page: Page) =>
  page.frameLocator("[data-block=table] iframe").frameLocator("iframe");

const rowsDrawn = (page: Page) =>
  drawing(page)
    .locator("[data-row]")
    .evaluateAll((rows) =>
      rows.map((row) => [
        row.querySelector("div")?.textContent,
        row.textContent,
      ]),
    );

/** Waits for the drawing's rows; the first load of the app's modules is slow. */
async function drawn(page: Page, count = 6) {
  try {
    await expect
      .poll(async () => (await rowsDrawn(page)).length, { timeout: 90_000 })
      .toBe(count);
  } catch (error) {
    const text = await page.locator("body").innerText();
    console.log(
      "page shows:",
      text.replaceAll("\n", " | ").slice(-700),
      String(await page.locator("iframe").count()),
      "frames",
    );
    throw error;
  }
}

it("draws the table's rows in its order, each number as the table writes it", async () => {
  const page = await open(1280);
  await drawn(page);
  const rows = (await rowsDrawn(page)).map(([name]) => name);
  // A metric opens high to low.
  expect(rows).toEqual([
    "Amber Lane",
    "Birch & Co",
    "Cedar Yard",
    "Dune Trading House",
    "Elm Street",
    "Fjord Supply",
  ]);
  const [first] = await rowsDrawn(page);
  // The lead figure is written in its format; the rate and the average, which
  // add up to nothing, are words, headed by their names.
  expect(first?.[1]).toContain("€184,200");
  expect(first?.[1]).toContain("Return rate 4.1%");
  expect(first?.[1]).toContain("Average order value €76.40");
  expect(
    await drawing(page)
      .locator("[data-row] span")
      .first()
      .getAttribute("title"),
  ).toBe("What shops sold after returns, without VAT.");
  await page.close();
}, 120_000);

it("draws the reader's sort, in the table's order", async () => {
  const page = await open(
    1280,
    "?table.0.0.sort=return_rate&table.0.0.direction=desc",
  );
  await drawn(page);
  expect((await rowsDrawn(page)).map(([name]) => name)[0]).toBe("Fjord Supply");
  await expect
    .poll(() => drawing(page).locator("body").getAttribute("data-sorted"), {
      timeout: 30_000,
    })
    .toBe("return_rate desc");
  await page.close();
}, 120_000);

it("draws a sort, a search and a filter's wait in the same document, at the same height", async () => {
  const page = await open(1280);
  await drawn(page);
  const inner = page
    .frames()
    .find((frame) => frame.parentFrame()?.parentFrame() != null);
  if (inner === undefined) throw new Error("No drawing frame");
  const started = () =>
    inner.evaluate((): unknown => Reflect.get(window, "started"));
  expect(await started()).toBe(1);
  await page
    .getByRole("combobox", { name: "Sort rows" })
    .selectOption("orders");
  await expect
    .poll(async () => (await rowsDrawn(page)).map(([name]) => name)[0])
    .toBe("Fjord Supply");
  await page.getByRole("searchbox", { name: "Search rows" }).fill("dune");
  await expect.poll(async () => (await rowsDrawn(page)).length).toBe(1);
  await page.getByRole("searchbox", { name: "Search rows" }).fill("");
  await expect.poll(async () => (await rowsDrawn(page)).length).toBe(6);
  const frame = page.locator("[data-block=table] iframe");
  const height = () => frame.evaluate((each) => each.style.height);
  const before = await height();
  // The answer under the new filter never comes here: the last one stays.
  await page.evaluate(async () => {
    await (Reflect.get(window, "otherPeriod") as () => Promise<void>)();
  });
  await page.locator("[data-table-stale]").waitFor();
  expect((await rowsDrawn(page)).length).toBe(6);
  expect(await height()).toBe(before);
  // One document drew it all.
  expect(await started()).toBe(1);
  await page.close();
}, 120_000);

/** The block as a reader finds it: its words, its controls and its tables. */
const block = (page: Page) => page.locator("[data-block=table]");
async function surroundings(page: Page) {
  const shown = block(page);
  return {
    text: (await shown.innerText()).trim(),
    controls: await shown
      .locator("button:visible, a:visible, select:visible, input:visible")
      .evaluateAll((all) =>
        all
          .map((each) => each.getAttribute("aria-label") ?? each.textContent)
          // The page's own, on every block of any kind.
          .filter((name) => name !== "Add table to Your space"),
      ),
    tables: await shown.locator("table:visible").count(),
  };
}
const ALONE = {
  text: "",
  controls: ["Download", "View large"],
  tables: 0,
};
const LISTENING = ["Sort rows", "Descending", "Search rows", "Download"];
const noted = (page: Page, name: string) =>
  drawing(page).locator("body").getAttribute(`data-${name}`);

it.each([
  [1280, "#deaf"],
  [1280, "#deaf+totals"],
  [375, "#deaf+totals"],
  // Its text names mb.onData, in a comment: that was only a guess.
  [1280, "#comment+totals"],
])(
  "leaves a script that does not listen alone, at %i px (%s)",
  async (width, script) => {
    const page = await open(width, script);
    // Four rows and a total of its own.
    await drawn(page, 5);
    await expect
      .poll(() => noted(page, "refused"))
      .toBe(
        'This block offers no choice "sort". A table takes choices from a script that listens with mb.onData(draw).',
      );
    // Past the time a script that named mb.onData would have had.
    await page.waitForTimeout(3500);
    // The answer in the order it came, not the table's.
    await expect
      .poll(async () => (await noted(page, "given"))?.split(",")[0])
      .toBe("Fjord Supply");
    expect(await surroundings(page)).toEqual(ALONE);
    await page.close();
  },
  120_000,
);

it("stands around a script that listens, with its Total and no count of the rows it draws", async () => {
  for (const width of [1280, 375]) {
    const page = await open(width, "#listens+totals");
    await drawn(page);
    await block(page).getByRole("combobox", { name: "Sort rows" }).waitFor();
    const found = await surroundings(page);
    expect(found.controls).toEqual(expect.arrayContaining(LISTENING));
    expect(found.tables).toBe(1);
    expect(found.text).not.toContain("6 rows");
    expect(found.text).toContain("€748,950");
    await page.close();
  }
}, 120_000);

it("gives a drawing each column's role, each row's change ready and the columns that came masked", async () => {
  const page = await open(1280, "#roles");
  await expect.poll(() => noted(page, "rows"), { timeout: 90_000 }).toBe("6");
  // The page file's roles, by role, and on the column that has one.
  expect(JSON.parse((await noted(page, "roles")) ?? "null")).toEqual({
    own: "sales",
    count: "orders",
    group: "shop.city",
  });
  expect(await noted(page, "columnroles")).toBe(
    "sales:own,orders:count,shop.city:group",
  );
  // A change as mb.change writes it: sales up 10% is better; the return rate,
  // a rate where lower is better, up by 5 points is worse.
  const changes = JSON.parse((await noted(page, "changes")) ?? "[]") as Record<
    string,
    { tone: string; flat: boolean; text: string }
  >[];
  expect(changes).toHaveLength(6);
  const [first, last] = [changes[0], changes[5]];
  if (first === undefined || last === undefined) throw new Error("No rows");
  expect(Object.keys(first).sort()).toEqual(["return_rate", "sales"]);
  expect(first["sales"]).toMatchObject({ tone: "better", flat: false });
  expect(first["return_rate"]).toMatchObject({ tone: "worse" });
  expect(last["sales"]).toMatchObject({ tone: "worse" });
  expect(first["sales"]?.text).toMatch(/^\+?10(\.0)?%$/);
  // A column whose values came masked is named, with its heading, and no more.
  const masked = JSON.parse((await noted(page, "masked")) ?? "[]") as {
    name: string;
    heading: string;
  }[];
  expect(masked.map(({ name }) => name)).toEqual(["shop.city"]);
  expect(masked[0]?.heading).not.toBe("");
  await page.close();
}, 120_000);

it("takes a script that listens late: its room is kept where its text says so, and its rows come in place", async () => {
  // On a phone the controls take lines of their own above the drawing.
  const page = await open(375, "#late");
  await drawn(page);
  const top = async () =>
    (await block(page).locator("iframe").boundingBox())?.y ?? 0;
  const before = await top();
  expect((await surroundings(page)).controls).toEqual(ALONE.controls);
  const sort = () => block(page).getByRole("combobox", { name: "Sort rows" });
  await sort().waitFor();
  expect(await top()).toBe(before);
  await page.close();

  // Nothing in this one's text says so: the controls come in when it does.
  const other = await open(1280, "#hidden");
  await drawn(other);
  expect((await rowsDrawn(other)).map(([name]) => name)[0]).toBe(
    "Fjord Supply",
  );
  await block(other).getByRole("combobox", { name: "Sort rows" }).waitFor();
  await expect
    .poll(async () => (await rowsDrawn(other)).map(([name]) => name)[0])
    .toBe("Amber Lane");
  expect(
    await drawing(other)
      .locator("body")
      .evaluate((): unknown => Reflect.get(window, "started")),
  ).toBe(1);
  await other.close();
}, 120_000);

it("starts a script whose text names mb.onData once more when it has not listened after three seconds, and takes it when it does", async () => {
  if (!browser || !vite) throw new Error("No browser");
  const page = await browser.newPage({
    viewport: { width: 1280, height: 1000 },
  });
  let starts = 0;
  page.on("console", (message) => {
    if (message.text() === "drawing starts") starts += 1;
  });
  await page.goto(`${vite.origin}${path}#later`);
  await drawn(page);
  expect(starts).toBe(1);
  await expect.poll(() => starts).toBe(2);
  // Alone until it listens: the answer in the order it came.
  await drawn(page);
  expect((await rowsDrawn(page)).map(([name]) => name)[0]).toBe("Fjord Supply");
  expect((await surroundings(page)).controls).toEqual(ALONE.controls);
  await block(page).getByRole("combobox", { name: "Sort rows" }).waitFor();
  await expect
    .poll(async () => (await rowsDrawn(page)).map(([name]) => name)[0])
    .toBe("Amber Lane");
  // In the same document, and for good.
  await page.waitForTimeout(3500);
  expect(starts).toBe(2);
  await page.close();
}, 120_000);

it("hears that a script listens from its own frame alone, and takes no choice for it", async () => {
  const page = await open(1280, "#deaf");
  await drawn(page, 5);
  // Another sandboxed frame, on the page and in the block's own outer frame,
  // tells every window it can reach that this drawing listens.
  const forged = await page.evaluate(async () => {
    const frame = (parent: Document) => {
      const other = parent.createElement("iframe");
      other.sandbox.add("allow-scripts");
      other.srcdoc = `<script>
        const said = { type: "anfra:event", name: "block.listening", payload: true };
        const tell = (each) => {
          each.postMessage(said, "*");
          for (let at = 0; at < each.length; at += 1) tell(each[at]);
        };
        tell(top);
        parent.postMessage("told", "*");
      </script>`;
      const told = new Promise((resolve) => {
        parent.defaultView?.addEventListener("message", (event) => {
          if (event.data === "told") resolve(true);
        });
      });
      parent.body.append(other);
      return told;
    };
    const outer = document.querySelector<HTMLIFrameElement>(
      "[data-block=table] iframe",
    )?.contentDocument;
    if (!outer) throw new Error("No outer frame");
    return Promise.all([frame(document), frame(outer)]);
  });
  expect(forged).toEqual([true, true]);
  await page.waitForTimeout(1000);
  expect(await surroundings(page)).toEqual(ALONE);
  await page.close();

  // The same words from the drawing itself put its own controls there, and
  // give it no press: a choice still needs the reader's.
  const own = await open(1280, "#claims");
  const sort = block(own).getByRole("combobox", { name: "Sort rows" });
  await sort.waitFor({ timeout: 90_000 });
  await expect
    .poll(() => noted(own, "claimed"))
    .toBe("A choice requires transient user activation on the page");
  expect(await sort.inputValue()).toBe("sales");
  await own.close();
}, 120_000);

it("tells a table's script of the metrics it lists and of no other, and opens no rows for either", async () => {
  const page = await open(1280, "#metrics");
  await expect
    .poll(() => noted(page, "unlistedrows"), { timeout: 90_000 })
    .not.toBeNull();
  // A listed metric the page describes is answered with its governed name.
  expect(await noted(page, "listed")).toBe("Net sales");
  // One it lists that the page did not describe, and one it described for
  // nobody to read, are not: the script cannot tell them from a missing name.
  expect(await noted(page, "ghost")).toBe("undefined");
  expect(await noted(page, "unlisted")).toBe("undefined");
  for (const name of ["ghostrows", "unlistedrows"])
    expect(["false", "refused"]).toContain(await noted(page, name));
  expect(await noted(page, "rows")).toBe("6");
  await page.close();
}, 120_000);

/** What the comparison drawing shows: its rows (a chart) or table cells. */
async function compared(page: Page, wide: boolean) {
  await expect
    .poll(
      () =>
        drawing(page)
          .locator(wide ? ".row" : "tbody tr, tr:not(:first-child)")
          .count(),
      { timeout: 90_000 },
    )
    .toBe(6);
  return drawing(page)
    .locator(wide ? ".row" : "tr:not(:first-child)")
    .evaluateAll((rows) =>
      rows.map((row) => ({
        text: row.textContent,
        few: row.classList.contains("few-row"),
        rings: row.querySelectorAll("button.ring").length,
      })),
    );
}

it("draws a comparison as a chart on a wide window and as a table on a narrow one, never both", async () => {
  const wide = await open(1280, "#comparison");
  const rows = await compared(wide, true);
  expect(await drawing(wide).locator("table").count()).toBe(0);
  // Rows ranked first, the few-data rows after them, each with a ring.
  expect(rows.map((row) => row.few)).toEqual([
    false,
    false,
    false,
    false,
    true,
    true,
  ]);
  expect(rows.map((row) => row.rings)).toEqual([0, 0, 0, 0, 1, 1]);
  expect(
    rows.map((row) => /Above|Normal|Below|Not compared/.exec(row.text)?.[0]),
  ).toEqual([
    // As the table sorts its rows (by the figure's name), ranked ones first.
    "Below",
    "Normal",
    "Above",
    "Above",
    "Not compared",
    "Not compared",
  ]);
  const sales = rows.find((row) => row.text.includes("Net sales"));
  expect(sales?.text).toContain("€212,000");
  expect(sales?.text).toContain("Above");
  // The legend is one line and says the ring's meaning word for word.
  expect(await drawing(wide).locator(".legend").innerText()).toContain(
    "Few data: not compared",
  );
  // Pointing at the ring gives the reason the data worded.
  expect(
    await drawing(wide).locator("button.ring").first().getAttribute("title"),
  ).toBe("Few ratings");
  await wide.close();

  const narrow = await open(375, "#comparison");
  const cells = await compared(narrow, false);
  expect(await drawing(narrow).locator(".row").count()).toBe(0);
  expect(cells.map((row) => row.rings)).toEqual([0, 0, 0, 0, 1, 1]);
  await narrow.close();
}, 180_000);

it.skipIf(SHOTS === undefined)(
  "shoots the comparison at 1280 and 375, in light and dark",
  async () => {
    if (SHOTS === undefined) return;
    await mkdir(SHOTS, { recursive: true });
    for (const width of [1280, 375])
      for (const dark of [false, true]) {
        const page = await open(width, "#comparison", dark);
        await compared(page, width >= 640);
        await page.waitForTimeout(2000);
        await page.screenshot({
          path: join(
            SHOTS,
            `comparison-${String(width)}-${dark ? "dark" : "light"}.png`,
          ),
          fullPage: true,
        });
        await page.close();
      }
  },
  180_000,
);

it.skipIf(SHOTS === undefined)(
  "is shot at 1920 and 375, in light and dark",
  async () => {
    if (SHOTS === undefined) return;
    await mkdir(SHOTS, { recursive: true });
    for (const [name, script, rows] of [
      ["listening", "#listens+totals", 6],
      ["not-listening", "#deaf+totals", 5],
    ] as const)
      for (const width of [1920, 375])
        for (const dark of [false, true]) {
          const page = await open(width, script, dark);
          await drawn(page, rows);
          // The frame takes the height of what it drew before the picture.
          await page.waitForTimeout(2000);
          await page.screenshot({
            path: join(
              SHOTS,
              `drawn-table-${name}-${String(width)}-${dark ? "dark" : "light"}.png`,
            ),
            fullPage: true,
          });
          await page.close();
        }
  },
  120_000,
);

it.each([900, 1280])(
  "opens the page's menu for a marked row at %i px, from a right click and from the keyboard",
  async (width) => {
    const page = await open(width, "#menu");
    await drawn(page);
    const menu = page.getByRole("menu");
    // Longer than the script waits with the right click it plays itself.
    await page.waitForTimeout(1000);
    expect(await menu.count()).toBe(0);
    const row = drawing(page).locator("[data-mb-key]").nth(1);
    const box = await row.boundingBox();
    await row.click({ button: "right", position: { x: 40, y: 10 } });
    await menu.waitFor();
    expect(await menu.getAttribute("aria-label")).toBe(
      "Actions for Birch & Co",
    );
    expect(await menu.getByRole("menuitem").allTextContents()).toEqual([
      "Show over time",
      "Show the rows behind Net sales",
    ]);
    // The press moves the focus into the frame, which the browser may tell the
    // page after the menu opened: it stays, and the keyboard is in it.
    await page.waitForTimeout(700);
    expect(
      await menu
        .getByRole("menuitem")
        .first()
        .evaluate((item) => item === document.activeElement),
    ).toBe(true);
    // Beside the pointer, over the page, not inside the drawing's own frame.
    const at = await menu.boundingBox();
    expect(Math.abs((at?.x ?? 0) - (box?.x ?? 0) - 48)).toBeLessThan(2);
    await page.keyboard.press("Escape");
    await expect.poll(() => menu.count()).toBe(0);
    // The reader is back in the drawing, so its next key is a press in it.
    await row.focus();
    await page.keyboard.press("Shift+F10");
    await menu.waitFor();
    expect(await menu.getAttribute("aria-label")).toBe(
      "Actions for Birch & Co",
    );
    await page.close();
  },
  120_000,
);
