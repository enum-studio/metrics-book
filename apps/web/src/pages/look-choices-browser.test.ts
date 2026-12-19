// @vitest-environment node
import { chromium, type Browser } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, expect, it } from "vitest";

// The look's choices reach the kit as tokens (brand/tokens.py, CHOSEN). Only a
// real browser runs the cascade, so only this says that a card table does not
// take over a report's own colour, its Total row or a card's shadow.
const BASE = `
  --mb-ink: rgb(10, 10, 10); --mb-ink-secondary: rgb(90, 90, 90);
  --mb-accent: rgb(0, 100, 80); --mb-accent-ink: rgb(255, 255, 255);
  --mb-accent-soft: rgb(220, 240, 235); --mb-surface: rgb(250, 250, 250);
  --mb-sunken: rgb(240, 240, 240); --mb-border: rgb(200, 200, 200);
  --mb-density-row: 36px; --mb-density-pad: 16px;
  --mb-focus-width: 2px; --mb-focus-offset: 2px;
  --mb-shadow-card: rgb(4, 5, 6) 0px 0px 0px 1px;
`;
const CHOSEN = `
  --mb-table-ink: var(--mb-ink); --mb-table-weight: 600; --mb-table-row: 44px;
  --mb-shadow-table: rgb(1, 2, 3) 0px 0px 0px 2px;
  --mb-selected-ground: var(--mb-accent);
  --mb-selected-ink: var(--mb-accent-ink); --mb-weight-kpi: 600;
`;
const MARKUP = `
  <div id="frame" class="mb-table"><table><tbody>
    <tr id="row"><td id="first">Web</td>
      <td id="number" class="mb-table-num">1</td>
      <td id="own" class="mb-table-num falling">2</td></tr>
    <tr class="total"><td id="total">All</td>
      <td id="total-number" class="mb-table-num">3</td></tr>
  </tbody></table></div>
  <div id="carded" class="mb-card mb-table"></div>
  <div class="mb-segmented"><button id="joined" aria-pressed="true">A</button>
    <button id="other">C</button></div>
  <div class="mb-segmented" data-style="pills">
    <button id="pill" aria-pressed="true">B</button></div>
  <div class="mb-kpi"><p id="tile" class="mb-change">+1</p></div>
  <div class="mb-table"><table><tbody><tr><td>Web</td>
    <td><span id="cell" class="mb-change">+1</span></td></tr></tbody></table></div>
`;
// What a report writes of its own, after the kit's block.
const OWN = `.falling { color: rgb(200, 0, 0) } tr.total td { font-weight: 700 }`;

let browser: Browser | undefined;
let kit = "";
let matrix = "";
beforeAll(async () => {
  matrix = await readFile(
    new URL("../shell/data-matrix.css", import.meta.url),
    "utf8",
  );
  kit = await readFile(
    new URL("../../../../packages/kit/kit.css", import.meta.url),
    "utf8",
  );
  browser = await chromium.launch();
}, 60_000);
afterAll(async () => {
  await browser?.close();
});

async function drawn(tokens: string) {
  if (!browser) throw new Error("No browser");
  const page = await browser.newPage({
    viewport: { width: 1280, height: 800 },
  });
  await page.setContent(
    `<style>:root { ${BASE} ${tokens} }</style><style>${kit}</style>` +
      `<style>${OWN}</style>${MARKUP}`,
  );
  const styles = await page.evaluate(() => {
    const of = (id: string) => {
      const element = document.getElementById(id);
      if (element === null) throw new Error(id);
      return getComputedStyle(element);
    };
    const cell = (id: string) => [of(id).color, of(id).fontWeight];
    const chip = (id: string) => [of(id).backgroundColor, of(id).color];
    return {
      first: cell("first"),
      number: cell("number"),
      own: of("own").color,
      totals: [of("total").fontWeight, of("total-number").fontWeight],
      frame: of("frame").boxShadow,
      carded: of("carded").boxShadow,
      joined: chip("joined"),
      pill: chip("pill"),
      changes: [of("tile").fontWeight, of("cell").fontWeight],
    };
  });
  // The ring a keyboard draws, on each choice in turn.
  const rings: string[] = [];
  for (const id of ["joined", "other", "pill"]) {
    await page.keyboard.press("Tab");
    rings.push(
      await page
        .locator(`#${id}:focus-visible`)
        .evaluate((element) => getComputedStyle(element).outlineColor),
    );
  }
  await page.close();
  return { ...styles, rings };
}

const INK = "rgb(10, 10, 10)";
const ACCENT = "rgb(0, 100, 80)";
const CARD = "rgb(4, 5, 6) 0px 0px 0px 1px";
const KEPT = { own: "rgb(200, 0, 0)", totals: ["700", "700"], carded: CARD };

it("draws tables and choices as before when the look chooses nothing", async () => {
  expect(await drawn("")).toEqual({
    ...KEPT,
    first: [INK, "400"],
    number: ["rgb(90, 90, 90)", "400"],
    frame: "none",
    joined: ["rgb(250, 250, 250)", INK],
    pill: ["rgb(220, 240, 235)", INK],
    changes: ["400", "400"],
    rings: [ACCENT, ACCENT, ACCENT],
  });
}, 30_000);

it("draws the card table and the filled choice, under a report's own rules", async () => {
  const filled = ["rgb(0, 100, 80)", "rgb(255, 255, 255)"];
  expect(await drawn(CHOSEN)).toEqual({
    ...KEPT,
    first: [INK, "600"],
    number: [INK, "600"],
    frame: "rgb(1, 2, 3) 0px 0px 0px 2px",
    joined: filled,
    pill: filled,
    changes: ["600", "400"],
    // On the filled choice the accent's ring would not show.
    rings: ["rgb(255, 255, 255)", ACCENT, "rgb(255, 255, 255)"],
  });
}, 30_000);

// The app's comparison tables draw their own frame and rows over the kit's.
it("draws the app's comparison table as the look chooses", async () => {
  if (!browser) throw new Error("No browser");
  const page = await browser.newPage({
    viewport: { width: 1280, height: 800 },
  });
  const read = async (tokens: string) => {
    await page.setContent(
      `<style>@layer theme, base, kit, components, utilities;
         @layer kit { ${kit} }</style><style>${matrix}</style>` +
        `<style>:root { ${BASE} ${tokens} }</style>
         <div id="matrix" class="data-matrix"><div class="table-frame mb-table">
           <table class="table"><tbody><tr id="row">
             <td id="name">Web</td><td id="value" class="mb-table-num">1</td>
             <td id="bar"><span data-bar-amount>1</span></td>
             <td id="other">x</td></tr></tbody></table></div></div>`,
    );
    return page.evaluate(() => {
      const of = (id: string) => {
        const element = document.getElementById(id);
        if (element === null) throw new Error(id);
        return getComputedStyle(element);
      };
      return {
        weights: [of("name"), of("value"), of("bar"), of("other")].map(
          (style) => style.fontWeight,
        ),
        row: of("row").height,
        frame: of("matrix").boxShadow,
      };
    });
  };
  expect(await read("")).toEqual({
    weights: ["400", "400", "400", "400"],
    row: "36px",
    frame: "none",
  });
  expect(await read(CHOSEN)).toEqual({
    weights: ["600", "600", "600", "400"],
    row: "44px",
    frame: "rgb(1, 2, 3) 0px 0px 0px 2px",
  });
  await page.close();
}, 30_000);
