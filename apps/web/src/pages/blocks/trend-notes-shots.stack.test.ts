// @vitest-environment node
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  chromium,
  expect as browserExpect,
  type Browser,
} from "@playwright/test";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startStack } from "../../../scripts/check-ui-stack";

const OUT = process.env.NOTES_SHOTS ?? "/srv/checkouts/shots-trend-notes";
const SIZES = [
  [1920, 1100],
  [1280, 900],
  [768, 1024],
  [375, 812],
] as const;
let stack: Awaited<ReturnType<typeof startStack>> | undefined;
let browser: Browser | undefined;
beforeAll(async () => {
  mkdirSync(OUT, { recursive: true });
  stack = await startStack(resolve("dist"));
  browser = await chromium.launch();
}, 900_000);
afterAll(async () => {
  await browser?.close();
  await stack?.close();
});

it("adds, edits and hides a note from a plain trend at every size in both themes", async () => {
  if (!stack || !browser) throw new Error("no stack");
  for (const scheme of ["light", "dark"] as const) {
    for (const [width, height] of SIZES) {
      const name = `${String(width)}-${scheme}`;
      const context = await browser.newContext({
        baseURL: stack.baseURL,
        storageState: stack.storageState,
        viewport: { width, height },
        colorScheme: scheme,
      });
      const errors: string[] = [];
      try {
        const page = await context.newPage();
        page.on("console", (message) => {
          if (message.type() === "error") errors.push(message.text());
        });
        page.on("pageerror", (error) => errors.push(error.message));
        await page.goto("/pages/products/merchandising");
        const notes = page.locator("[data-trend-notes]").first();
        await browserExpect(notes).toBeVisible({ timeout: 120_000 });
        await browserExpect(notes.locator("[data-add-note]")).toBeVisible();
        await notes.scrollIntoViewIfNeeded();
        await page
          .locator("[data-block=trend]")
          .first()
          .screenshot({
            path: join(OUT, `trend-${name}.png`),
          });
        await notes.locator("[data-add-note]").click();
        const dialog = page.locator("dialog[aria-label$='note']");
        await browserExpect(dialog).toBeVisible();
        await dialog.locator("textarea").fill(`Campaign ended (${name})`);
        await page.screenshot({ path: join(OUT, `add-${name}.png`) });
        await dialog.getByRole("button", { name: "Save" }).click();
        await browserExpect(dialog).toHaveCount(0, { timeout: 60_000 });
        await browserExpect(notes).toContainText(`Campaign ended (${name})`);
        await notes.scrollIntoViewIfNeeded();
        await page
          .locator("[data-block=trend]")
          .first()
          .screenshot({
            path: join(OUT, `noted-${name}.png`),
          });
        const overflow = await page.evaluate(
          () => document.documentElement.scrollWidth - window.innerWidth,
        );
        expect(overflow, `overflow at ${name}`).toBeLessThanOrEqual(0);
        if (width === 1280 || width === 375) {
          const mine = notes.locator("li", { hasText: `(${name})` });
          await mine.locator("[data-note-action=edit]").click();
          await browserExpect(dialog).toBeVisible();
          await page.screenshot({ path: join(OUT, `edit-${name}.png`) });
          await dialog.locator("textarea").fill(`Edited (${name})`);
          await dialog.getByRole("button", { name: "Save" }).click();
          await browserExpect(dialog).toHaveCount(0, { timeout: 60_000 });
          const edited = notes.locator("li", { hasText: `Edited (${name})` });
          await browserExpect(edited).toBeVisible();
          await edited.locator("[data-note-action=hide]").click();
          await page.screenshot({ path: join(OUT, `hide-${name}.png`) });
          await dialog.getByRole("button", { name: /Hide note/ }).click();
          await dialog.getByRole("button", { name: /Confirm/ }).click();
          await browserExpect(dialog).toHaveCount(0, { timeout: 60_000 });
          await browserExpect(
            notes.locator("li", { hasText: `Edited (${name})` }),
          ).toHaveCount(0);
        }
        expect(errors, `console at ${name}`).toEqual([]);
      } finally {
        await context.close();
      }
    }
  }
}, 900_000);
