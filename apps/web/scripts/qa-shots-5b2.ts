// Temporary QA shots for design kit step 5b batch 2. Not committed.
import { SAMPLE_DAY } from "./records-sample.ts";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { tsImport } from "tsx/esm/api";
import type * as StackModule from "./check-ui-stack.ts";

const WEB = fileURLToPath(new URL("..", import.meta.url));
const OUT = join(WEB, "../../.kit5b2-qa");
const prefix = process.argv[2] ?? "before";
const only = process.argv[3];
const PAGES: Record<string, string> = {
  overview: "/pages/management/overview",
  orders: "/pages/operations/orders",
  guide: "/pages/guides/how-the-shop-makes-money",
  settings: "/settings/alerts",
};
await mkdir(OUT, { recursive: true });
const { startStack } = (await tsImport(
  "./check-ui-stack.ts",
  import.meta.url,
)) as typeof StackModule;
const browser = await chromium.launch();
const stack = await startStack(join(WEB, "dist"));
try {
  for (const [name, path] of Object.entries(PAGES)) {
    if (only && !only.split(",").includes(name)) continue;
    for (const colorScheme of ["light", "dark"] as const)
      for (const width of [1280, 375]) {
        for (let attempt = 0; attempt < 4; attempt++) {
          await stack.freshAllowance();
          const context = await browser.newContext({
            baseURL: stack.baseURL,
            viewport: { width, height: width === 375 ? 812 : 800 },
            colorScheme,
            storageState: stack.storageState,
          });
          const page = await context.newPage();
          if (path.startsWith("/pages/"))
            await page.clock.setFixedTime(new Date(`${SAMPLE_DAY}T12:00:00Z`));
          await page.goto(path);
          await page.waitForLoadState("networkidle");
          await page.waitForTimeout(4000);
          const broken = await page
            .getByText(/Something went wrong|rate_limited|Too many/i)
            .count();
          const file = join(
            OUT,
            `${prefix}-${name}-${colorScheme}-${String(width)}.png`,
          );
          if (broken === 0 || attempt === 3) {
            await page.screenshot({ path: file, fullPage: true });
            console.log(file, broken === 0 ? "ok" : "BROKEN");
            await context.close();
            break;
          }
          await context.close();
          await new Promise((r) => setTimeout(r, 15_000));
        }
      }
  }
} finally {
  await browser.close();
  await stack.close();
}
