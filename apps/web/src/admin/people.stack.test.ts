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

let stack: Awaited<ReturnType<typeof startStack>>;
let browser: Browser;
let context: BrowserContext;
let migrator: ReturnType<typeof deadlinedPool>;
beforeAll(async () => {
  // The dev person is the deployment's first database admin, so access is
  // read from the database, as People changes it.
  stack = await startStack(
    join(process.cwd(), "dist"),
    undefined,
    false,
    false,
    "check_ui",
  );
  browser = await chromium.launch();
  migrator = deadlinedPool(roleUrl("migrator"), 5000);
}, 600_000);
beforeEach(async () => {
  context = await browser.newContext({
    baseURL: stack.baseURL,
    storageState: stack.storageState,
    viewport: { width: 1280, height: 900 },
  });
  context.setDefaultTimeout(10_000);
});
afterEach(async () => {
  await context.close();
});
afterAll(async () => {
  await migrator.end();
  await browser.close();
  await stack.close();
});

/** A person signs in through the dev sign-in, in a browser of their own. */
async function signIn(email: string) {
  const own = await browser.newContext({
    baseURL: stack.baseURL,
    extraHTTPHeaders: { origin: stack.baseURL },
  });
  const status = (
    await own.request.post("/api/auth/dev/sign-in", { data: { email } })
  ).status();
  return { own, status };
}

/**
 * How long People may take to show its form. The admin screens render once
 * /api/v1/me answers (SettingsDetail). The api gives up on a database
 * connection or statement after 2 s each, and the SPA asks again after 1, 2
 * and 4 s (queryRetry), so on a busy machine the screen can still be loading
 * at the 10 s every other step gets and show its form after a retry.
 */
const SCREEN_LOADED_MS = 30_000;

async function give(page: Page, email: string, roles: string) {
  await page
    .getByLabel("Email address", { exact: true })
    .fill(email, { timeout: SCREEN_LOADED_MS });
  await page.getByLabel("Sign-in provider").fill("dev");
  await page.getByLabel("Roles", { exact: true }).fill(roles);
  await page.getByRole("button", { name: "Add", exact: true }).click();
}

/** Whether a list shows a card per row, as it does where it is narrower than 56rem. */
const asCards = (page: Page, name: string) =>
  page
    .getByRole("table", { name })
    .locator("tr.data-row")
    .first()
    .evaluate((row) => getComputedStyle(row).display === "grid");

/** Suspends a person through the access API, as `mb access people suspend` does. */
async function suspend(page: Page, email: string) {
  const listed = (await (
    await page.request.get("/api/v1/admin/people")
  ).json()) as { people: { id: string | null; email: string }[] };
  const id = listed.people.find((person) => person.email === email)?.id;
  expect(id).toEqual(expect.any(String));
  const suspended = await page.request.post("/api/v1/admin/access/changes", {
    headers: { origin: stack.baseURL },
    data: { kind: "suspend", person_id: id, reason: "People stack test" },
  });
  expect(suspended.status()).toBe(200);
}

/** A person with a live viewer rule and a user row, made through the screen. */
async function viewer(page: Page, email: string) {
  await page.goto("/admin/people");
  await give(page, email, "viewer");
  await check(page.getByText(`Invited ${email}.`)).toBeVisible();
  const { own, status } = await signIn(email);
  expect(status).toBe(200);
  await page.reload();
  return own;
}

it("invites a person, who signs in, then edits, refuses a stale edit and the last admin, and revokes", async () => {
  const page = await context.newPage();
  await page.goto("/admin/people");
  await give(page, "guest@example.com", "viewer");
  const invited = page.getByRole("status").filter({
    hasText: "Invited guest@example.com.",
  });
  await check(invited).toContainText("No email was sent");
  await check(invited).toContainText(`${stack.baseURL}/sign-in`);
  const invitations = page.getByRole("table", { name: "Invitations" });
  await check(
    invitations.getByRole("rowheader", {
      name: "guest@example.com",
      exact: true,
    }),
  ).toBeVisible();

  const { own: guest, status } = await signIn("guest@example.com");
  expect(status).toBe(200);
  await page.reload();
  await check(
    page
      .getByRole("table", { name: "People" })
      .getByRole("rowheader", { name: "guest@example.com", exact: true }),
  ).toBeVisible();
  await check(invitations).toHaveCount(0);
  const rules = page.getByRole("table", { name: "Access rules" });
  const row = rules.getByRole("row").filter({ hasText: "guest@example.com" });
  await check(row).toContainText("Viewer");

  // A second tab edits first; this tab's revision is then stale.
  const other = await context.newPage();
  await other.goto("/admin/people");
  await page
    .getByRole("button", { name: "Edit the rule for guest@example.com" })
    .click();
  await other
    .getByRole("button", { name: "Edit the rule for guest@example.com" })
    .click();
  await other
    .getByLabel("Roles", { exact: true })
    .last()
    .fill("viewer, finance");
  await other.getByLabel(/^Attributes/).fill("region: eu, us");
  await other.getByRole("button", { name: "Save" }).click();
  await check(
    other
      .getByRole("table", { name: "Access rules" })
      .getByRole("row")
      .filter({ hasText: "guest@example.com" }),
  ).toContainText("Region: eu, us");
  await page.getByLabel("Roles", { exact: true }).last().fill("viewer");
  await page.getByRole("button", { name: "Save" }).click();
  await check(page.getByRole("alert")).toContainText("access.stale_revision");
  await page.getByRole("button", { name: "Cancel" }).click();
  await page.reload();
  await check(row).toContainText("Finance");

  // The dev person is the only direct admin; the database keeps one.
  await page
    .getByRole("button", { name: "Revoke the rule for dev@metrics-book.test" })
    .click();
  await check(
    page.getByText(
      "Revoke this rule? No other rule gives dev@metrics-book.test access",
    ),
  ).toBeVisible();
  await page.getByRole("button", { name: "Revoke rule" }).click();
  await check(page.getByRole("alert")).toContainText("access.last_admin");
  await check(page.getByRole("alert")).toContainText(
    "Grant another verified person admin before removing this admin.",
  );

  await page
    .getByRole("button", { name: "Revoke the rule for guest@example.com" })
    .click();
  await page.getByRole("button", { name: "Revoke rule" }).click();
  await check(row).toHaveCount(0);
  expect(
    (await guest.request.get("/api/v1/me")).status(),
  ).toBeGreaterThanOrEqual(401);
  await guest.close();
}, 90_000);

it("suspends a person from the screen, who is refused, and unsuspends them after asking", async () => {
  const page = await context.newPage();
  const own = await viewer(page, "held@example.com");
  const table = page.getByRole("table", { name: "People" });
  const row = table.getByRole("row").filter({
    has: page.getByRole("rowheader", { name: "held@example.com", exact: true }),
  });
  await check(
    page.getByRole("button", { name: "Suspend dev@metrics-book.test" }),
  ).toHaveCount(0);
  await row.getByRole("button", { name: "Suspend held@example.com" }).click();
  await check(table).toContainText("They are signed out at once");
  const confirm = table.getByRole("button", { name: "Suspend", exact: true });
  await check(confirm).toBeDisabled();
  await table.getByLabel("Reason, kept in the audit log").fill("Left the team");
  await confirm.click();
  await check(row).toContainText("Suspended");
  expect((await own.request.get("/api/v1/me")).status()).toBeGreaterThanOrEqual(
    401,
  );
  const refused = await signIn("held@example.com");
  expect(refused.status).toBeGreaterThanOrEqual(400);
  await refused.own.close();
  const stored = await migrator.query<{ ban_reason: string | null }>(
    `select ban_reason from "user" where email = 'held@example.com'`,
  );
  expect(stored.rows).toEqual([{ ban_reason: "Left the team" }]);
  await check(
    row.getByRole("button", { name: "View as held@example.com" }),
  ).toHaveCount(0);
  await row.getByRole("button", { name: "Unsuspend held@example.com" }).click();
  await check(table).toContainText("Their old sessions stay ended.");
  await table.getByRole("button", { name: "Unsuspend", exact: true }).click();
  // Status says what holds now; the attempt while suspended is history.
  const status = row.getByRole("cell").nth(3);
  await check(status).toHaveText("Allowed now");
  await check(row.getByRole("cell").nth(2)).toContainText("Refused at sign-in");
  // Unsuspending restores eligibility, not the old session.
  expect((await own.request.get("/api/v1/me")).status()).toBeGreaterThanOrEqual(
    401,
  );
  const again = await signIn("held@example.com");
  expect(again.status).toBe(200);
  await again.own.close();
  await page.reload();
  await check(row.getByRole("cell").nth(2)).toContainText("Allowed at sign-in");
  await check(status).toHaveText("Allowed now");
  await own.close();
}, 90_000);

/** Settings opens from the account link in the sidebar footer, named by its initial, the person shown and "Settings". */
async function openAccountSettings(page: Page, account: string) {
  await page.getByRole("link", { name: account, exact: true }).click();
  const main = page.getByRole("main");
  await check(
    main.getByRole("heading", { name: "Settings", exact: true }),
  ).toBeVisible();
  await check(
    main.getByRole("region", { name: "Signed-in profile" }),
  ).toBeVisible();
  return main;
}

async function verifyReturnedAdmin(page: Page) {
  const settings = await openAccountSettings(
    page,
    "D dev@metrics-book.test Settings",
  );
  const workspace = settings.getByRole("region", {
    name: "Workspace",
    exact: true,
  });
  await workspace.getByRole("link", { name: /^People\b/u }).click();
  await check(page.getByRole("table", { name: "People" })).toBeVisible();
}

it("views as a person read only on every screen and returns", async () => {
  const page = await context.newPage();
  const own = await viewer(page, "reader@example.com");
  await page
    .getByRole("button", { name: "View as reader@example.com" })
    .click();
  await page.waitForURL((url) => url.pathname === "/");
  const banner = page.getByRole("status").filter({ hasText: "Viewing as" });
  await check(banner).toContainText(
    "Viewing as reader@example.com. Read only.",
  );
  await check(banner).toContainText("minutes left");
  // While viewing, the account link shows the person viewed and still opens Settings.
  const settings = await openAccountSettings(
    page,
    "R reader@example.com Settings",
  );
  // Their own group shows, so the admin group's absence is not an empty page.
  await check(
    settings.getByRole("region", { name: "You", exact: true }),
  ).toBeVisible();
  // A reader's Workspace group holds Quality alone; no admin page shows.
  const workspace = settings.getByRole("region", {
    name: "Workspace",
    exact: true,
  });
  await check(workspace).toBeVisible();
  expect(
    await workspace
      .locator("a")
      .evaluateAll((links) => links.map((link) => link.getAttribute("href"))),
  ).toEqual(["/settings/quality"]);
  await check(settings.locator('a[href="/admin/people"]')).toHaveCount(0);
  await check(banner).toBeVisible();
  for (const path of ["/reports", "/search?q=net%20sales"]) {
    await page.goto(path);
    await check(banner).toBeVisible();
  }
  // The theme still switches on screen; nothing of theirs is saved.
  await page.getByRole("button", { name: /^Switch to / }).click();
  await check(page.getByRole("alert")).toHaveCount(0);
  await page.getByRole("button", { name: "Return to your account" }).click();
  await page.waitForURL((url) => url.pathname === "/");
  await check(banner).toHaveCount(0);
  await verifyReturnedAdmin(page);
  await own.close();
}, 90_000);

it("says the view ended at its deadline and still returns", async () => {
  const page = await context.newPage();
  const own = await viewer(page, "late@example.com");
  await page.getByRole("button", { name: "View as late@example.com" }).click();
  await page.waitForURL((url) => url.pathname === "/");
  const expired = await migrator.query(
    `update access_impersonation
        set started_at = now() - interval '2 minutes',
            expires_at = now() - interval '1 minute'
      where target_person_id = (select id from "user" where email = $1)
        and ended_at is null`,
    ["late@example.com"],
  );
  expect(expired.rowCount).toBe(1);
  // The next request is refused as read only, and the banner says why.
  await page.getByRole("link", { name: "Data sources", exact: true }).click();
  await check(
    page.getByText("Your view as another person has ended."),
  ).toBeVisible();
  await page.getByRole("button", { name: "Return to your account" }).click();
  await page.waitForURL((url) => url.pathname === "/");
  await verifyReturnedAdmin(page);
  await own.close();
}, 90_000);

it("keeps a typed suspension reason when the screen turns from cards to a table", async () => {
  const page = await context.newPage();
  const own = await viewer(page, "turned@example.com");
  await page.setViewportSize({ width: 768, height: 1024 });
  const people = page.getByRole("table", { name: "People" });
  expect(await asCards(page, "People")).toBe(true);
  await people
    .getByRole("button", { name: "Suspend turned@example.com" })
    .click();
  const reason = people.getByLabel("Reason, kept in the audit log");
  await reason.fill("Typed before turning");
  await page.setViewportSize({ width: 1920, height: 900 });
  expect(await asCards(page, "People")).toBe(false);
  await check(reason).toHaveValue("Typed before turning");
  await own.close();
}, 60_000);

it("shows People and the banner at every size, light and dark", async () => {
  const output = join(process.cwd(), "test-results/people");
  mkdirSync(output, { recursive: true });
  const page = await context.newPage();
  const own = await viewer(page, "shown@example.com");
  const kept = await viewer(page, "kept@example.com");
  await suspend(page, "kept@example.com");
  await kept.close();
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    for (const width of [375, 768, 1024, 1280, 1920]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto("/admin/people");
      await check(
        page.getByRole("table", { name: "Access rules" }),
      ).toBeVisible();
      // A phone or tablet gets cards; a wide screen gets the table.
      if (width <= 768) expect(await asCards(page, "People")).toBe(true);
      if (width === 1920) expect(await asCards(page, "People")).toBe(false);
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      ).toBe(true);
      await navigation(page);
      await page.screenshot({
        path: join(output, `people-${scheme}-${String(width)}.png`),
        fullPage: true,
      });
      const people = page.getByRole("table", { name: "People" });
      await people
        .getByRole("button", { name: "Suspend shown@example.com" })
        .click();
      await people
        .getByLabel("Reason, kept in the audit log")
        .fill("Shown for the screenshot");
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      ).toBe(true);
      await people
        .getByRole("button", { name: "Cancel" })
        .scrollIntoViewIfNeeded();
      await page.screenshot({
        path: join(output, `suspend-${scheme}-${String(width)}.png`),
      });
      await people.getByRole("button", { name: "Cancel" }).click();
    }
  }
  await page.setViewportSize({ width: 375, height: 812 });
  await page.getByRole("button", { name: "View as shown@example.com" }).click();
  await page.waitForURL((url) => url.pathname === "/");
  // Their home is short with nothing pinned; the catalog scrolls.
  await page.goto("/catalog");
  const banner = page.getByRole("status").filter({ hasText: "Viewing as" });
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    for (const width of [375, 1280]) {
      await page.setViewportSize({ width, height: 812 });
      await check(banner).toBeVisible();
      await navigation(page);
      await page.waitForFunction(
        () => document.documentElement.scrollHeight > innerHeight,
      );
      // The banner stays at the top of the window however far the screen scrolls.
      const { scrolled, top } = await page.evaluate(async () => {
        scrollTo(0, document.documentElement.scrollHeight);
        await new Promise(requestAnimationFrame);
        return {
          scrolled: scrollY,
          top: document
            .querySelector('[role="status"]:has(button)')
            ?.getBoundingClientRect().top,
        };
      });
      expect(scrolled).toBeGreaterThan(0);
      expect(top).toBe(0);
      // The View as click left the cursor where Return now sits on a phone.
      await page.mouse.move(0, 400);
      await page.screenshot({
        path: join(output, `banner-${scheme}-${String(width)}.png`),
        animations: "disabled",
      });
    }
  }
  await page.getByRole("button", { name: "Return to your account" }).click();
  await page.waitForURL((url) => url.pathname === "/");
  await own.close();
}, 120_000);
