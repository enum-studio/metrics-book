// @vitest-environment node
import { appendFileSync, mkdirSync } from "node:fs";
import { generateKeyPairSync } from "node:crypto";
import { join } from "node:path";
import {
  chromium,
  expect as check,
  type Browser,
  type BrowserContext,
  type Page,
} from "@playwright/test";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { startStack } from "../../scripts/check-ui-stack";
import { deadlinedPool } from "../../../api/src/services/deadlined-pool";
import { roleUrl } from "../../../api/test/database";

let stack: Awaited<ReturnType<typeof startStack>>;
let browser: Browser;
let context: BrowserContext;
beforeAll(async () => {
  stack = await startStack(join(process.cwd(), "dist"), (project) => {
    appendFileSync(
      join(project, "access/service_accounts.yml"),
      "\n- name: screen_robot\n  owner: data@example.com\n  roles: [viewer]\n  attributes: {}\n  credential_kinds: [key_pair]\n  max_key_age_days: 90\n",
    );
  });
  browser = await chromium.launch();
  // People's access is database state; it is given as People and `mb access` give it.
  const admin = await browser.newContext({
    baseURL: stack.baseURL,
    storageState: stack.storageState,
    extraHTTPHeaders: { origin: stack.baseURL },
  });
  for (const rule of [
    { email: "guest@example.com", provider: "dev" },
    { domain: "example.com", provider: "google" },
  ]) {
    const given = await admin.request.post("/api/v1/admin/access/changes", {
      data: { kind: "create", ...rule, roles: ["viewer"], attributes: {} },
    });
    expect(given.status()).toBe(200);
  }
  await admin.close();
}, 600_000);
beforeEach(async () => {
  context = await browser.newContext({
    baseURL: stack.baseURL,
    storageState: stack.storageState,
  });
  context.setDefaultTimeout(5000);
});
afterEach(async () => {
  await context.close();
});
afterAll(async () => {
  await browser.close();
  await stack.close();
});

/** Shoots a list at every size, light and dark, and refuses a sideways scroll. */
async function shots(page: Page, name: string) {
  const output = join(process.cwd(), "test-results/settings-admin");
  mkdirSync(output, { recursive: true });
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    for (const width of [375, 768, 1024, 1280, 1920]) {
      await page.setViewportSize({ width, height: 900 });
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      ).toBe(true);
      await page.screenshot({
        path: join(output, `${name}-${scheme}-${String(width)}.png`),
        fullPage: true,
      });
    }
  }
  await page.emulateMedia({ colorScheme: "light" });
  await page.setViewportSize({ width: 1280, height: 900 });
}

it("lists people with their access rule and says changes apply at once", async () => {
  const page = await context.newPage();
  const listed = page.waitForResponse(
    (response) => new URL(response.url()).pathname === "/api/v1/admin/people",
  );
  await page.goto("/admin/access");
  expect((await listed).status()).toBe(200);
  await check(
    page.getByRole("rowheader", { name: "dev@metrics-book.test", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "About this page" }).click();
  await check(
    page
      .getByRole("note")
      .getByText(
        "Changes apply at once and go to the audit log. All times are UTC.",
      ),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "dev@metrics-book.test", exact: true })
    .click();
  await check(
    page
      .getByRole("dialog", { name: "dev@metrics-book.test" })
      .getByRole("list", { name: "Rights" })
      .getByText("All data"),
  ).toBeVisible();
}, 20_000);

it("reads every page of people into the search and hides expired addresses without rows", async () => {
  const pool = deadlinedPool(roleUrl("migrator"), 5000);
  const jobs = deadlinedPool(roleUrl("jobs_rw"), 5000);
  const prefix = "aaa_screen_keyset_";
  try {
    await pool.query(
      "insert into audit_event (principal_kind, principal_id, via, request_id, action, resource_kind, resource_id, decision, reason, status) select 'person', $1 || lpad(number::text, 3, '0') || '@example.test', 'browser', gen_random_uuid(), 'sign_in', 'person', 'sign_in', 'deny', $2, 'refused' from generate_series(0, 200) as number",
      [prefix, JSON.stringify({ verified: false, rules: [], roles: [] })],
    );
    await pool.query(
      "insert into audit_event (at, principal_kind, principal_id, via, request_id, action, resource_kind, resource_id, decision, reason, status) values (clock_timestamp() - interval '91 days', 'person', $1, 'browser', gen_random_uuid(), 'sign_in', 'person', 'sign_in', 'deny', $2, 'refused')",
      [
        "aaa_expired_screen@example.test",
        JSON.stringify({ verified: false, rules: [], roles: [] }),
      ],
    );
    await jobs.query("select anonymize_refused_sign_ins()");
    const page = await context.newPage();
    const secondPage = page.waitForResponse(
      (answer) =>
        new URL(answer.url()).pathname === "/api/v1/admin/people" &&
        new URL(answer.url()).searchParams.has("cursor"),
    );
    // Refused sign-ins are listed apart from the people who have access.
    await page.goto("/admin/access?show=no-access");
    expect((await secondPage).status()).toBe(200);
    await check(
      page.getByText("aaa_expired_screen@example.test", { exact: true }),
    ).toHaveCount(0);
    await page
      .getByRole("searchbox", { name: "Search people" })
      .fill(`${prefix}200@example.test`);
    await check(
      page.getByRole("rowheader", {
        name: `${prefix}200@example.test`,
        exact: true,
      }),
    ).toBeVisible();
    await check(
      page.getByText(`${prefix}000@example.test`, { exact: true }),
    ).toHaveCount(0);
    expect(new URL(page.url()).search).toBe("?show=no-access");
    await page.reload();
    await check(
      page.getByRole("searchbox", { name: "Search people" }),
    ).toHaveValue("");
    await check(
      page.getByText(`${prefix}000@example.test`, { exact: true }),
    ).toBeVisible();
    await check(
      page.getByRole("rowheader", {
        name: `${prefix}200@example.test`,
        exact: true,
      }),
    ).toBeVisible();
  } finally {
    await pool.query(
      "delete from audit_event where action = 'sign_in' and principal_id like $1",
      [`${prefix}%`],
    );
    await pool.end();
    await jobs.end();
  }
}, 20_000);

it("confirms own and other people's grant revocation and refreshes the list", async () => {
  const pool = deadlinedPool(roleUrl("migrator"), 5000);
  const guest = await browser.newContext({
    baseURL: stack.baseURL,
    extraHTTPHeaders: { origin: stack.baseURL },
  });
  try {
    expect(
      (
        await guest.request.post("/api/auth/dev/sign-in", {
          data: { email: "guest@example.com" },
        })
      ).status(),
    ).toBe(200);
    // A person's own connections are a panel each, everybody's are one table.
    const panel = async (page: Page) => {
      const assistant = page.getByRole("region", {
        name: "check:ui",
        exact: true,
      });
      await check(
        assistant
          .getByRole("listitem")
          .filter({ hasText: "Metrics, pages and reports" }),
      ).toContainText("Look");
      await check(
        assistant.getByRole("heading", { name: "What it did last" }),
      ).toBeVisible();
    };
    const table = async (page: Page) => {
      await check(
        page.getByRole("rowheader", { name: "guest@example.com", exact: true }),
      ).toBeVisible();
      await check(
        page.getByRole("cell", { name: "Read metrics", exact: true }),
      ).toBeVisible();
      await check(
        page.getByRole("columnheader", { name: "Expires" }),
      ).toBeVisible();
    };
    for (const [path, email, lists] of [
      ["/settings/connections", "dev@metrics-book.test", panel],
      ["/admin/connections", "guest@example.com", table],
    ] as const) {
      await pool.query(
        "insert into oauth_consent (id, client_id, user_id, scopes, created_at, updated_at) select $1, (select client_id from oauth_client where name = 'check:ui' limit 1), id, array['metrics:read'], now(), now() from \"user\" where email = $2",
        ["screen-grant", email],
      );
      const page = await context.newPage();
      await page.goto(path);
      await lists(page);
      await shots(page, path.slice(1).replace("/", "-"));
      await page.getByRole("button", { name: "Disconnect check:ui" }).click();
      expect(
        (
          await pool.query("select id from oauth_consent where id = $1", [
            "screen-grant",
          ])
        ).rowCount,
      ).toBe(1);
      await page.getByRole("button", { name: "Cancel" }).click();
      await page.getByRole("button", { name: "Disconnect check:ui" }).click();
      await page
        .getByRole("button", { name: "Disconnect", exact: true })
        .click();
      await check(
        page.getByRole("heading", { name: "No connected apps yet" }),
      ).toBeVisible();
      expect(
        (
          await pool.query("select id from oauth_consent where id = $1", [
            "screen-grant",
          ])
        ).rowCount,
      ).toBe(0);
      await page.close();
    }
  } finally {
    await guest.close();
    await pool.end();
  }
}, 90_000);

it("keeps audit filters in the URL, sends them to the API, and restores them on reload", async () => {
  const page = await context.newPage();
  await page.goto("/admin/audit");
  const user = page.getByRole("combobox", { name: "User", exact: true });
  const [principal] = await user.selectOption({
    label: "dev@metrics-book.test",
  });
  if (!principal) throw new Error("Selected audit user has no ID");
  await page.getByLabel("Result", { exact: true }).selectOption("allow");
  await page.getByLabel("Source", { exact: true }).selectOption("browser");
  await page.getByLabel("From").fill("2026-01-01");
  // Far ahead, so the run's own events are in the range whatever day it is.
  await page.getByLabel("Before").fill("2100-01-01");
  const response = page.waitForResponse(
    (response) =>
      response.url().includes("/api/v1/admin/audit?") &&
      response.url().includes("principal="),
  );
  await page.getByRole("button", { name: "Apply filters" }).click();
  const answer = await response;
  await check(page).toHaveURL(/principal=/);
  expect(answer.status()).toBe(200);
  expect(Object.fromEntries(new URL(answer.url()).searchParams)).toMatchObject({
    principal,
    decision: "allow",
    via: "browser",
    from: "2026-01-01T00:00:00Z",
    to: "2100-01-01T00:00:00Z",
  });
  await page.reload();
  await check(page.getByLabel("Source", { exact: true })).toHaveValue(
    "browser",
  );
  await check(user).toHaveValue(principal);
  await check(user.locator("option:checked")).toHaveText(
    "dev@metrics-book.test",
  );
  await check(
    page.getByRole("columnheader", { name: "ms", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Clear", exact: true }).click();
  await check(page).toHaveURL(`${stack.baseURL}/admin/audit`);
}, 20_000);

it("shows a real service key and confirms its revocation", async () => {
  const publicKey = generateKeyPairSync("ed25519").publicKey.export({
    format: "jwk",
  });
  expect(
    (
      await context.request.post(
        "/api/v1/admin/service-accounts/screen_robot/keys",
        {
          headers: { origin: stack.baseURL },
          data: { ...publicKey, kid: "screen-key" },
        },
      )
    ).status(),
  ).toBe(201);
  const page = await context.newPage();
  await page.goto("/admin/service-accounts");
  const account = page.getByRole("region", {
    name: "Screen robot",
    exact: true,
  });
  await check(account.getByRole("rowheader")).toHaveCount(1);
  await shots(page, "admin-service-accounts");
  await account.getByRole("button", { name: /^Revoke / }).click();
  expect(
    (await context.request.get("/api/v1/admin/service-accounts")).status(),
  ).toBe(200);
  await account
    .getByRole("button", { name: "Revoke key", exact: true })
    .click();
  await check(account.getByText(/^No keys yet/)).toBeVisible();
}, 60_000);

it("lets a viewer open own connections and sign out everywhere", async () => {
  const viewer = await browser.newContext({
    baseURL: stack.baseURL,
    extraHTTPHeaders: { origin: stack.baseURL },
  });
  try {
    expect(
      (
        await viewer.request.post("/api/auth/dev/sign-in", {
          data: { email: "guest@example.com" },
        })
      ).status(),
    ).toBe(200);
    const page = await viewer.newPage();
    await page.goto("/settings/connections");
    await check(
      page.getByRole("heading", { name: "No connected apps yet" }),
    ).toBeVisible();
    await check(page.getByRole("alert")).toHaveCount(0);
    await page
      .getByRole("button", { name: "Sign out everywhere", exact: true })
      .click();
    await page
      .getByRole("button", { name: "Sign out everywhere", exact: true })
      .click();
    await check(page).toHaveURL(`${stack.baseURL}/sign-in`);
    expect((await viewer.request.get("/api/v1/me")).status()).toBe(401);
  } finally {
    await viewer.close();
  }
}, 20_000);

it("keeps audit decisions visible at 1280 and uses short stacks at 375", async () => {
  const pool = deadlinedPool(roleUrl("migrator"), 5000);
  try {
    const fixture = await pool.query<{ id: string; principal_id: string }>(
      "insert into audit_event (principal_kind, principal_id, via, request_id, action, resource_kind, resource_id, decision, rows, duration_ms) select 'person', id, 'cli', $1, 'audit_layout_fixture', 'dataset', $2, 'deny', 0, 9 from \"user\" where email = $3 returning id::text, principal_id",
      [
        crypto.randomUUID(),
        "very_long_resource_".repeat(10),
        "dev@metrics-book.test",
      ],
    );
    const event = fixture.rows[0];
    if (event === undefined) throw new Error("No audit fixture");
    const page = await context.newPage();
    await page.setViewportSize({ width: 1280, height: 800 });
    const response = page.waitForResponse(
      (answer) => new URL(answer.url()).pathname === "/api/v1/admin/audit",
    );
    await page.goto(
      `/admin/audit?principal=${encodeURIComponent(event.principal_id)}`,
    );
    expect(new URL((await response).url()).searchParams.get("limit")).toBe(
      "20",
    );
    const row = page
      .getByRole("row")
      .filter({ hasText: "audit layout fixture" });
    const decision = row.getByRole("cell", { name: "Denied", exact: true });
    await check(decision).toBeVisible();
    await check(
      row.getByRole("cell", { name: /dev@metrics-book.test/ }),
    ).toBeVisible();
    const table = await page
      .getByRole("table", { name: "Audit events" })
      .boundingBox();
    const cell = await decision.boundingBox();
    if (table === null || cell === null)
      throw new Error("No visible audit decision");
    expect(table.x + table.width).toBeLessThanOrEqual(1280);
    expect(cell.x + cell.width).toBeLessThanOrEqual(
      Math.min(1280, table.x + table.width),
    );
    await page.setViewportSize({ width: 375, height: 812 });
    const entry = page
      .getByRole("row")
      .filter({ hasText: "audit layout fixture" });
    await check(entry.getByText("Denied", { exact: true })).toBeVisible();
    await check(
      entry.getByText("dev@metrics-book.test", { exact: true }),
    ).toBeVisible();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(375);
    const card = await entry.evaluate((row) => {
      const frame = row.closest(".table-frame");
      const table = row.closest("table");
      const head = table?.querySelector("thead");
      const action = row.querySelector(".data-lead");
      const decision = row.querySelector('[data-label="Result"]');
      const rows = row.querySelector('[data-label="Rows"]');
      const duration = row.querySelector('[data-label="ms"]');
      if (
        !frame ||
        !table ||
        !head ||
        !action ||
        !decision ||
        !rows ||
        !duration
      )
        throw new Error("Incomplete audit entry");
      const title = action.getBoundingClientRect();
      const result = decision.getBoundingClientRect();
      return {
        scrolls: frame.scrollWidth > frame.clientWidth,
        display: getComputedStyle(table).display,
        headHidden: head.getBoundingClientRect().width <= 1,
        decisionBesideAction:
          title.right <= result.left &&
          title.top < result.bottom &&
          result.top < title.bottom,
        rowsLabel: getComputedStyle(rows, "::after").content,
        durationLabel: getComputedStyle(duration, "::after").content,
      };
    });
    expect(card).toMatchObject({
      scrolls: false,
      display: "block",
      headHidden: true,
      decisionBesideAction: true,
    });
    expect(card.rowsLabel).toMatch(/rows/i);
    expect(card.durationLabel).toContain("ms");
  } finally {
    await pool.end();
  }
}, 20_000);

it("confirms sign-out everywhere, ends the session and returns to sign-in", async () => {
  await context.grantPermissions(["clipboard-write"]);
  const page = await context.newPage();
  await page.goto("/settings/connections");
  await check(
    page.getByText(`${stack.baseURL}/api/mcp`, { exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Copy MCP URL", exact: true }).click();
  await check(
    page
      .getByRole("status", { name: "", exact: true })
      .filter({ hasText: "Copied" }),
  ).toBeVisible();
  await page.getByRole("tab", { name: "Command line", exact: true }).click();
  await check(
    page.getByText(`mb login --url ${stack.baseURL} --web`, { exact: true }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Sign out everywhere", exact: true })
    .click();
  await check(
    page.getByText(/Ends every browser session and disconnects every app/),
  ).toBeVisible();
  await page.getByRole("button", { name: "Cancel" }).click();
  expect((await context.request.get("/api/v1/me")).status()).toBe(200);
  await page
    .getByRole("button", { name: "Sign out everywhere", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Sign out everywhere", exact: true })
    .click();
  await check(page).toHaveURL(`${stack.baseURL}/sign-in`);
  expect((await context.request.get("/api/v1/me")).status()).toBe(401);
}, 20_000);
