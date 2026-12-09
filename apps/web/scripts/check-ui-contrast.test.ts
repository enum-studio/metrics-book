// @vitest-environment node
import { chromium } from "@playwright/test";
import { expect, it, vi } from "vitest";
import { lowContrast } from "./check-ui-contrast.ts";

vi.setConfig({ testTimeout: 30_000 });

const faint = "color:#ccc;background:#fff";

async function failures(body: string): Promise<string[]> {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.setContent(`<body>${body}</body>`);
    return await page.evaluate(lowContrast);
  } finally {
    await browser.close();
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
      `<fieldset disabled><label style="${faint}">Name</label></fieldset>`,
    ),
  ).toEqual([]);
  expect(
    await failures(
      `<div aria-disabled="true"><span style="${faint}">Soon</span></div>`,
    ),
  ).toEqual([]);
});
