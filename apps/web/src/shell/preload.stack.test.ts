// @vitest-environment node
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

// The HTML's head preloads /me, /shell and the brand (index.html), and the
// app's own request for each takes that answer rather than asking again: no
// more requests, decisions or audit rows than before the preload, and no preload
// left unused, which the browser would warn about.
it("asks for /me, /shell and the brand from the head, and the app takes each answer", async () => {
  const cookie = await (
    await fetch(`${api.origin}/__test/person`, {
      method: "POST",
      body: JSON.stringify({ roles: ["viewer"] }),
    })
  ).text();
  const context = await browser.newContext({ extraHTTPHeaders: { cookie } });
  try {
    const page = await context.newPage();
    // Each ask as path and kind: a preload is "other", the app's own "fetch".
    const asked: string[] = [];
    page.on("request", (request) => {
      const { pathname } = new URL(request.url());
      if (
        pathname === "/api/v1/me" ||
        pathname === "/api/v1/shell" ||
        pathname === "/brand/brand.json"
      )
        asked.push(`${pathname} ${request.resourceType()}`);
    });
    const warnings: string[] = [];
    page.on("console", (message) => {
      if (message.text().includes("preload")) warnings.push(message.text());
    });
    for (const load of [
      () => page.goto(`${api.origin}/settings/connections`),
      () => page.reload(),
    ]) {
      asked.length = 0;
      await load();
      await page
        .getByRole("link", { name: /Settings/u })
        .first()
        .waitFor();
      // A preload the app did not take would warn after about three seconds.
      await page.waitForTimeout(3_500);
      // /me once, from the head: the app took the preload. /shell is asked
      // first from the head; the app asks it a second time on a first load,
      // as it did before the preload, so only the first is held to it.
      expect(asked.filter((ask) => ask.startsWith("/api/v1/me "))).toEqual([
        "/api/v1/me other",
      ]);
      // The brand once, from the head too.
      expect(asked.filter((ask) => ask.startsWith("/brand/"))).toEqual([
        "/brand/brand.json other",
      ]);
      expect(asked.find((ask) => ask.startsWith("/api/v1/shell "))).toBe(
        "/api/v1/shell other",
      );
    }
    expect(warnings).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);
