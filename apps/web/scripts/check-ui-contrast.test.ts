// @vitest-environment node
import { type Browser, chromium } from "@playwright/test";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { lowContrast } from "./check-ui-contrast.ts";

vi.setConfig({ testTimeout: 30_000 });

const faint = "color:#ccc;background:#fff";

let browser: Browser;
beforeAll(async () => {
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser.close();
});

async function failures(body: string): Promise<string[]> {
  const page = await browser.newPage();
  try {
    await page.setContent(`<body>${body}</body>`);
    return await page.evaluate(lowContrast);
  } finally {
    await page.close();
  }
}

it("flags faint text on an enabled control", async () => {
  const found = await failures(`<button style="${faint}">Previous</button>`);
  expect(found).toHaveLength(1);
});

it("passes faint text on a disabled control, a disabled fieldset or aria-disabled", async () => {
  expect(
    await failures(`<button disabled style="${faint}">Previous</button>`),
  ).toEqual([]);
  expect(
    await failures(
      `<fieldset disabled><label style="${faint}">Name <input style="${faint}"></label><button style="${faint}">Go</button></fieldset>`,
    ),
  ).toEqual([]);
  expect(
    await failures(
      `<div aria-disabled="true"><span style="${faint}">Soon</span></div>`,
    ),
  ).toEqual([]);
});

it("flags faint text in a disabled fieldset that is not a control", async () => {
  const found = await failures(
    `<fieldset disabled><p style="${faint}">Secondary text</p><button style="${faint}">Go</button></fieldset>`,
  );
  expect(found).toHaveLength(1);
});
