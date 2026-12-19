// @vitest-environment node
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  chromium,
  expect as check,
  type Browser,
  type BrowserContext,
  type Page,
} from "@playwright/test";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { navigation, startStack } from "../../scripts/check-ui-stack";
import { deadlinedPool } from "../../../api/src/services/deadlined-pool";
import { roleUrl } from "../../../api/test/database";
import type { components } from "../api/schema";

type Home = components["schemas"]["CurationRead"];
const METRIC = "ecommerce_sales.total_net_sales_excl_vat";
let stack: Awaited<ReturnType<typeof startStack>>;
let browser: Browser;
let context: BrowserContext;
let database: ReturnType<typeof deadlinedPool>;
beforeAll(async () => {
  stack = await startStack(
    join(process.cwd(), "dist"),
    undefined,
    false,
    false,
    "check_ui",
  );
  browser = await chromium.launch();
  context = await browser.newContext({
    baseURL: stack.baseURL,
    storageState: stack.storageState,
  });
  context.setDefaultTimeout(10_000);
  database = deadlinedPool(roleUrl("migrator"), 5000);
  // check:ui seeds a Finance home so the dev person has a team; these tests
  // start from no homes, where /catalog falls back to the catalog overview.
  await database.query("delete from team_home");
  await assign(["admin", "finance"]);
}, 600_000);
afterAll(async () => {
  await database.end();
  await context.close();
  await browser.close();
  await stack.close();
});
// Curation reads share the person's query allowance (60 a minute) with the
// home's and editor's reads. Every case starts with the full allowance, so
// whether a case meets the real limit does not depend on how fast the earlier
// cases ran.
beforeEach(async () => {
  await stack.freshAllowance();
});
// One sign-in serves every case, so a case that fails while viewing as a
// member must not leave the next one there. Outside a view the api answers 401
// and changes nothing.
afterEach(async () => {
  const stopped = await post("/api/auth/impersonation/stop", {});
  expect([200, 401]).toContain(stopped.status());
});
const post = (path: string, data: unknown) =>
  context.request.post(path, {
    headers: { origin: stack.baseURL },
    data,
  });
/** Membership comes from the same access assignment that People edits. */
async function assign(roles: string[]) {
  const rules = (await (
    await context.request.get("/api/v1/admin/access/assignments")
  ).json()) as { assignments: components["schemas"]["AccessAssignment"][] };
  const own = rules.assignments.find(
    (rule) => rule.email === "dev@metrics-book.test",
  );
  expect(own).toBeDefined();
  const assigned = await post("/api/v1/admin/access/changes", {
    kind: "update",
    id: own?.id,
    revision: own?.revision,
    roles,
    attributes: {},
  });
  expect(assigned.status()).toBe(200);
}
async function change(
  role: string,
  items: { kind: "metric" | "area" | "report"; target_name: string }[],
  heading: string | null,
) {
  const read = await context.request.get(
    `/api/v1/curation/teams/${role}?manage=true`,
  );
  expect(read.status(), await read.text()).toBe(200);
  const home = (await read.json()) as Home;
  const answer = await post("/api/v1/curation/changes", {
    kind: "replace",
    role,
    revision: home.sections[0]?.revision,
    heading,
    items,
  });
  expect(answer.status()).toBe(200);
}
/** A team's row on the Teams page, whatever its heading says now. */
const teamLink = (page: Page, role: string) =>
  page
    .getByRole("main")
    .locator(`table a[href="/admin/curation?team=${role}"]`)
    .filter({ visible: true });
/** The bar that says whose view this is; the shell's notice region is a status too. */
function viewingBar(page: Page) {
  return page.getByRole("status").filter({ hasText: "Impersonating" });
}

async function shots(page: Page, state: string) {
  const output = join(
    process.cwd(),
    "../../.metrics_book/state/curation-shots",
  );
  mkdirSync(output, { recursive: true });
  await navigation(page);
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    for (const width of [1920, 1280, 768, 375]) {
      await page.setViewportSize({ width, height: 900 });
      await page.mouse.move(-1, -1);
      if (state === "read-only" || state === "member-refused")
        expect(
          await viewingBar(page)
            .locator(":scope > p")
            .evaluate((text) => text.scrollWidth <= text.clientWidth),
        ).toBe(true);
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      ).toBe(true);
      await page.screenshot({
        path: join(output, `${state}-${scheme}-${String(width)}.png`),
        fullPage: true,
        animations: "disabled",
      });
    }
  }
}

async function visit(page: Page, path: string) {
  await page.evaluate((next) => {
    window.history.pushState({}, "", next);
    window.dispatchEvent(new PopStateEvent("popstate", { state: null }));
  }, path);
  await page.waitForURL((url) => `${url.pathname}${url.search}` === path);
}

it("edits, orders and clears homes, keeps stale edits and unavailable slots, and reads as two teams", async () => {
  const page = await context.newPage();
  // The home renders once the own-home answer says there is no home and the
  // person's own reads have arrived. A busy machine slows those answers, so
  // the test waits for them, bounded by its own timeout, not by a clock.
  const answered = ["/api/v1/me/home", "/api/v1/catalog/tree"].map((path) =>
    page.waitForResponse(
      (response) => new URL(response.url()).pathname === path,
      { timeout: 0 },
    ),
  );
  await page.goto("/");
  for (const response of await Promise.all(answered))
    expect(response.ok()).toBe(true);
  await check(
    page.getByRole("heading", { name: "Home", exact: true }),
  ).toBeVisible();
  await shots(page, "default");
  await page.goto("/admin/curation");
  await check(
    page.getByRole("heading", { name: "Teams", exact: true }),
  ).toBeVisible();
  // The teams shell.yml declares, in its order, and no access role.
  const listed = page.getByRole("table", { name: "Teams" });
  await check(listed.getByRole("link", { name: /^[A-Z][a-z]+$/u })).toHaveText([
    "Finance",
    "Marketing",
  ]);
  await shots(page, "teams");
  await page.setViewportSize({ width: 1280, height: 900 });
  await teamLink(page, "finance").click();
  await check(page.getByText("No items yet", { exact: true })).toBeVisible();
  await check(page.getByRole("table", { name: "Home items" })).toHaveCount(0);
  await check(
    page.getByRole("button", { name: "Save", exact: true }),
  ).toBeDisabled();
  await check(page.getByRole("button", { name: "Clear home" })).toBeDisabled();
  await shots(page, "empty");
  await page.getByLabel("Item kind").selectOption("area");
  await page.getByLabel("Target", { exact: true }).fill("sales.orders");
  await page.getByRole("button", { name: "Add item" }).click();
  await check(
    page.getByRole("rowheader", { name: "Orders", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Remove item 1" }).click();
  await page.getByLabel("Item kind").selectOption("metric");
  await page.getByLabel("Heading", { exact: true }).fill("Leadership");
  await page.getByLabel("Target", { exact: true }).fill(METRIC);
  await page.getByRole("button", { name: "Add item" }).click();
  await page.getByLabel("Item kind").selectOption("report");
  await page
    .getByLabel("Target", { exact: true })
    .fill("fixtures/ecommerce/executive/flash.html");
  await page.getByRole("button", { name: "Add item" }).click();
  await page.getByRole("button", { name: "Move item 2 up" }).click();
  await check(page.getByRole("table", { name: "Home items" })).toContainText(
    "Executive flash",
  );
  await check(
    page.getByRole("table", { name: "Home items" }),
  ).not.toContainText("fixtures/ecommerce/executive/flash.html");
  await shots(page, "edit");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await check(page.getByRole("main").getByRole("status")).toContainText(
    "Saved",
  );
  await shots(page, "saved");
  await database.query("revoke select on team_home from api_rw");
  try {
    await page.getByRole("button", { name: "Reload team" }).click();
    await check(page.getByRole("alert")).toContainText("unavailable");
  } finally {
    await database.query("grant select on team_home to api_rw");
  }
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await check(page.getByRole("main").getByRole("status")).toContainText(
    "Saved",
  );
  await check(page.getByRole("alert")).toHaveCount(0);
  const home = (await (
    await context.request.get("/api/v1/me/home")
  ).json()) as Home;
  expect(
    home.sections[0]?.items.map((item) =>
      "kind" in item ? item.kind : "unavailable",
    ),
  ).toEqual(["report", "metric"]);
  // A removed definition retains its slot for management, without its old name.
  await database.query(
    "update team_home_item set target_name=$1 where home_role=$2 and kind='metric'",
    ["removed.metric", "finance"],
  );
  await page.goto("/admin/curation");
  await teamLink(page, "finance").click();
  await check(page.getByRole("table", { name: "Home items" })).toContainText(
    "Unavailable",
  );
  await check(page.locator("main")).not.toContainText("removed.metric");
  await shots(page, "unavailable");
  await page.getByLabel("Heading", { exact: true }).fill("My unsaved heading");
  await page.getByRole("button", { name: "Remove item 2" }).click();
  await page.getByLabel("Target", { exact: true }).fill(METRIC);
  await page.getByRole("button", { name: "Add item" }).click();
  const other = await context.newPage();
  await other.goto("/admin/curation");
  await teamLink(other, "finance").click();
  await other.getByLabel("Heading", { exact: true }).fill("Newer heading");
  await other.getByRole("button", { name: "Save", exact: true }).click();
  await check(other.getByRole("main").getByRole("status")).toContainText(
    "Saved",
  );
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await check(page.getByRole("alert")).toContainText("access.stale_revision");
  await check(
    page.getByText(/^Reload before saving\. Your edit is kept\.$/),
  ).toBeVisible();
  await check(
    page.getByRole("button", { name: "Save", exact: true }),
  ).toBeDisabled();
  await check(page.getByRole("button", { name: "Clear home" })).toBeDisabled();
  await check(page.getByText(/Reload before saving/)).toHaveCount(1);
  await check(page.getByLabel("Heading", { exact: true })).toHaveValue(
    "My unsaved heading",
  );
  await shots(page, "stale");
  await page.getByRole("button", { name: "Reload team" }).click();
  await check(page.getByLabel("Heading", { exact: true })).toHaveValue(
    "My unsaved heading",
  );
  await check(page.getByRole("alert")).toHaveCount(0);
  await check(page.getByRole("table", { name: "Home items" })).toContainText(
    "Total net sales excl VAT",
  );
  await check(
    page.getByRole("table", { name: "Home items" }),
  ).not.toContainText("Unavailable");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await check(page.getByRole("main").getByRole("status")).toContainText(
    "Saved",
  );
  await page.reload();
  await check(page.getByLabel("Heading", { exact: true })).toHaveValue(
    "My unsaved heading",
  );
  await page.getByRole("button", { name: "Remove item 2" }).click();
  await page.getByLabel("Item kind").selectOption("metric");
  await page.getByLabel("Target", { exact: true }).fill("missing.metric");
  await page.getByRole("button", { name: "Add item" }).click();
  await check(
    page.getByRole("rowheader", {
      name: "missing.metric (not found)",
      exact: true,
    }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await check(page.getByRole("alert")).toContainText(
    "curation.target_unavailable",
  );
  await check(page.getByRole("alert")).toContainText(
    "Use a team role, dataset.metric, an area name or a report path available to you.",
  );
  await shots(page, "refused");
  await page.getByRole("button", { name: "Reload team" }).click();
  await page.getByRole("button", { name: "Clear home" }).click();
  await check(page.getByRole("main").getByRole("status")).toContainText(
    "Cleared",
  );
  await shots(page, "cleared");
  await page.goto("/");
  await check(
    page.getByRole("heading", { name: "Home", exact: true }),
  ).toBeVisible();
  await change(
    "finance",
    [{ kind: "area", target_name: "sales" }],
    "Leadership",
  );
  await assign(["admin", "finance", "marketing"]);
  await change(
    "marketing",
    [{ kind: "metric", target_name: METRIC }],
    "Sales team",
  );
  await page.reload();
  // Each team's curated pages are a section of the person's home, in role order.
  const teams = page.locator("[data-home-section^='team-']");
  await check(teams).toHaveCount(2);
  expect(await teams.locator("h2").allTextContents()).toEqual([
    "Your team · Leadership",
    "Your team · Sales team",
  ]);
  await check(
    teams.locator("[data-team-item=area][href='/catalog?area=sales']"),
  ).toBeVisible();
  await shots(page, "two-teams");
  // The catalog is the catalog only: no team homes on it.
  await page.goto("/catalog");
  await check(
    page.getByRole("heading", { name: "Catalog", exact: true }),
  ).toBeVisible();
  await check(page.locator("[data-home-section]")).toHaveCount(0);
}, 120_000);

it("saves the kept edit after another session replaces item IDs and Reload", async () => {
  await change(
    "finance",
    [{ kind: "metric", target_name: METRIC }],
    "Original",
  );
  const page = await context.newPage();
  await page.goto("/admin/curation?team=finance");
  await page.getByLabel("Heading", { exact: true }).fill("My edit");
  await change(
    "finance",
    [{ kind: "area", target_name: "sales" }],
    "Replacement",
  );
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await check(page.getByRole("alert")).toContainText("access.stale_revision");
  await page.getByRole("button", { name: "Reload team" }).click();
  await check(page.getByRole("alert")).toHaveCount(0);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await check(page.getByRole("main").getByRole("status")).toContainText(
    "Saved",
  );
  await page.reload();
  await check(page.getByLabel("Heading", { exact: true })).toHaveValue(
    "My edit",
  );
  await check(
    page.getByRole("rowheader", {
      name: "Total net sales excl VAT",
      exact: true,
    }),
  ).toBeVisible();
  await check(
    page.getByRole("rowheader", { name: "Sales", exact: true }),
  ).toHaveCount(0);
  await page.close();
}, 30_000);

it("shows loading and a real API failure, then a read-only team home while viewing as a member", async () => {
  await change(
    "marketing",
    [{ kind: "metric", target_name: METRIC }],
    "Sales team",
  );
  const page = await context.newPage();
  const lock = await database.connect();
  await lock.query("begin");
  await lock.query("lock table team_home in access exclusive mode");
  try {
    await page.goto("/admin/curation");
    await check(
      page.getByText("Loading team homes", { exact: true }),
    ).toBeVisible();
    await shots(page, "loading");
  } finally {
    await lock.query("rollback");
    lock.release();
  }
  await check(teamLink(page, "finance")).toBeVisible();
  await database.query("revoke select on team_home from api_rw");
  try {
    await page.reload();
    await check(page.getByRole("alert")).toBeVisible({ timeout: 30_000 });
    await shots(page, "error");
  } finally {
    await database.query("grant select on team_home to api_rw");
  }
  const invited = await post("/api/v1/admin/access/changes", {
    kind: "create",
    email: "team@example.com",
    provider: "dev",
    roles: ["viewer", "marketing"],
    attributes: {},
  });
  expect(invited.status()).toBe(200);
  const member = await browser.newContext({ baseURL: stack.baseURL });
  expect(
    (
      await member.request.post("/api/auth/dev/sign-in", {
        headers: { origin: stack.baseURL },
        data: { email: "team@example.com" },
      })
    ).status(),
  ).toBe(200);
  await member.close();
  await page.goto("/admin/access");
  await page
    .getByRole("button", { name: "Impersonate team@example.com" })
    .click();
  await page.waitForURL((url) => url.pathname === "/");
  // The team's only curated item is a number, so it leads the home under the
  // team's name and has no card of its own.
  await check(
    page.getByRole("heading", {
      name: "Key numbers · Sales team",
      exact: true,
    }),
  ).toBeVisible();
  await check(page.locator(`[data-key-number='${METRIC}']`)).toBeVisible();
  await check(viewingBar(page)).toContainText("Read only");
  await shots(page, "read-only");
  // The server refuses a full admin-page request during impersonation; this
  // visits the SPA route so its own management read can show the API refusal.
  await visit(page, "/admin/curation");
  await check(page).toHaveURL(/\/admin\/curation/u);
  await check(page.getByRole("alert")).toContainText(
    "access.impersonation_read_only",
    { timeout: 30_000 },
  );
  await check(page.getByRole("table", { name: "Teams" })).toHaveCount(0);
  await check(page.getByRole("table", { name: "Home items" })).toHaveCount(0);
  await check(
    page.getByRole("button", { name: "Save", exact: true }),
  ).toHaveCount(0);
  await shots(page, "member-refused");
  await check(page.getByRole("alert")).toContainText(
    "Curation is read only while impersonating.",
  );
  await check(
    page.getByText("Exit impersonation first.", { exact: true }),
  ).toHaveCount(1);
  // shots() ends at 375, where the top bar names Catalog and its crumb steps aside.
  await page.setViewportSize({ width: 1280, height: 900 });
  const followCatalog = async (path: string) => {
    await visit(page, path);
    await page
      .getByRole("navigation", { name: "Breadcrumb" })
      .getByRole("link", { name: "Catalog", exact: true })
      .click();
    await page.waitForURL("**/catalog");
    await check(
      page.getByRole("heading", { name: "Catalog", exact: true }),
    ).toBeVisible();
  };
  await visit(page, "/");
  // A reload starts a new window object, so the mark is gone if the click did.
  await page.evaluate(() => {
    Object.assign(window, { sameDocument: true });
  });
  await page.locator(`main [data-key-number='${METRIC}'] a`).click();
  await page.waitForURL(
    "**/catalog/metrics/ecommerce_sales/total_net_sales_excl_vat",
  );
  expect(await page.evaluate(() => "sameDocument" in window)).toBe(true);
  await followCatalog("/catalog?area=sales");
  await followCatalog(
    "/catalog/metrics/ecommerce_sales/total_net_sales_excl_vat",
  );
  await followCatalog("/catalog/datasets/ecommerce_sales");
  await followCatalog("/catalog/terms");
  await visit(page, "/catalog/terms");
  const termHref = await page
    .locator('a[href^="/catalog/terms/"]')
    .first()
    .getAttribute("href");
  expect(termHref).not.toBeNull();
  if (termHref === null) throw new Error("A term link should be available.");
  await followCatalog(termHref);
  await followCatalog(
    "/catalog/lineage/dbt_model:fct_orders_base__order_lines",
  );
  await check(viewingBar(page)).toContainText("Read only");
  await page.getByRole("button", { name: "Exit impersonation" }).click();
  await page.waitForURL("**/catalog");
}, 90_000);

it("lists a home saved for an access role apart from the teams, and only clears it", async () => {
  await database.query("delete from team_home");
  await database.query(
    "insert into team_home(role,heading,updated_by) values('admin','Everything','test')",
  );
  await database.query(
    "insert into team_home_item(home_role,position,kind,target_name) values('admin',0,'metric',$1)",
    [METRIC],
  );
  const page = await context.newPage();
  await page.goto("/admin/curation");
  const left = page.getByRole("table", { name: "Not a team" });
  // A new page loads the whole app first, which a busy machine is slow at.
  await check(left.getByRole("link", { name: "Everything" })).toBeVisible({
    timeout: 30_000,
  });
  await check(
    page.getByRole("table", { name: "Teams" }).getByText("Everything"),
  ).toHaveCount(0);
  await shots(page, "not-a-team");
  // Nothing saved is lost: the person who holds the role still sees it.
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/");
  await check(
    page.getByRole("heading", { name: "Everything", exact: true }),
  ).toBeVisible();
  await page.goto("/admin/curation?team=admin");
  await check(page.getByLabel("Heading", { exact: true })).toHaveCount(0);
  await check(page.getByRole("list", { name: "Home items" })).toContainText(
    "Total net sales excl VAT",
  );
  await shots(page, "not-a-team-home");
  await page.setViewportSize({ width: 1280, height: 900 });
  const refused = await post("/api/v1/curation/changes", {
    kind: "replace",
    role: "admin",
    revision: "1",
    heading: "Again",
    items: [],
  });
  expect(refused.status()).toBe(400);
  expect(await refused.json()).toMatchObject({
    error: "curation.unknown_team",
  });
  await page.getByRole("button", { name: "Clear home" }).click();
  await page.waitForURL("**/admin/curation");
  await check(left).toHaveCount(0);
  await page.close();
}, 60_000);
