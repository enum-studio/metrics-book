import { QueryClient } from "@tanstack/react-query";
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "../api/client";
import type { Metric } from "../catalog/values/queries";
import { metricQuery } from "../catalog/values/queries";
import { alertNotificationsQuery, inboxQuery } from "../inbox/data";
import { followUpQuery } from "../inbox/follow-up";
import { close, openAt } from "../pages/test-open";
import { useDialogs } from "../shell/dialog-test";
import type * as shellNavigation from "../shell/nav";
import { meQuery } from "../shell/theme";
import {
  alertPreviewQuery,
  savedPreviewInput,
  type AlertPreview,
} from "./alert-preview-data";
import { inPeriod, namedPeriod } from "./alert-words";
import {
  notificationSettingsQuery,
  type NotificationSettings,
} from "./notification-data";
import type * as personalAlertData from "./personal-alert-data";
import {
  createPersonalAlert,
  personalAlertsQuery,
  removePersonalAlert,
  type PersonalAlert,
} from "./personal-alert-data";
import type { Alerts } from "./team-alert-data";

vi.mock("./personal-alert-data", async (importOriginal) => {
  const real = await importOriginal<typeof personalAlertData>();
  return {
    ...real,
    createPersonalAlert: vi.fn(),
    removePersonalAlert: vi.fn(),
  };
});
// The app's client has no host, and a request needs one before any answer
// below can see it.
type Client = typeof import("../api/client");
vi.mock("../api/client", async (original) => {
  const module = await original<Client>();
  return {
    ...module,
    api: module.createApi({
      baseUrl: "http://api.test",
      fetch: (request) => globalThis.fetch(request),
    }),
  };
});
vi.mock("../shell/nav", async (importOriginal) => ({
  ...(await importOriginal<typeof shellNavigation>()),
  SideNav: () => null,
}));

const COUNTRY = "orders.country";
const SETTINGS: NotificationSettings = {
  channels: ["inbox"],
  available_channels: ["inbox", "email"],
  timezone: "UTC",
  digest: "off",
  digest_hour: 9,
  quiet_start: null,
  quiet_end: null,
  rule_channels: {},
  questions: [],
  rules: [
    {
      name: "sales_down",
      metric: "shop.sales",
      severity: "warning",
      grain: "week",
      when: { change: "-10%", against: "prior_period" },
    },
  ],
};
const METRIC = {
  name: "sales",
  label: "Net sales",
  dataset: "shop",
  format: "#,##0",
  tags: [],
  from_template: null,
  split_by: [COUNTRY],
  values: { date: "shop.date", breakdowns: { country: COUNTRY } },
} as unknown as Metric;
const MINE: PersonalAlert = {
  id: "f8d086cf-6889-4a32-8ff9-618e05407b5a",
  name: "personal_f8d086cf68894a328ff9618e05407b5a",
  label: "Sales too high in a country",
  metric: "shop.sales",
  when: { above: 100 },
  grain: "month",
  severity: "warning",
  filters: [],
  by: COUNTRY,
  max_messages: null,
  enabled: true,
  channels: ["inbox", "email"],
  last_checked_at: "2026-12-01T08:12:00.000Z",
  checking: false,
  check_failed: false,
  check_retries: false,
};
const TEAM: Alerts["teams"][number] = {
  role: "finance",
  member_count: 4,
  declared: true,
  editors: [{ id: "viewer", name: "Viewer" }],
  can_edit: true,
};
const TEAM_ALERT: Alerts["team_alerts"][number] = {
  id: "8b3a4f8e-50c4-4e51-9df1-3c3b0f5d1a20",
  name: "team_rule",
  team: "finance",
  label: "Sales under 50",
  metric: "shop.sales",
  when: { below: 50 },
  grain: "week",
  severity: "warning",
  filters: [{ field: COUNTRY, values: ["DK"] }],
  by: null,
  max_messages: null,
  enabled: true,
  revision: "current-revision",
  muted: false,
  can_edit: true,
  created_by: { id: "viewer", name: "Viewer" },
  latest_change: null,
  last_fired_at: null,
  recipient_count: 4,
  withheld: false,
  last_checked_at: null,
  checking: false,
  check_failed: false,
  check_retries: false,
};

const period = (month: number, over: number, value: string | null) => ({
  start: `2026-${String(month).padStart(2, "0")}-01`,
  end: `2026-${String(month).padStart(2, "0")}-28`,
  value,
  compared: null,
  values: 3,
  over,
  fired: over > 0,
});
/** Three countries in November, two of them over 100. */
const SPLIT_PREVIEW = {
  rule: {
    kind: "personal",
    name: MINE.name,
    label: MINE.label,
    metric: MINE.metric,
    when: MINE.when,
    grain: "month",
    severity: "warning",
    filters: [],
    by: COUNTRY,
  },
  format: "#,##0",
  masked: false,
  periods: [period(9, 0, null), period(10, 1, null), period(11, 2, null)],
  latest: {
    start: "2026-11-01",
    end: "2026-11-30",
    groups: [
      {
        by: { [COUNTRY]: "DK" },
        value: "140",
        compared: null,
        change: null,
        triggered: true,
      },
      {
        by: { [COUNTRY]: "SE" },
        value: "120",
        compared: null,
        change: null,
        triggered: true,
      },
      {
        by: { [COUNTRY]: "NO" },
        value: "60",
        compared: null,
        change: null,
        triggered: false,
      },
    ],
    groups_total: 3,
    notification_items: 2,
  },
  fired_periods: 2,
  message: null,
} as unknown as AlertPreview;

useDialogs();
beforeEach(() => {
  vi.spyOn(window, "scrollTo").mockImplementation(() => undefined);
});
afterEach(() => {
  close();
  vi.restoreAllMocks();
});

function seed(
  client: QueryClient,
  alerts: Alerts = { alerts: [MINE], teams: [], team_alerts: [] },
) {
  client.setQueryData(notificationSettingsQuery.queryKey, SETTINGS);
  client.setQueryData(personalAlertsQuery.queryKey, structuredClone(alerts));
  client.setQueryData(metricQuery("shop.sales").queryKey, METRIC);
  client.setQueryData(
    alertPreviewQuery(savedPreviewInput({ kind: "personal", id: MINE.id }))
      .queryKey,
    SPLIT_PREVIEW,
  );
  client.setQueryData(inboxQuery().queryKey, {
    notifications: [],
    next_cursor: null,
    unread_count: 0,
  });
  const latest = SPLIT_PREVIEW.periods.at(-1);
  client.setQueryData(
    alertNotificationsQuery(MINE.name, latest?.start ?? "").queryKey,
    { notifications: [], undelivered: [] },
  );
}
const main = () => document.querySelector("main");
function button(name: string) {
  const found = Array.from(document.querySelectorAll("button")).find(
    (each) =>
      each.textContent.trim() === name ||
      each.getAttribute("aria-label") === name,
  );
  if (!found) throw new Error(`Missing button ${name}`);
  return found;
}
async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}
function type(input: HTMLInputElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
// A test that fails before its done() must not leave its answers in place
// for the next one.
const answers: Parameters<typeof api.eject>[0][] = [];
afterEach(() => {
  for (const middleware of answers.splice(0)) api.eject(middleware);
});
/**
 * Answers the requests the test names, and keeps every request. One it does
 * not answer stays in flight, so a refetch leaves the seeded data on screen.
 */
function answering(answer: (request: Request) => Response | undefined) {
  const requests: Request[] = [];
  const middleware = {
    onRequest: ({ request }: { request: Request }) => {
      requests.push(request.clone());
      return answer(request) ?? new Promise<Response>(() => undefined);
    },
  };
  api.use(middleware);
  answers.push(middleware);
  return {
    requests,
    done: () => {
      api.eject(middleware);
    },
  };
}

it("shows the public demo's example rules in sentences, with nothing to save", async () => {
  await import("./demo-screen");
  const fetch = vi.spyOn(globalThis, "fetch");
  await openAt("/settings/alerts", (client) => {
    client.setQueryData(meQuery.queryKey, {
      kind: "anonymous",
      id: "anonymous",
      name: "Public demo",
      email: "",
      may_admin: false,
      access_version: "v1",
      theme: "system",
    });
  });
  const text = main()?.textContent ?? "";
  expect(text).toContain("Weekly orders drop");
  expect(text).toContain("Example shared rules");
  expect(text).not.toContain("personal_e932");
  expect(text).not.toContain("New alert");
  expect(
    main()?.querySelector('a[href="/settings/notifications"]'),
  ).not.toBeNull();
  // The demo reads only the metrics its sentences name: no preview of a
  // number, and no write.
  const asked = fetch.mock.calls.map(([input]) =>
    input instanceof Request
      ? `${input.method} ${new URL(input.url).pathname}`
      : String(input),
  );
  expect(
    asked.filter((call) => !/^GET \/api\/v1\/metrics\/[^/]+$/u.test(call)),
  ).toEqual([]);
});

it("lists each alert with its sentence, latest number and how many are over", async () => {
  await openAt("/settings/alerts", (client) => {
    seed(client);
  });
  const text = main()?.textContent ?? "";
  expect(text).toContain("1 over the limit");
  expect(text).toContain("Made by you");
  expect(text).toContain("Net sales above 100 in a month, for each country");
  // Two of the three countries are over in the latest month, said in red.
  const figure = main()?.querySelector(".alert-figure p");
  expect(figure?.textContent).toBe("2 countries");
  expect(figure?.className).toContain("text-worse");
  expect(main()?.querySelector(".alert-figure")?.textContent).toContain(
    "over 100 in November",
  );
  expect(text).toContain("From your company");
  expect(text).toContain("Net sales down 10% on the week before");
  // A screen carries no file names and nothing to hand an agent.
  expect(text).not.toContain(".yml");
  expect(text).not.toContain("personal_f8d0");
});

it("hides the numbers of a rule the reader may not see", async () => {
  await openAt("/settings/alerts", (client) => {
    seed(client);
    client.setQueryData(
      alertPreviewQuery(savedPreviewInput({ kind: "personal", id: MINE.id }))
        .queryKey,
      { ...SPLIT_PREVIEW, masked: true },
    );
  });
  expect(main()?.textContent).toContain("The numbers are hidden from you");
  expect(main()?.textContent).not.toContain("over the limit");
  expect(main()?.querySelector(".text-worse")).toBeNull();
});

it("opens an alert with each country past the limit and lists only its follow-up", async () => {
  const follow = "0d6f3a52-0000-4000-8000-000000000001";
  await openAt("/settings/alerts", (client) => {
    seed(client);
    client.setQueryData(meQuery.queryKey, {
      kind: "person",
      id: "viewer",
      name: "Vera Viewer",
      email: "viewer@example.test",
      may_admin: false,
      access_version: "v1",
      theme: "system",
    });
    client.setQueryData(
      alertNotificationsQuery(MINE.name, "2026-11-01").queryKey,
      {
        undelivered: [
          {
            channel: "slack" as const,
            reason: "network",
            message: "Nothing confirmed that the message arrived.",
            uncertain: true,
          },
        ],
        notifications: [
          {
            kind: "alert",
            id: "4f0b9a52-0000-4000-8000-000000000002",
            rule: MINE.name,
            team: null,
            severity: "warning",
            metric: MINE.metric,
            period: "2026-11-01",
            group: { [COUNTRY]: "DK" },
            value: "140",
            change: null,
            withheld: false,
            link: null,
            link_target: { kind: "inbox", key: {} },
            follow_up: follow,
            follow_up_type: "metric_follow_up",
            follow_up_action: { name: "explain", label: "Mark handled" },
            created_at: "2026-12-01T06:00:00Z",
            read_at: null,
          },
        ],
      },
    );
    client.setQueryData(followUpQuery("metric_follow_up", follow).queryKey, {
      records: [
        {
          fields: { status: "open", assignee: "viewer" },
          hidden: false,
        },
      ],
    } as unknown as Awaited<
      ReturnType<NonNullable<ReturnType<typeof followUpQuery>["queryFn"]>>
    >);
  });
  act(() => {
    button(MINE.label).click();
  });
  const sheet = document.querySelector("dialog[open]");
  expect(sheet?.textContent).toContain("2 countries are over 100 now");
  expect(sheet?.textContent).toContain("November. 0 handled, 1 to go");
  // Both countries have a bar, so the sheet does not list them again: only
  // the follow-up the bars cannot show.
  expect(sheet?.querySelector('[aria-label="Over the limit"]')).toBeNull();
  const rows = Array.from(
    sheet?.querySelectorAll('[aria-label="Follow-ups"] li') ?? [],
  );
  expect(
    rows.map((row) => row.querySelector(".font-semibold")?.textContent),
  ).toEqual(["DK"]);
  expect(rows[0]?.textContent).toContain("Mark handled");
  expect(
    sheet?.querySelector('a[href="/catalog/metrics/shop/sales"]'),
  ).not.toBeNull();
  expect(sheet?.textContent).toContain("Edit alert");
  expect(document.querySelector("[data-undelivered]")?.textContent).toBe(
    "Slack: not confirmed. Nothing confirmed that the message arrived.",
  );
});

/** Answers the list with `alerts`, and a reset with what `reset` says. */
const resetting = (alerts: () => Alerts, reset: () => Response) =>
  answering((request) => {
    const { pathname } = new URL(request.url);
    if (pathname.endsWith("/reset")) return reset();
    return pathname === "/api/v1/me/alerts"
      ? Response.json(alerts())
      : undefined;
  });
const openSheet = () => document.querySelector("dialog[open]");

it("resets an opened alert after one question, and says while it is checked", async () => {
  let alert = MINE;
  const traffic = resetting(
    () => ({ alerts: [alert], teams: [], team_alerts: [] }),
    () => {
      alert = { ...MINE, checking: true };
      return Response.json({
        applied: true,
        reset: true,
        id: MINE.id,
        period: "2026-11-01",
      });
    },
  );
  await openAt("/settings/alerts", (client) => {
    seed(client);
    // The harness reads nothing by itself; these would be read again.
    for (const queryKey of [personalAlertsQuery.queryKey, ["alert-preview"]])
      client.setQueryDefaults(queryKey, { enabled: true });
  });
  act(() => {
    button(MINE.label).click();
  });
  expect(openSheet()?.textContent).toMatch(
    /Checked 1 Dec, \d\d:12\. Checked again after each data refresh\./u,
  );
  const writes = () =>
    traffic.requests
      .filter((request) => request.method === "POST")
      .map((request) => new URL(request.url).pathname)
      .filter((path) => path.endsWith("/reset"));
  act(() => {
    button("Reset").click();
  });
  expect(openSheet()?.textContent).toContain(
    "You are told again if the alert still fires for the latest period. Its entries leave your inbox first.",
  );
  expect(writes()).toEqual([]);
  const previews = () =>
    traffic.requests.filter((request) => request.url.includes("preview"))
      .length;
  const previewed = previews();
  act(() => {
    button("Reset alert").click();
  });
  await vi.waitFor(() => {
    expect(openSheet()?.textContent).toContain("Checking now");
  });
  expect(writes()).toEqual([`/api/v1/me/alerts/${MINE.id}/reset`]);
  expect(button("Reset").disabled).toBe(true);
  // A reset changes no number, so the numbers on screen stay as they are.
  expect(previews()).toBe(previewed);
  traffic.done();
});

it("says that the last check failed, and to press Reset only where that works", async () => {
  const failed = { checking: false, check_failed: true };
  const again = "Press Reset to try again, or wait for the next data refresh.";
  const wait = "The last check failed. Wait for the next data refresh.";
  const retried = "The last check failed. It is tried again in a few minutes.";
  const waiting = { ...failed, check_retries: true };
  for (const [alerts, text] of [
    [{ alerts: [{ ...MINE, ...failed }] }, again],
    [{ alerts: [{ ...MINE, ...waiting }] }, retried],
    [
      { team_alerts: [{ ...TEAM_ALERT, ...waiting, can_edit: false }] },
      retried,
    ],
    [{ alerts: [{ ...MINE, ...failed, enabled: false }] }, wait],
    [{ team_alerts: [{ ...TEAM_ALERT, ...failed, can_edit: true }] }, again],
    [{ team_alerts: [{ ...TEAM_ALERT, ...failed, can_edit: false }] }, wait],
  ] as [Partial<Alerts>, string][]) {
    await openAt("/settings/alerts", (client) => {
      seed(client, {
        alerts: [],
        teams: [TEAM],
        team_alerts: [],
        ...alerts,
      });
    });
    act(() => {
      button(
        alerts.alerts ? MINE.label : (TEAM_ALERT.label ?? "Missing"),
      ).click();
    });
    expect(openSheet()?.textContent).toContain("The last check failed.");
    expect(openSheet()?.textContent).toContain(text);
    expect(openSheet()?.textContent).not.toMatch(/Checked|Checking/u);
    // A check that waits for another try can be replaced by one that starts now.
    if (alerts.alerts?.[0]?.enabled)
      expect(button("Reset").disabled).toBe(false);
    close();
  }
});

it("reads a checked alert again until its check ends, then the inbox, and gives up after two minutes", async () => {
  let alert = { ...MINE, checking: true };
  const traffic = answering((request) =>
    new URL(request.url).pathname === "/api/v1/me/alerts"
      ? Response.json({ alerts: [alert], teams: [], team_alerts: [] })
      : undefined,
  );
  const asked = (path: string) =>
    traffic.requests.filter((request) => new URL(request.url).pathname === path)
      .length;
  const reads = () => asked("/api/v1/me/alerts");
  const inbox = () => asked("/api/v1/me/notifications");
  const pass = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  const open = async () => {
    await openAt("/settings/alerts", (client) => {
      seed(client, { alerts: [alert], teams: [], team_alerts: [] });
      for (const queryKey of [personalAlertsQuery.queryKey, ["notifications"]])
        client.setQueryDefaults(queryKey, { enabled: true });
    });
    vi.useFakeTimers({
      toFake: [
        "Date",
        "setTimeout",
        "clearTimeout",
        "setInterval",
        "clearInterval",
      ],
    });
    act(() => {
      button(MINE.label).click();
    });
  };
  await open();
  expect(openSheet()?.textContent).toContain("Checking now");
  await pass(8_500);
  expect(reads()).toBe(2);
  const before = inbox();
  alert = { ...MINE, checking: false };
  await pass(4_000);
  expect(openSheet()?.textContent).toContain("Checked 1 Dec");
  expect(inbox()).toBeGreaterThan(before);
  const ended = reads();
  await pass(60_000);
  expect(reads()).toBe(ended);
  close();

  alert = { ...MINE, checking: true };
  await open();
  await pass(121_000);
  expect(openSheet()?.textContent).toContain(
    "The check is taking longer than usual.",
  );
  expect(openSheet()?.textContent).not.toContain("Checking now");
  const given = reads();
  expect(given).toBeGreaterThan(ended + 20);
  await pass(60_000);
  expect(reads()).toBe(given);
  traffic.done();
});

it("reads an alert again while its failed check waits for another try, then the inbox", async () => {
  let alert = { ...MINE, check_failed: true, check_retries: true };
  const traffic = answering((request) =>
    new URL(request.url).pathname === "/api/v1/me/alerts"
      ? Response.json({ alerts: [alert], teams: [], team_alerts: [] })
      : undefined,
  );
  const asked = (path: string) =>
    traffic.requests.filter((request) => new URL(request.url).pathname === path)
      .length;
  await openAt("/settings/alerts", (client) => {
    seed(client, { alerts: [alert], teams: [], team_alerts: [] });
    for (const queryKey of [personalAlertsQuery.queryKey, ["notifications"]])
      client.setQueryDefaults(queryKey, { enabled: true });
  });
  vi.useFakeTimers({
    toFake: [
      "Date",
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
    ],
  });
  act(() => {
    button(MINE.label).click();
  });
  expect(openSheet()?.textContent).toContain(
    "The last check failed. It is tried again in a few minutes.",
  );
  const pass = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  await pass(20_000);
  expect(asked("/api/v1/me/alerts")).toBe(0);
  const before = asked("/api/v1/me/notifications");
  alert = { ...MINE, check_failed: false, check_retries: false };
  await pass(15_000);
  expect(asked("/api/v1/me/alerts")).toBe(1);
  expect(openSheet()?.textContent).toContain("Checked 1 Dec");
  expect(asked("/api/v1/me/notifications")).toBeGreaterThan(before);
  await pass(60_000);
  expect(asked("/api/v1/me/alerts")).toBe(1);
  traffic.done();
});

it("offers a reset of a team's alert to its editors only, and shows a refusal", async () => {
  const team = { ...TEAM_ALERT, filters: [] };
  for (const can_edit of [false, true]) {
    const alerts: Alerts = {
      alerts: [],
      teams: [TEAM],
      team_alerts: [{ ...team, can_edit }],
    };
    const traffic = resetting(
      () => alerts,
      () =>
        Response.json(
          {
            error: "alerts.being_sent",
            message: "A message of this alert is being sent right now.",
          },
          { status: 409 },
        ),
    );
    await openAt("/settings/alerts", (client) => {
      seed(client, alerts);
    });
    act(() => {
      button(TEAM_ALERT.label ?? "").click();
    });
    expect(openSheet()?.textContent).toContain(
      "Checked after each data refresh.",
    );
    if (can_edit) {
      act(() => {
        button("Reset").click();
      });
      expect(openSheet()?.textContent).toContain(
        "Everyone who gets this alert is told again if the alert still fires for the latest period. Its entries leave their inboxes first.",
      );
      act(() => {
        button("Reset alert").click();
      });
      await vi.waitFor(() => {
        expect(openSheet()?.textContent).toContain(
          "A message of this alert is being sent right now.",
        );
      });
    } else expect(openSheet()?.textContent).not.toContain("Reset");
    traffic.done();
    close();
  }
});

it("offers no reset and no check time on a project's alert or a paused one", async () => {
  await openAt("/settings/alerts", (client) => {
    seed(client, {
      alerts: [{ ...MINE, enabled: false }],
      teams: [],
      team_alerts: [],
    });
  });
  for (const name of [MINE.label, "Sales down"]) {
    act(() => {
      button(name).click();
    });
    expect(openSheet()?.textContent).toContain("See the numbers");
    expect(openSheet()?.textContent).not.toMatch(/Reset|Checked|Checking/u);
    act(() => {
      button("Close").click();
    });
  }
});

it("reads a linked alert's notifications by its rule and period, every page", async () => {
  const cursor = "4f0b9a52-0000-4000-8000-000000000009";
  const traffic = answering((request) => {
    const url = new URL(request.url);
    if (url.pathname !== "/api/v1/me/notifications") return undefined;
    return Response.json({
      notifications: [],
      next_cursor: url.searchParams.has("cursor") ? null : cursor,
      unread_count: 0,
    });
  });
  await openAt("/settings/alerts", (client) => {
    seed(client);
    client.removeQueries({ queryKey: ["notifications", "alert"] });
  });
  act(() => {
    button(MINE.label).click();
  });
  const asked = () =>
    traffic.requests
      .map((request) => new URL(request.url).searchParams)
      .filter((params) => params.has("rule"))
      .map((params) => Object.fromEntries(params));
  await vi.waitFor(() => {
    expect(asked()).toEqual([
      { rule: MINE.name, period: "2026-11-01" },
      { rule: MINE.name, period: "2026-11-01", cursor },
    ]);
  });
  traffic.done();
});

it("shows only what the newest wording of an alert failed to deliver", async () => {
  const entry = (message: string | null) => ({
    rule: MINE.name,
    period: "2026-11-01",
    ids: [],
    unread: 0,
    ...(message && {
      undelivered: [
        { channel: "slack", reason: "expired", message, uncertain: false },
      ],
    }),
  });
  for (const [newest, shown] of [
    ["The newest failed.", ["Slack: not delivered. The newest failed."]],
    [null, []],
  ] as const) {
    const traffic = answering((request) =>
      new URL(request.url).pathname === "/api/v1/me/notifications"
        ? Response.json({
            notifications: [],
            messages: [entry(newest), entry("An older one failed.")],
            next_cursor: null,
            unread_count: 0,
          })
        : undefined,
    );
    const client = new QueryClient();
    const { undelivered } = await client.query(
      alertNotificationsQuery(MINE.name, "2026-11-01"),
    );
    expect(
      undelivered.map(({ message }) => `Slack: not delivered. ${message}`),
    ).toEqual(shown);
    traffic.done();
  }
});

it("says that a linked alert's follow-ups could not be read", async () => {
  const traffic = answering((request) =>
    new URL(request.url).pathname === "/api/v1/me/notifications"
      ? Response.json(
          { error: "unavailable", message: "The inbox cannot be read now." },
          { status: 503 },
        )
      : undefined,
  );
  await openAt("/settings/alerts", (client) => {
    seed(client);
    client.removeQueries({ queryKey: ["notifications", "alert"] });
    // The harness retries a failed read for seconds before it shows.
    client.setQueryDefaults(["notifications", "alert"], { retry: false });
  });
  act(() => {
    button(MINE.label).click();
  });
  await vi.waitFor(() => {
    expect(document.querySelector("dialog[open]")?.textContent).toContain(
      "The inbox cannot be read now.",
    );
  });
  traffic.done();
});

it("opens the alert a notification links to, on the period it was sent for", async () => {
  const at = {
    ...savedPreviewInput({ kind: "personal", id: MINE.id }),
    period: "2026-11-01",
  };
  await openAt(
    `/settings/alerts?alert=${MINE.name}&period=2026-11-01`,
    (client) => {
      seed(client);
      client.setQueryData(alertPreviewQuery(at).queryKey, SPLIT_PREVIEW);
    },
  );
  const sheet = document.querySelector("dialog[open]");
  expect(sheet?.textContent).toContain(MINE.label);
  // The period it was sent for, not now.
  expect(sheet?.textContent).toContain("2 countries were over 100");
  expect(sheet?.textContent).not.toContain("over 100 now");
});

it("names an old week a notification links to by its date, not as last week", async () => {
  const at = {
    ...savedPreviewInput({ kind: "personal", id: MINE.id }),
    period: "2026-11-02",
  };
  await openAt(
    `/settings/alerts?alert=${MINE.name}&period=2026-11-02`,
    (client) => {
      seed(client, {
        alerts: [{ ...MINE, grain: "week" }],
        teams: [],
        team_alerts: [],
      });
      client.setQueryData(alertPreviewQuery(at).queryKey, {
        ...SPLIT_PREVIEW,
        rule: { ...SPLIT_PREVIEW.rule, grain: "week" },
        periods: [
          { ...period(11, 2, null), start: "2026-11-02", end: "2026-11-09" },
        ],
      });
    },
  );
  const sheet = document.querySelector("dialog[open]");
  expect(sheet?.textContent).toContain("2 countries were over 100");
  expect(sheet?.textContent).toContain("in the week of 2 Nov");
  expect(sheet?.textContent).not.toContain("last week");
  // A day is "on" its date, with the year once it is another one.
  expect(
    inPeriod(namedPeriod("day", "2026-11-02", true, new Date("2027-01-05"))),
  ).toBe("on 2 Nov 2026");
});

it("opens a linked alert on its latest period when the day in the address is none", async () => {
  await openAt(
    `/settings/alerts?alert=${MINE.name}&period=2026-02-30`,
    (client) => {
      seed(client);
    },
  );
  // The router keeps what a search parser leaves out, so the day must be
  // dropped, not merely skipped, or the sheet asks the api for it.
  expect(document.querySelector("dialog[open]")?.textContent).toContain(
    "2 countries are over 100 now",
  );
});

it("says so when a link names a period the alert does not check", async () => {
  const traffic = answering((request) =>
    new URL(request.url).pathname === "/api/v1/alerts/preview"
      ? Response.json(
          {
            error: "alerts.invalid_period",
            message: "Name the first day of a complete period of this alert.",
          },
          { status: 400 },
        )
      : undefined,
  );
  await openAt(
    `/settings/alerts?alert=${MINE.name}&period=2026-09-30`,
    (client) => {
      seed(client);
    },
  );
  await vi.waitFor(() => {
    expect(document.querySelector("dialog[open]")?.textContent).toContain(
      "This link names a period the alert does not check.",
    );
  });
  traffic.done();
  expect(document.querySelector("dialog[open]")?.textContent).not.toContain(
    "not available to you",
  );
});

it("opens the plain list for an alert the reader does not have, saying nothing", async () => {
  await openAt(
    "/settings/alerts?alert=personal_00000000000000000000000000000000&period=2026-11-01",
    (client) => {
      seed(client);
    },
  );
  expect(document.querySelector("dialog[open]")).toBeNull();
  expect(main()?.textContent).toContain(MINE.label);
});

it("creates a personal alert from a metric link, beside its preview", async () => {
  const draftPreview = {
    ...SPLIT_PREVIEW,
    rule: { ...SPLIT_PREVIEW.rule, kind: "draft" },
  };
  const traffic = answering((request) =>
    new URL(request.url).pathname === "/api/v1/alerts/preview"
      ? Response.json(draftPreview)
      : undefined,
  );
  vi.mocked(createPersonalAlert).mockResolvedValueOnce(MINE);
  await openAt("/settings/alerts?metric=shop.sales", (client) => {
    seed(client, { alerts: [], teams: [], team_alerts: [] });
  });
  const sheet = document.querySelector("dialog[open]");
  expect(sheet?.textContent).toContain("New alert");
  const name = sheet?.querySelector<HTMLInputElement>('input[name="label"]');
  const limit = sheet?.querySelector<HTMLInputElement>(
    'input[aria-label="Limit"]',
  );
  if (!name || !limit) throw new Error("Missing name or limit");
  expect(button("Create alert").disabled).toBe(true);
  type(name, "Sales too high in a country");
  act(() => {
    button("Each country").click();
  });
  type(limit, "100");
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 500));
  });
  await vi.waitFor(() => {
    expect(document.querySelector("dialog[open]")?.textContent).toContain(
      "Would have alerted you in 2 of 3 months",
    );
  });
  // The list's own previews go first; the draft's is the one with a draft.
  const bodies = await Promise.all(
    traffic.requests
      .filter(
        (request) => new URL(request.url).pathname === "/api/v1/alerts/preview",
      )
      .map((request) => request.json() as Promise<Record<string, unknown>>),
  );
  expect(bodies.find((body) => "draft" in body)).toEqual({
    draft: {
      metric: "shop.sales",
      when: { above: 100 },
      grain: "month",
      severity: "warning",
      label: "Sales too high in a country",
      by: COUNTRY,
    },
    periods: 6,
  });
  await act(async () => {
    button("Create alert").click();
    await vi.waitFor(() => {
      expect(createPersonalAlert).toHaveBeenCalledOnce();
    });
  });
  traffic.done();
  expect(vi.mocked(createPersonalAlert).mock.calls[0]?.[0]).toEqual({
    label: "Sales too high in a country",
    metric: "shop.sales",
    when: { above: 100 },
    grain: "month",
    severity: "warning",
    filters: [],
    by: COUNTRY,
  });
  await settle();
  expect(main()?.textContent).toContain(
    "Sales too high in a country is on. Only you get it.",
  );
});

it("saves a changed personal alert as a new one in place of the old", async () => {
  vi.mocked(createPersonalAlert).mockResolvedValueOnce({ ...MINE, id: "new" });
  vi.mocked(removePersonalAlert).mockResolvedValueOnce({ removed: true });
  const traffic = answering(() => Response.json(SPLIT_PREVIEW));
  await openAt("/settings/alerts", (client) => {
    seed(client);
  });
  act(() => {
    button(MINE.label).click();
  });
  act(() => {
    button("Edit alert").click();
  });
  const limit = document.querySelector<HTMLInputElement>(
    'dialog input[aria-label="Limit"]',
  );
  if (!limit) throw new Error("Missing limit");
  expect(limit.value).toBe("100");
  type(limit, "120");
  await act(async () => {
    button("Save changes").click();
    await vi.waitFor(() => {
      expect(removePersonalAlert).toHaveBeenCalledWith(MINE.id);
    });
  });
  traffic.done();
  expect(vi.mocked(createPersonalAlert).mock.calls[0]?.[0]).toMatchObject({
    label: MINE.label,
    when: { above: 120 },
    by: COUNTRY,
    channels: ["inbox", "email"],
  });
  // The new one exists before the old one goes.
  expect(
    vi.mocked(createPersonalAlert).mock.invocationCallOrder[0],
  ).toBeLessThan(
    vi.mocked(removePersonalAlert).mock.invocationCallOrder[0] ?? 0,
  );
});

it("saves a team edit with its revision and keeps its metric fixed", async () => {
  const traffic = answering((request) =>
    request.method === "PATCH"
      ? Response.json({ applied: true, alert: TEAM_ALERT })
      : Response.json(SPLIT_PREVIEW),
  );
  await openAt("/settings/alerts", (client) => {
    seed(client, { alerts: [], teams: [TEAM], team_alerts: [TEAM_ALERT] });
  });
  expect(main()?.textContent).toContain("Finance team");
  expect(main()?.textContent).toContain("Finance, 4 people");
  act(() => {
    button("Sales under 50").click();
  });
  act(() => {
    button("Edit alert").click();
  });
  const watch = document.querySelector<HTMLInputElement>(
    'dialog input[placeholder="Find a metric by name"]',
  );
  expect(watch?.closest("fieldset")?.disabled).toBe(true);
  const limit = document.querySelector<HTMLInputElement>(
    'dialog input[aria-label="Limit"]',
  );
  if (!limit) throw new Error("Missing limit");
  type(limit, "40");
  expect(button("Save changes").disabled).toBe(false);
  await act(async () => {
    button("Save changes").click();
    await vi.waitFor(() => {
      expect(traffic.requests.map((request) => request.method)).toContain(
        "PATCH",
      );
    });
  });
  traffic.done();
  const patch = traffic.requests.find((request) => request.method === "PATCH");
  expect(new URL(patch?.url ?? "http://x").pathname).toBe(
    `/api/v1/teams/finance/alerts/${TEAM_ALERT.id}`,
  );
  expect(await patch?.json()).toEqual({
    revision: "current-revision",
    label: "Sales under 50",
    when: { below: 40 },
    grain: "week",
    severity: "warning",
    filters: [{ field: COUNTRY, values: ["DK"] }],
    by: null,
    max_messages: null,
    enabled: true,
  });
});

const toggle = () =>
  Array.from(document.querySelectorAll("dialog label"))
    .find((label) => label.textContent === "Limit messages")
    ?.querySelector("input");
const count = () =>
  document.querySelector<HTMLInputElement>(
    'dialog input[aria-label="Number of messages"]',
  );

it("limits a team alert's messages from 1 to 100, off until it is switched on", async () => {
  const traffic = answering((request) =>
    request.method === "PATCH"
      ? Response.json({ applied: true, alert: TEAM_ALERT })
      : Response.json(SPLIT_PREVIEW),
  );
  await openAt("/settings/alerts", (client) => {
    seed(client, { alerts: [], teams: [TEAM], team_alerts: [TEAM_ALERT] });
  });
  act(() => {
    button("Sales under 50").click();
  });
  expect(document.querySelector("dialog")?.textContent).not.toContain(
    "at most",
  );
  act(() => {
    button("Edit alert").click();
  });
  expect(toggle()?.checked).toBe(false);
  expect(count()).toBeNull();
  act(() => {
    toggle()?.click();
  });
  const input = count();
  if (!input) throw new Error("Missing number of messages");
  for (const refused of ["", "0", "101", "1.5", "-1"]) {
    type(input, refused);
    expect(button("Save changes").disabled).toBe(true);
  }
  expect(document.querySelector("dialog [role=alert]")?.textContent).toBe(
    "Use a whole number from 1 to 100.",
  );
  type(input, "5");
  await act(async () => {
    button("Save changes").click();
    await vi.waitFor(() => {
      expect(traffic.requests.map((request) => request.method)).toContain(
        "PATCH",
      );
    });
  });
  traffic.done();
  const patch = traffic.requests.find((request) => request.method === "PATCH");
  expect(await patch?.json()).toMatchObject({
    max_messages: { count: 5, per: "week" },
  });
});

it.each([
  { what: "only the limit in place", label: undefined, replaced: 0 },
  { what: "any other change as a new alert", label: "Another", replaced: 1 },
])("saves $what", async ({ label, replaced }) => {
  vi.mocked(createPersonalAlert).mockReset().mockResolvedValue(MINE);
  vi.mocked(removePersonalAlert).mockReset().mockResolvedValue({
    removed: true,
  });
  const max_messages = { count: 2, per: "week" };
  const traffic = answering((request) =>
    Response.json(
      request.method === "PATCH"
        ? { id: MINE.id, max_messages }
        : SPLIT_PREVIEW,
    ),
  );
  await openAt("/settings/alerts", (client) => {
    seed(client, { alerts: [MINE], teams: [], team_alerts: [] });
  });
  act(() => {
    button(MINE.label).click();
  });
  act(() => {
    button("Edit alert").click();
  });
  act(() => {
    toggle()?.click();
  });
  const input = count();
  if (!input) throw new Error("Missing number of messages");
  expect(
    document.getElementById(input.getAttribute("aria-describedby") ?? "")
      ?.textContent,
  ).toContain("The last one says so");
  expect(input.closest("fieldset")?.querySelector("legend")?.textContent).toBe(
    "Limit messages",
  );
  type(input, "2");
  const name = document.querySelector<HTMLInputElement>(
    'dialog input[name="label"]',
  );
  if (!name) throw new Error("Missing label");
  if (label !== undefined) type(name, label);
  await act(async () => {
    button("Save changes").click();
    await vi.waitFor(() => {
      expect(count()).toBeNull();
    });
  });
  traffic.done();
  const patches = traffic.requests.filter(({ method }) => method === "PATCH");
  expect(patches).toHaveLength(1 - replaced);
  if (patches[0]) {
    expect(new URL(patches[0].url).pathname).toBe(
      `/api/v1/me/alerts/${MINE.id}`,
    );
    expect(await patches[0].json()).toEqual({ max_messages });
  }
  expect(removePersonalAlert).toHaveBeenCalledTimes(replaced);
  expect(
    vi
      .mocked(createPersonalAlert)
      .mock.calls.map(([body]) => [body.label, body.max_messages]),
  ).toEqual(replaced ? [[label, max_messages]] : []);
});

it("states the limit of an opened alert, and what it held back as no failure", async () => {
  await openAt("/settings/alerts", (client) => {
    seed(client, {
      alerts: [{ ...MINE, max_messages: { count: 1, per: "day" } }],
      teams: [],
      team_alerts: [],
    });
    client.setQueryData(
      alertNotificationsQuery(MINE.name, "2026-11-01").queryKey,
      {
        notifications: [],
        undelivered: [
          {
            channel: "slack" as const,
            reason: "message_limit",
            message: "This alert reached its limit of 1 message a day.",
            uncertain: false,
          },
        ],
      },
    );
  });
  act(() => {
    button(MINE.label).click();
  });
  const sheet = document.querySelector("dialog[open]");
  expect(sheet?.textContent).toContain(
    "Sends you at most 1 email and 1 Slack message a day. Metrics Book still shows everything.",
  );
  expect(document.querySelector("[data-undelivered]")?.textContent).toBe(
    "Slack: not sent. This alert reached its limit of 1 message a day.",
  );
  act(() => {
    button("Edit alert").click();
  });
  expect(toggle()?.checked).toBe(true);
  expect(count()?.value).toBe("1");
});

it("hides a withheld team alert's metric, condition and numbers", async () => {
  await openAt("/settings/alerts", (client) => {
    seed(client, {
      alerts: [],
      teams: [TEAM],
      team_alerts: [
        {
          ...TEAM_ALERT,
          label: null,
          metric: null,
          when: null,
          filters: null,
          withheld: true,
        },
      ],
    });
  });
  const text =
    main()?.querySelector('[aria-label="Finance team"]')?.textContent ?? "";
  expect(text).toContain("An alert on a metric you can't see");
  expect(text).not.toContain("Net sales");
  expect(text).not.toContain("Sales under 50");
  expect(
    main()?.querySelector('[aria-label="Finance team"] .alert-open'),
  ).toBeNull();
});

it("mutes a team alert for this person alone and says so", async () => {
  const traffic = answering((request) =>
    request.method === "PUT"
      ? Response.json({ applied: true, id: TEAM_ALERT.id, muted: true })
      : undefined,
  );
  await openAt("/settings/alerts", (client) => {
    seed(client, { alerts: [], teams: [TEAM], team_alerts: [TEAM_ALERT] });
  });
  await act(async () => {
    document
      .querySelector<HTMLInputElement>(
        'input[aria-label="Notify me: Sales under 50"]',
      )
      ?.click();
    await vi.waitFor(() => {
      expect(
        traffic.requests.map(
          (request) => `${request.method} ${new URL(request.url).pathname}`,
        ),
      ).toContain(`PUT /api/v1/me/team-alerts/${TEAM_ALERT.id}/mute`);
    });
  });
  traffic.done();
  const mute = traffic.requests.find((request) => request.method === "PUT");
  expect(new URL(mute?.url ?? "http://x").pathname).toBe(
    `/api/v1/me/team-alerts/${TEAM_ALERT.id}/mute`,
  );
  expect(await mute?.json()).toEqual({ muted: true });
  expect(main()?.textContent).toContain(
    "Muted Sales under 50 for you. The rest of Finance still gets it.",
  );
});

it("offers templates when the reader has no alert yet", async () => {
  await openAt("/settings/alerts", (client) => {
    seed(client, { alerts: [], teams: [], team_alerts: [] });
    client.setQueryData(notificationSettingsQuery.queryKey, {
      ...SETTINGS,
      rules: [],
    });
  });
  expect(main()?.textContent).toContain("No alerts yet");
  expect(main()?.textContent).toContain("Alert templates");
  expect(main()?.textContent).not.toContain("over the limit");
});

it("shows on the alert what became of each Slack channel it names, also from an admin's notice", async () => {
  await openAt("/settings/alerts?alert=sales_down", (client) => {
    seed(client);
    client.setQueryData(notificationSettingsQuery.queryKey, {
      ...SETTINGS,
      rules: SETTINGS.rules.map((rule) => ({
        ...rule,
        slack_channels: [
          {
            channel: "leadership",
            state: "not_sent" as const,
            message: "The message could not be posted.",
            at: "2026-11-16T12:00:00Z",
          },
          {
            channel: "sales",
            state: "not_confirmed" as const,
            message: "Slack did not confirm the message.",
            at: "2026-11-16T12:00:00Z",
          },
          {
            channel: "support",
            state: "limited" as const,
            message: "This alert reached its limit of 3 messages a week.",
            at: "2026-11-16T12:00:00Z",
          },
          {
            channel: "board",
            state: "sent" as const,
            message: null,
            at: "2026-11-16T12:00:00Z",
          },
        ],
      })),
    });
  });
  const sheet = document.querySelector("dialog[open]");
  expect(
    Array.from(
      sheet?.querySelectorAll("[data-channel-state]") ?? [],
      (each) => each.textContent,
    ),
  ).toEqual([
    "Slack channel leadership: not delivered, 16 Nov 2026. The message could not be posted.",
    "Slack channel sales: not confirmed, 16 Nov 2026. Slack did not confirm the message.",
    "Slack channel support: held back by the message limit, 16 Nov 2026. This alert reached its limit of 3 messages a week.",
    "Slack channel board: sent, 16 Nov 2026.",
  ]);
  // The list says it too, so nobody has to open each alert to find out.
  expect(
    Array.from(
      document.querySelectorAll("[data-channel-trouble]"),
      (each) => each.textContent,
    ),
  ).toEqual([
    "Slack channel leadership: not delivered",
    "Slack channel sales: not confirmed",
    "Slack channel support: held back by the message limit",
  ]);
});
