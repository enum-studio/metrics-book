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
  // read from the database, as Access changes it.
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
 * How long Access may take to show its form. The admin screens render once
 * /api/v1/me answers (SettingsDetail). The api gives up on a database
 * connection or statement after 2 s each, and the SPA asks again after 1, 2
 * and 4 s (queryRetry), so on a busy machine the screen can still be loading
 * at the 10 s every other step gets and show its form after a retry.
 */
const SCREEN_LOADED_MS = 30_000;

/** The modal in front, named by its title. */
const modal = (page: Page, name: string) =>
  page.getByRole("dialog", { name, exact: true });

async function give(page: Page, email: string) {
  await page
    .getByRole("button", { name: "Add person" })
    .click({ timeout: SCREEN_LOADED_MS });
  const form = modal(page, "Add person");
  await form.getByLabel("Email address").fill(email);
  await form.getByLabel("Signs in with").fill("dev");
  await form.getByRole("checkbox", { name: /^Viewer/u }).check();
  await form.getByRole("button", { name: "Add person" }).click();
}

/** Opens a person's panel from the list. */
async function openPerson(page: Page, email: string) {
  await page
    .getByRole("button", { name: email, exact: true })
    .click({ timeout: SCREEN_LOADED_MS });
  return modal(page, email);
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
  await page.goto("/admin/access");
  await give(page, email);
  await check(modal(page, `${email} is invited`)).toBeVisible();
  const { own, status } = await signIn(email);
  expect(status).toBe(200);
  await page.reload();
  return own;
}

it("invites a person, who signs in, then edits, refuses a stale edit and the last admin, and revokes", async () => {
  const page = await context.newPage();
  await page.goto("/admin/access");
  await give(page, "guest@example.com");
  const invited = modal(page, "guest@example.com is invited");
  await check(invited).toContainText("No email was sent");
  await check(invited).toContainText(`${stack.baseURL}/sign-in`);
  await invited.getByRole("button", { name: "Done" }).click();
  const row = page
    .getByRole("table", { name: "People" })
    .getByRole("row")
    .filter({ hasText: "guest@example.com" });
  await check(row).toContainText("Invited");

  // A waiting invitation's roles can change; its attributes stay as they were.
  let panel = await openPerson(page, "guest@example.com");
  await panel.getByRole("button", { name: "Change access" }).click();
  let form = modal(page, "Change access of guest@example.com");
  await form.getByRole("checkbox", { name: /^Ops reader/u }).check();
  await form.getByRole("button", { name: "Save" }).click();
  await check(form).toHaveCount(0);
  await check(panel).toContainText("Ops reader");

  const { own: guest, status } = await signIn("guest@example.com");
  expect(status).toBe(200);
  await page.reload();
  await check(row).toContainText("Today");
  await check(row).toContainText("Viewer");
  await check(row).toContainText("Ops reader");

  // A second tab edits first; this tab's revision is then stale.
  const other = await context.newPage();
  await other.goto("/admin/access");
  for (const tab of [page, other]) {
    panel = await openPerson(tab, "guest@example.com");
    await panel.getByRole("button", { name: "Change access" }).click();
  }
  form = modal(other, "Change access of guest@example.com");
  await form
    .getByRole("button", { name: "Use a role that is not listed" })
    .click();
  await form.getByLabel("Role name").fill("finance");
  await form.getByRole("button", { name: "Add role" }).click();
  await form.getByText("Attributes", { exact: true }).click();
  await form
    .getByRole("textbox", { name: /^One per line/u })
    .fill("region: eu, us");
  await form.getByRole("button", { name: "Save" }).click();
  await check(
    other.getByRole("row").filter({ hasText: "guest@example.com" }),
  ).toContainText("Region: eu and us");
  form = modal(page, "Change access of guest@example.com");
  await form.getByRole("checkbox", { name: /^Ops reader/u }).uncheck();
  await form.getByRole("button", { name: "Save" }).click();
  await check(form.getByRole("alert")).toContainText("access.stale_revision");
  await form.getByRole("button", { name: "Cancel" }).click();
  await page.reload();
  panel = await openPerson(page, "guest@example.com");
  // What they can do, as the api answers it, and the role that gives it.
  const rights = panel.getByRole("list", { name: "Rights" });
  // The test project restricts no data, so a viewer reads all of it.
  await check(rights).toContainText("All data");
  await check(rights).toContainText("Viewer");
  await check(rights).toContainText("Operations");
  await panel.getByRole("button", { name: "Close" }).click();
  await check(row).toContainText("Finance");

  // The dev person is the only direct admin; the database keeps one.
  panel = await openPerson(page, "dev@metrics-book.test");
  await panel.getByRole("button", { name: "Remove access" }).click();
  form = modal(page, "Remove the access of dev@metrics-book.test?");
  await check(form).toContainText(
    "No other rule lets them in, so they lose access at once.",
  );
  await form.getByRole("button", { name: "Remove access" }).click();
  await check(form.getByRole("alert")).toContainText("access.last_admin");
  await check(form.getByRole("alert")).toContainText(
    "Grant another verified person admin before removing this admin.",
  );
  await form.getByRole("button", { name: "Cancel" }).click();
  await panel.getByRole("button", { name: "Close" }).click();

  panel = await openPerson(page, "guest@example.com");
  await panel.getByRole("button", { name: "Remove access" }).click();
  form = modal(page, "Remove the access of guest@example.com?");
  await form.getByRole("button", { name: "Remove access" }).click();
  await check(form).toHaveCount(0);
  await check(panel).toContainText("No access");
  await panel.getByRole("button", { name: "Close" }).click();
  await check(row).toHaveCount(0);
  expect(
    (await guest.request.get("/api/v1/me")).status(),
  ).toBeGreaterThanOrEqual(401);
  await guest.close();
}, 90_000);

it("lets a whole domain in, changes its roles and removes the rule after asking", async () => {
  const page = await context.newPage();
  await page.goto("/admin/access?tab=rules");
  await page
    .getByRole("button", { name: "Add rule" })
    .click({ timeout: SCREEN_LOADED_MS });
  let form = modal(page, "Add rule");
  await form.getByLabel("Domain", { exact: true }).fill("partner.example.org");
  await form.getByLabel("Signs in with").fill("dev");
  await form.getByRole("checkbox", { name: /^Viewer/u }).check();
  await form.getByRole("button", { name: "Add rule" }).click();
  await modal(page, "Access added")
    .getByRole("button", { name: "Done" })
    .click();
  const name = "Everyone at partner.example.org";
  const row = page.getByRole("row").filter({ hasText: name });
  await check(row).toContainText("Viewer");
  await page.getByRole("button", { name }).click();
  form = modal(page, name);
  await form.getByRole("checkbox", { name: /^Ops reader/u }).check();
  await form.getByRole("button", { name: "Save" }).click();
  await check(row).toContainText("Ops reader");
  await page.getByRole("button", { name }).click();
  await modal(page, name).getByRole("button", { name: "Remove rule" }).click();
  form = modal(page, `Remove the rule for ${name}?`);
  await check(form).toContainText("unless another rule gives it");
  await form.getByRole("button", { name: "Remove rule" }).click();
  await check(row).toHaveCount(0);
}, 90_000);

it("suspends a person from the screen, who is refused, and unsuspends them after asking", async () => {
  const page = await context.newPage();
  const own = await viewer(page, "held@example.com");
  let panel = await openPerson(page, "dev@metrics-book.test");
  await check(panel.getByRole("button", { name: "Suspend" })).toHaveCount(0);
  await panel.getByRole("button", { name: "Close" }).click();
  panel = await openPerson(page, "held@example.com");
  await panel.getByRole("button", { name: "Suspend" }).click();
  let form = modal(page, "Suspend held@example.com?");
  await check(form).toContainText("They are signed out at once");
  const confirm = form.getByRole("button", { name: "Suspend" });
  await check(confirm).toBeDisabled();
  await form.getByLabel("Reason, kept in the audit log").fill("Left the team");
  await confirm.click();
  await check(panel).toContainText("Suspended");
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
    panel.getByRole("button", { name: "Impersonate held@example.com" }),
  ).toHaveAttribute("aria-disabled", "true");
  await panel.getByRole("button", { name: "Unsuspend" }).click();
  form = modal(page, "Unsuspend held@example.com?");
  await check(form).toContainText("Their old sessions stay ended.");
  await form.getByRole("button", { name: "Unsuspend" }).click();
  // The panel says what holds now; the attempt while suspended is history.
  await check(panel).toContainText(/Last sign-in .*, refused/u);
  await check(panel).not.toContainText("Suspended");
  // Unsuspending restores eligibility, not the old session.
  expect((await own.request.get("/api/v1/me")).status()).toBeGreaterThanOrEqual(
    401,
  );
  const again = await signIn("held@example.com");
  expect(again.status).toBe(200);
  await again.own.close();
  await page.reload();
  panel = await openPerson(page, "held@example.com");
  await check(panel).toContainText("Last sign-in");
  await check(panel).not.toContainText("refused");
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
  await workspace.getByRole("link", { name: /^Access\b/u }).click();
  await check(page.getByRole("table", { name: "People" })).toBeVisible();
}

it("impersonates a person from the list, read only on every screen and returns", async () => {
  const page = await context.newPage();
  const own = await viewer(page, "reader@example.com");
  await page.goto("/admin/access");
  // The admin's own row answers with the reason, and starts nothing.
  const self = page.getByRole("button", {
    name: "Impersonate dev@metrics-book.test",
  });
  await check(self).toHaveAttribute("aria-disabled", "true");
  await self.hover();
  await check(page.getByRole("note")).toHaveText("This is you.");
  await page
    .getByRole("button", { name: "Impersonate reader@example.com" })
    .click();
  await page.waitForURL((url) => url.pathname === "/");
  const banner = page.getByRole("status").filter({ hasText: "Impersonating" });
  await check(banner).toContainText(
    "Impersonating reader@example.com. Read only.",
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
  await check(settings.locator('a[href="/admin/access"]')).toHaveCount(0);
  await check(banner).toBeVisible();
  for (const path of ["/reports", "/search?q=net%20sales"]) {
    await page.goto(path);
    await check(banner).toBeVisible();
  }
  // The theme still switches on screen; nothing of theirs is saved.
  await page.getByRole("button", { name: /^Switch to / }).click();
  await check(page.getByRole("alert")).toHaveCount(0);
  await page.getByRole("button", { name: "Exit impersonation" }).click();
  await page.waitForURL((url) => url.pathname === "/");
  await check(banner).toHaveCount(0);
  await verifyReturnedAdmin(page);
  await own.close();
}, 90_000);

it("says the view ended at its deadline and still returns", async () => {
  const page = await context.newPage();
  const own = await viewer(page, "late@example.com");
  await openPerson(page, "late@example.com");
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Impersonate late@example.com" })
    .click();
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
  // The page under it says in its own words that the request was refused.
  await check(
    page.getByText("Impersonation has ended.", { exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Exit impersonation" }).click();
  await page.waitForURL((url) => url.pathname === "/");
  await verifyReturnedAdmin(page);
  await own.close();
}, 90_000);

it("keeps a typed suspension reason when the screen turns from cards to a table", async () => {
  const page = await context.newPage();
  const own = await viewer(page, "turned@example.com");
  await page.setViewportSize({ width: 768, height: 1024 });
  await check(page.getByRole("table", { name: "People" })).toBeVisible();
  expect(await asCards(page, "People")).toBe(true);
  await (
    await openPerson(page, "turned@example.com")
  )
    .getByRole("button", { name: "Suspend" })
    .click();
  const reason = page.getByLabel("Reason, kept in the audit log");
  await reason.fill("Typed before turning");
  await page.setViewportSize({ width: 1920, height: 900 });
  expect(await asCards(page, "People")).toBe(false);
  await check(reason).toHaveValue("Typed before turning");
  await own.close();
}, 60_000);

it("shows Access and the banner at every size, light and dark", async () => {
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
      await page.goto("/admin/access");
      await check(page.getByRole("table", { name: "People" })).toBeVisible();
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
      const panel = await openPerson(page, "shown@example.com");
      await check(panel.getByRole("list", { name: "Rights" })).toBeVisible();
      await page.screenshot({
        path: join(output, `person-${scheme}-${String(width)}.png`),
      });
      await panel.getByRole("button", { name: "Suspend" }).click();
      const form = modal(page, "Suspend shown@example.com?");
      await form
        .getByLabel("Reason, kept in the audit log")
        .fill("Shown for the screenshot");
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      ).toBe(true);
      await page.screenshot({
        path: join(output, `suspend-${scheme}-${String(width)}.png`),
      });
      await form.getByRole("button", { name: "Cancel" }).click();
      await panel.getByRole("button", { name: "Close" }).click();
    }
  }
  await page.setViewportSize({ width: 375, height: 812 });
  await openPerson(page, "shown@example.com");
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Impersonate shown@example.com" })
    .click();
  await page.waitForURL((url) => url.pathname === "/");
  // Their home is short with nothing pinned; the catalog scrolls.
  await page.goto("/catalog");
  const banner = page.getByRole("status").filter({ hasText: "Impersonating" });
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
      // The Impersonate click left the cursor where Exit now sits on a phone.
      await page.mouse.move(0, 400);
      await page.screenshot({
        path: join(output, `banner-${scheme}-${String(width)}.png`),
        animations: "disabled",
      });
    }
  }
  await page.getByRole("button", { name: "Exit impersonation" }).click();
  await page.waitForURL((url) => url.pathname === "/");
  await own.close();
}, 120_000);
