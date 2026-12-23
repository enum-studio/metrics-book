import type * as shellNavigation from "../shell/nav";
import type { QueryClient } from "@tanstack/react-query";
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { chooseTheme, meQuery } from "../shell/theme";
import { TODAY, close, openAt } from "../pages/test-open";
import resourceMetadata from "../../../../stack/runner/src/metrics_book_runner/warehouses/resource_metadata.json";

// The warehouse that budgets bytes, named by the runner's own metadata: only
// warehouse code names warehouses (stack/tests/warehouse_names_security_test.py).
const bytes = Object.entries(resourceMetadata.warehouses).find(
  ([, metadata]) => metadata.unit === "bytes",
);
if (!bytes)
  throw new Error("No warehouse in resource_metadata.json budgets bytes");
const [name, bytesMetadata] = bytes;
const bytesWarehouse = name as keyof typeof resourceMetadata.warehouses;

vi.mock("../shell/nav", async (importOriginal) => ({
  ...(await importOriginal<typeof shellNavigation>()),
  SideNav: () => null,
}));

afterEach(() => {
  close();
  localStorage.removeItem("mb-demo-theme");
  chooseTheme("system");
  vi.restoreAllMocks();
});

const DEMO_PERSON = {
  kind: "anonymous",
  name: "Public demo",
  id: "anonymous",
  email: "",
  may_admin: false,
  access_version: "v1",
  theme: "system",
} as const;

it("shows a read-only demo profile, appearance and every settings destination", async () => {
  chooseTheme("light");
  localStorage.setItem("mb-demo-theme", "dark");
  await openAt("/settings", (client) => {
    client.setQueryData(meQuery.queryKey, DEMO_PERSON);
  });
  const main = document.querySelector("main");
  expect(main?.querySelector("h1")?.textContent).toBe("Settings");
  expect(main?.textContent).toContain("Read-only demo");
  expect(main?.textContent).toContain("Workspace admin");
  expect(main?.textContent).toContain("alex.morgan@example.com");
  expect(
    Array.from(main?.querySelectorAll("a") ?? []).map((link) =>
      link.getAttribute("href"),
    ),
  ).toEqual([
    "/settings/notifications",
    "/settings/alerts",
    "/settings/connections",
    "/settings/following",
    "/admin/access",
    "/admin/curation",
    "/admin/service-accounts",
    "/admin/connections",
    "/admin/audit",
    "/admin/ops",
    "/admin/warehouse-resources",
    "/settings/quality",
  ]);
  // Usage serves a signed-in admin only, so the demo leaves it out.
  expect(main?.querySelector("a[href='/admin/usage']")).toBeNull();
  // The demo serves no live facts, so its rows show the page names alone.
  expect(main?.querySelector(".settings-destination-fact")).toBeNull();
  expect(
    main?.querySelector("label input:checked")?.parentElement?.textContent,
  ).toBe("Dark");
  expect(document.documentElement.dataset.theme).toBe("dark");
  expect(document.documentElement.classList.contains("dark")).toBe(true);
  const light = Array.from(main?.querySelectorAll("label") ?? [])
    .find((label) => label.textContent === "Light")
    ?.querySelector("input");
  if (!light) throw new Error("Missing light appearance option");
  const network = vi.spyOn(globalThis, "fetch");
  act(() => {
    light.click();
  });
  expect(light.matches(":disabled")).toBe(true);
  expect(light.checked).toBe(false);
  expect(localStorage.getItem("mb-demo-theme")).toBe("dark");
  expect(document.documentElement.dataset.theme).toBe("dark");
  expect(network).not.toHaveBeenCalled();
});

it("uses the signed-in preference and links to existing account settings", async () => {
  chooseTheme("dark");
  localStorage.setItem("mb-demo-theme", "dark");
  await openAt("/settings");
  const main = document.querySelector("main");
  expect(
    Array.from(main?.querySelectorAll("a") ?? []).map((link) =>
      link.getAttribute("href"),
    ),
  ).toEqual([
    "/settings/notifications",
    "/settings/alerts",
    "/settings/connections",
    "/settings/following",
    "/settings/quality",
  ]);
  expect(
    [...(main?.querySelectorAll("section[aria-label] > h2") ?? [])].map(
      (heading) => heading.textContent,
    ),
  ).toContain("You");
  expect(main?.querySelector('input[name="demo-theme"]')).toBeNull();
  expect(document.documentElement.dataset.theme).toBe("light");
});

it.each([
  ["/settings/connections", "My connected apps", "Sign out everywhere"],
  ["/settings/notifications", "Notifications", "Time zone"],
  ["/settings/alerts", "Alert rules", "Net sales down"],
  ["/settings/following", "Following", "Gross margin rate"],
  ["/admin/access", "Access", "Sign-in rules"],
  ["/admin/curation?team=finance", "Teams", "Gross margin rate"],
  ["/admin/service-accounts", "Service accounts", "Warehouse checks"],
  ["/admin/connections", "Workspace apps", "Metrics Book CLI"],
  ["/admin/audit?decision=deny", "Audit", "Denied"],
  ["/admin/warehouse-resources", "Warehouse", "64 MiB"],
])("renders %s with read-only examples", async (path, title, copy) => {
  await import("./demo-screen");
  await openAt(path, (client) => {
    client.setQueryData(meQuery.queryKey, DEMO_PERSON);
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  const main = document.querySelector("main");
  expect(main?.querySelector("h1")?.textContent).toBe(title);
  expect(main?.textContent).toContain("Read-only demo");
  expect(main?.textContent).toContain(copy);
  expect(
    Array.from(
      main?.querySelectorAll('button:not(:disabled):not([role="tab"])') ?? [],
    )
      // A copy button puts text for an agent on the clipboard, a hint shows
      // what a heading means and a tab shows another part of the page; none
      // changes anything.
      .filter(
        (button) =>
          !/^(?:Copy|About )/u.test(button.getAttribute("aria-label") ?? ""),
      )
      .map((button) => button.textContent.trim())
      .filter(
        (label) =>
          !["Filters", "Filters (1 on)", "Apply filters", "Clear"].includes(
            label,
          ),
      ),
  ).toEqual([]);
  if (path === "/settings/alerts") {
    expect(main?.textContent).not.toContain("New alert");
  }
  if (path === "/settings/notifications") {
    expect(
      main?.querySelector("fieldset:disabled input")?.matches(":disabled"),
    ).toBe(true);
  }
});

it("says what is true on each settings page, in amber when it needs action", async () => {
  const { personalAlertsQuery } = await import("./personal-alert-data");
  const { notificationSettingsQuery } = await import("./notification-data");
  const { inboxQuery } = await import("../inbox/data");
  const { accountsQuery, auditQuery, connectionsQuery } =
    await import("../admin/data");
  const { resourcesQuery } = await import("./warehouse-data");
  const { followsQuery } = await import("../catalog/metric/ownership");
  const now = new Date(`${TODAY}T12:00:00Z`);
  const at = (minutes: number) =>
    new Date(now.getTime() + minutes * 60_000).toISOString();
  let cache: QueryClient | undefined;
  await openAt("/settings", (client) => {
    cache = client;
    client.setQueryData(meQuery.queryKey, {
      kind: "person",
      id: "admin",
      name: "Admin",
      email: "admin@example.com",
      may_admin: true,
      access_version: "v1",
      theme: "system",
    });
    client.setQueryData(notificationSettingsQuery.queryKey, {
      available_channels: ["inbox", "email"],
      channels: ["inbox", "email"],
      digest: "daily",
      digest_hour: 8,
      quiet_start: null,
      questions: [],
      quiet_end: null,
      rule_channels: {},
      rules: [],
      timezone: "Europe/Copenhagen",
    });
    const alert = (name: string, enabled: boolean) => ({
      channels: null,
      enabled,
      grain: "day" as const,
      id: crypto.randomUUID(),
      label: name,
      metric: "ecommerce_sales.total_net_sales_excl_vat",
      name,
      severity: "warning" as const,
      filters: [],
      by: null,
      max_messages: null,
      when: { above: 1 },
      last_checked_at: null,
      checking: false,
      check_failed: false,
      check_retries: false,
    });
    client.setQueryData(personalAlertsQuery.queryKey, {
      alerts: [
        alert("sales_up", true),
        alert("sales_down", true),
        alert("margin_down", true),
        alert("returns_up", false),
      ],
      teams: [],
      team_alerts: [],
    });
    const note = (rule: string, created_at: string) => ({
      kind: "alert" as const,
      change: null,
      created_at,
      follow_up: null,
      follow_up_type: null,
      group: {},
      id: crypto.randomUUID(),
      link: "/",
      link_target: { kind: "inbox" as const, key: {} },
      metric: "m",
      period: "2026-11-24",
      read_at: null,
      rule,
      severity: "warning" as const,
      team: null,
      value: null,
      withheld: false,
    });
    client.setQueryData(inboxQuery().queryKey, {
      next_cursor: "more",
      unread_count: 3,
      notifications: [
        note("sales_down", at(-60)),
        note("sales_down", at(-90)),
        note("shared_rule", at(-30)),
        note("margin_down", at(-3 * 24 * 60)),
        // A question event has no rule and never counts as fired.
        {
          kind: "question" as const,
          event: "asked" as const,
          id: crypto.randomUUID(),
          question_id: crypto.randomUUID(),
          title: "Why did it drop?",
          resource_label: "Net sales",
          withheld: false,
          link: "/questions/q1",
          link_target: { kind: "question", key: { id: "q1" } },
          created_at: at(-10),
          read_at: null,
        },
      ],
    });
    client.setQueryData(connectionsQuery(true).queryKey, {
      connections: [
        {
          client: { id: "mb", name: "Metrics Book CLI" },
          created_at: at(-18),
          expires_at: at(42),
          id: "c1",
          kind: "cli",
          last_used_at: at(-1),
          person: { email: "admin@example.com", id: "admin" },
          revoke: "/",
          scopes: ["metrics:read", "access:write"],
        },
      ],
      service_account_credentials: [],
      truncated: false,
    });
    client.setQueryData(followsQuery.queryKey, { metrics: ["a", "b", "c"] });
    client.setQueryData(accountsQuery.queryKey, {
      service_accounts: [
        {
          name: "warehouse_checks",
          owner: "data",
          roles: [],
          max_key_age_days: 90,
          keys: [
            {
              age_days: 30,
              fingerprint: "f",
              id: "k1",
              kind: "api_key",
              last_used_at: null,
              rotation_due_days: 60,
            },
          ],
        },
      ],
    });
    client.setQueryData(auditQuery({}).queryKey, {
      events: [{ at: at(-12) }],
      next_cursor: null,
    } as never);
    client.setQueryData(resourcesQuery.queryKey, {
      configured: true,
      revision: "r1",
      unit: "bytes",
      warehouse: bytesWarehouse,
      usage: { overall: 850, profiling: 0 },
      policy: {
        overall_daily_limit: 1000,
        profile_daily_limit: 100,
        profile_max_bytes: 1,
        profile_memory_mib: 1,
        profile_threads: 1,
        profile_timeout_seconds: 1,
        soft_percent: 80,
      },
    });
    client.setQueryData(["ops", "doctor"], {
      as_of: at(0),
      git_sha: "abc",
      items: [],
      next_cursor: null,
      checks: [
        {
          code: "a",
          evidence: "measured",
          field: "f",
          passed: true,
          rule: "r",
          suggestion: "s",
          value: 1,
        },
        {
          code: "b",
          evidence: "measured",
          field: "f",
          passed: true,
          rule: "r",
          suggestion: "s",
          value: 1,
        },
      ],
    });
  });
  const rows: Record<string, Element | null> = {};
  for (const link of document.querySelectorAll("main a.settings-destination")) {
    const label =
      link.querySelector(".settings-destination-label")?.textContent ?? "";
    rows[label] = link.querySelector(".settings-destination-fact");
  }
  expect(rows.Notifications?.textContent).toBe(
    "Inbox and Email. Daily digest at 08:00.",
  );
  expect(rows["Alert rules"]?.textContent).toBe(
    "4 rules. 1 paused. 1 fired today.",
  );
  expect(rows["My connected apps"]?.textContent).toBe(
    "1 app connected. Write grant ends in 42 minutes.",
  );
  expect(
    rows["My connected apps"]?.classList.contains("settings-destination-warn"),
  ).toBe(true);
  expect(rows["My connected apps"]?.querySelector("svg")).not.toBeNull();
  expect(rows.Following?.textContent).toBe("3 metrics followed.");
  expect(rows["Service accounts"]?.textContent).toBe("1 account.");
  expect(
    rows["Service accounts"]?.classList.contains("settings-destination-warn"),
  ).toBe(false);
  expect(rows.Ops?.textContent).toBe("All 2 health checks pass.");
  expect(rows.Audit?.textContent).toBe("Latest event 12 min ago.");
  expect(rows.Warehouse?.textContent).toBe(
    `${bytesMetadata.name}. 85% of today's budget used.`,
  );
  expect(rows.Warehouse?.classList.contains("settings-destination-warn")).toBe(
    true,
  );
  // A page whose fact has not loaded shows its name alone.
  expect(rows.Access).toBeNull();
  expect(
    document.querySelector("main .settings-destination-icon")?.tagName,
  ).toBe("svg");
  // Checks that only wait for a new version are named as that, until one of
  // them, or any other, is a fault.
  const ops = async (status: string) => {
    await act(async () => {
      cache?.setQueryData(["ops", "doctor"], {
        as_of: at(0),
        git_sha: "abc",
        items: [
          {
            kind: "version_setup",
            name: "abc",
            values: { status, since: at(-2), checks: "catalog" },
          },
        ],
        next_cursor: null,
        checks: [
          {
            code: "catalog",
            evidence: "missing",
            field: "catalog",
            passed: false,
            rule: "r",
            suggestion: "s",
            value: null,
          },
        ],
      });
      // The query cache tells its readers on the next timer turn.
      await new Promise((done) => setTimeout(done));
    });
    return document.querySelector(
      'main a[href^="/admin/ops"] .settings-destination-fact',
    )?.textContent;
  };
  expect(await ops("running")).toBe("A new version is being set up.");
  expect(await ops("failed")).toBe("1 check failing.");
});

it("warns while a grant that changes AI spending limits is live", async () => {
  const { connectionsQuery } = await import("../admin/data");
  await openAt("/settings", (client) => {
    client.setQueryData(meQuery.queryKey, {
      kind: "person",
      id: "admin",
      name: "Admin",
      email: "admin@example.com",
      may_admin: true,
      access_version: "v1",
      theme: "system",
    });
    client.setQueryData(connectionsQuery(true).queryKey, {
      connections: [
        {
          client: { id: "mb", name: "Metrics Book CLI" },
          created_at: new Date(Date.now() - 60_000).toISOString(),
          expires_at: new Date(Date.now() + 42 * 60_000).toISOString(),
          id: "c1",
          kind: "cli",
          last_used_at: new Date().toISOString(),
          person: { email: "admin@example.com", id: "admin" },
          revoke: "/",
          scopes: ["metrics:read", "limits:write"],
        },
      ],
      service_account_credentials: [],
      truncated: false,
    });
  });
  const row = [
    ...document.querySelectorAll("main a.settings-destination"),
  ].find((link) => link.getAttribute("href") === "/settings/connections");
  expect(row?.textContent).toContain("Write grant ends in");
});
