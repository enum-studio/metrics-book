// @vitest-environment node
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium, type Browser } from "@playwright/test";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startTestApi } from "./test-api";

let api: Awaited<ReturnType<typeof startTestApi>>;
let browser: Browser;
beforeAll(async () => {
  api = await startTestApi();
  browser = await chromium.launch({ headless: true });
}, 60_000);
afterAll(async () => {
  await browser.close();
  await api.close();
});

async function person(theme: string) {
  const cookie = await (
    await fetch(`${api.origin}/__test/person`, {
      method: "POST",
      body: JSON.stringify({ roles: ["viewer"] }),
    })
  ).text();
  const response = await fetch(`${api.origin}/api/v1/me/preferences`, {
    method: "PUT",
    headers: {
      cookie,
      origin: "http://localhost:3000",
      "content-type": "application/json",
    },
    body: JSON.stringify({ theme }),
  });
  expect(response.status).toBe(200);
  return { cookie };
}

it.each([
  ["dark", "light", "dark"],
  ["light", "dark", "light"],
  ["system", "dark", "dark"],
  ["system", "light", "light"],
] as const)(
  "paints stored %s on a %s OS before scripts and while /me is pending",
  async (theme, os, shown) => {
    const headers = await person(theme);
    const initial = await browser.newContext({
      colorScheme: os,
      javaScriptEnabled: false,
      extraHTTPHeaders: headers,
    });
    const delayed = await browser.newContext({
      colorScheme: os,
      viewport: { width: 375, height: 812 },
      extraHTTPHeaders: headers,
    });
    let release: () => void = () => {
      throw new Error("No pending preferences request");
    };
    let seen: () => void = () => {
      throw new Error("No preferences observer");
    };
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const requested = new Promise<void>((resolve) => {
      seen = resolve;
    });
    await delayed.route("**/api/v1/me", async (route) => {
      seen();
      await pending;
      await route.continue();
    });
    try {
      const page = await initial.newPage();
      await page.goto(`${api.origin}/settings/connections`);
      expect(await page.locator("html").getAttribute("data-theme")).toBe(
        theme === "system" ? null : theme,
      );
      const background = await page.evaluate(
        () => getComputedStyle(document.body).backgroundColor,
      );
      const shell = await delayed.newPage();
      await shell.goto(`${api.origin}/settings/connections`, {
        waitUntil: "domcontentloaded",
      });
      await requested;
      // The head's preload asks for /me before any script runs; the app
      // paints a system theme once it runs, with /me still held.
      await shell.waitForFunction(
        (painted) =>
          document.documentElement.getAttribute("data-theme") === painted,
        shown,
      );
      expect(await shell.locator("html").getAttribute("data-theme")).toBe(
        shown,
      );
      expect(
        await shell.evaluate(
          () => getComputedStyle(document.body).backgroundColor,
        ),
      ).toBe(background);
      const path = resolve("../../.metrics_book/state/preferences-browser");
      await mkdir(path, { recursive: true });
      await shell.screenshot({ path: `${path}/${theme}-${os}.png` });
      release();
      // On a phone the address is in the drawer, on the link to settings.
      await shell.getByRole("button", { name: "Open the navigation" }).click();
      const link = shell.locator('dialog a[href="/settings"]');
      const address = link.locator("span.truncate").first();
      await address.waitFor();
      const shownAddress = await address.textContent();
      expect(shownAddress?.length).toBeGreaterThanOrEqual(60);
      expect(await link.getAttribute("title")).toBe(
        `Settings for ${String(shownAddress)}`,
      );
      expect(
        await shell.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      ).toBe(true);
      expect(
        await address.evaluate(
          (element) => getComputedStyle(element).textOverflow,
        ),
      ).toBe("ellipsis");
    } finally {
      release();
      await initial.close();
      await delayed.close();
    }
  },
  30_000,
);
