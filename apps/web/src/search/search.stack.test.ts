// @vitest-environment node
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  chromium,
  expect as browserExpect,
  type Browser,
  type BrowserContext,
  type Page,
} from "@playwright/test";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  vi,
} from "vitest";
import { isObject } from "../../../api/src/semantic/parse";
import { startStack } from "../../scripts/check-ui-stack";
import {
  cerbosContainerId,
  removeDatabase,
  useOwnServer,
  roleUrl,
  startDatabase,
} from "../../../api/test/database";

const REPOSITORY = fileURLToPath(new URL("../../../../", import.meta.url));
vi.setConfig({ testTimeout: 15_000 });
let stack: Awaited<ReturnType<typeof startStack>> | undefined;
let browser: Browser | undefined;
let context: BrowserContext | undefined;
let page: Page;
let ownsServer = false;
beforeAll(async () => {
  if (process.env.DATABASE_URL || process.env.CERBOS_URL)
    throw new Error(
      "Search fault tests require this worktree's own containers",
    );
  useOwnServer("search");
  ownsServer = true;
  stack = await startStack(
    `${REPOSITORY}/apps/web/dist`,
    undefined,
    false,
    false,
    "check_ui",
    "project",
  );
  browser = await chromium.launch();
}, 180_000);
beforeEach(async () => {
  if (stack === undefined || browser === undefined)
    throw new Error("Search stack did not start");
  context = await browser.newContext({
    baseURL: stack.baseURL,
    storageState: stack.storageState,
  });
  page = await context.newPage();
});
afterEach(async () => {
  await context?.close();
});
afterAll(async () => {
  try {
    await browser?.close();
  } finally {
    try {
      await stack?.close();
    } finally {
      if (ownsServer) {
        try {
          removeDatabase();
        } finally {
          useOwnServer(undefined);
        }
      }
    }
  }
});

it("reuses the global project and anfra on its own fault server", () => {
  const seed: unknown = JSON.parse(process.env.MB_WEB_SEEDED_STACK ?? "null");
  if (!isObject(seed) || !stack) throw new Error("Missing global search seed");
  expect(stack.seed.project).toBe(seed.project);
  expect(stack.seed.anfraUrl).toBe(seed.anfraUrl);
});

it.each([5, 150])(
  "keeps the caret when inserting into a URL query at %s ms per key",
  async (delay) => {
    await page.goto("/search?q=net%20sales");
    const input = page.getByRole("searchbox", { name: "Search query" });
    await input.focus();
    await input.evaluate((element: HTMLInputElement) => {
      element.setSelectionRange(3, 3);
    });
    await input.pressSequentially("XYZ", { delay });
    await browserExpect(input).toHaveValue("netXYZ sales", { timeout: 30_000 });
    await browserExpect(page).toHaveURL(/q=netXYZ/);
  },
);

it("runs the search queryFn with Fields kinds against the real API", async () => {
  const response = page.waitForResponse(
    (answer) => new URL(answer.url()).pathname === "/api/v1/search",
  );
  await page.goto("/search?q=metric_name&type=field");
  const answer = await response;
  expect(answer.status()).toBe(200);
  expect(new URL(answer.url()).searchParams.get("kinds")).toBe(
    "dimension,column",
  );
});

function renameTestPerson(from: string, to: string) {
  execFileSync(
    "uv",
    [
      "run",
      "python",
      "-c",
      `import os, sys, psycopg
with psycopg.connect(os.environ["DATABASE_URL"]) as connection:
    connection.execute('update "user" set email = %s where email = %s', (sys.argv[2], sys.argv[1]))
`,
      from,
      to,
    ],
    {
      cwd: REPOSITORY,
      env: { ...process.env, DATABASE_URL: roleUrl("migrator") },
    },
  );
}

it("shows a real 403 immediately and sends only one request", async () => {
  await page.goto("/search");
  await page.waitForLoadState("networkidle");
  if (!stack || !browser) throw new Error("Search stack did not start");
  // Keep a direct admin while the subject loses admission.
  expect(
    (
      await page.request.post("/api/v1/admin/access/changes", {
        headers: { origin: stack.baseURL },
        data: {
          kind: "create",
          email: "anchor@example.com",
          provider: "dev",
          roles: ["admin"],
          attributes: {},
        },
      })
    ).status(),
  ).toBe(200);
  const anchor = await browser.newContext({ baseURL: stack.baseURL });
  try {
    expect(
      (
        await anchor.request.post("/api/auth/dev/sign-in", {
          headers: { origin: stack.baseURL },
          data: { email: "anchor@example.com" },
        })
      ).status(),
    ).toBe(200);
  } finally {
    await anchor.close();
  }
  renameTestPerson("dev@metrics-book.test", "removed@metrics-book.test");
  try {
    let calls = 0;
    page.on("request", (request) => {
      if (new URL(request.url()).pathname === "/api/v1/search") calls += 1;
    });
    const response = page.waitForResponse(
      (answer) => new URL(answer.url()).pathname === "/api/v1/search",
    );
    await page
      .getByRole("searchbox", { name: "Search query" })
      .fill("net sales");
    expect((await response).status()).toBe(403);
    await browserExpect(
      page
        .getByRole("heading", { name: "Search", exact: true })
        .locator("..")
        .getByRole("alert"),
    ).toBeVisible({
      timeout: 30_000,
    });
    expect(calls).toBe(1);
  } finally {
    renameTestPerson("removed@metrics-book.test", "dev@metrics-book.test");
  }
});

it("retries a routed 503 three times with the default delay before showing the error", async () => {
  await page.goto("/search");
  await page.waitForLoadState("networkidle");
  const cerbos = cerbosContainerId();
  expect(cerbos).toContain("_search_");
  execFileSync("docker", ["stop", "--timeout", "0", cerbos]);
  try {
    let calls = 0;
    let lastResponse = 0;
    const delays: number[] = [];
    const statuses: number[] = [];
    page.on("request", (request) => {
      if (new URL(request.url()).pathname !== "/api/v1/search") return;
      calls += 1;
      if (lastResponse !== 0) delays.push(Date.now() - lastResponse);
    });
    page.on("response", (response) => {
      if (new URL(response.url()).pathname === "/api/v1/search") {
        statuses.push(response.status());
        lastResponse = Date.now();
      }
    });
    await page
      .getByRole("searchbox", { name: "Search query" })
      .fill("net sales");
    await browserExpect(
      page
        .getByRole("heading", { name: "Search", exact: true })
        .locator("..")
        .getByRole("alert"),
    ).toBeVisible({
      timeout: 20_000,
    });
    expect(calls).toBe(4);
    expect(statuses).toEqual([503, 503, 503, 503]);
    expect(delays).toHaveLength(3);
    expect(delays[0]).toBeGreaterThanOrEqual(900);
    expect(delays[1]).toBeGreaterThanOrEqual(1800);
    expect(delays[2]).toBeGreaterThanOrEqual(3600);
  } finally {
    startDatabase();
  }
}, 120_000);
