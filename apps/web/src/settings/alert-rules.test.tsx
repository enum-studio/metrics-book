import { QueryClient } from "@tanstack/react-query";
import type * as shellNavigation from "../shell/nav";
import type * as personalAlertData from "./personal-alert-data";
import { api, ApiError } from "../api/client";
import type { Alerts } from "./team-alert-data";
import { teamHistoryQuery } from "./team-alert-data";
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { alertRecipientDirectoryQuery } from "../admin/data";
import { close, openAt } from "../pages/test-open";
import { meQuery } from "../shell/theme";
import { metricQuery } from "../catalog/values/queries";
import {
  notificationSettingsQuery,
  type NotificationSettings,
} from "./notification-data";
import {
  createPersonalAlert,
  personalAlertsQuery,
  removePersonalAlert,
  type PersonalAlert,
} from "./personal-alert-data";

vi.mock("./personal-alert-data", async (importOriginal) => {
  const real = await importOriginal<typeof personalAlertData>();
  return {
    ...real,
    createPersonalAlert: vi.fn(),
    removePersonalAlert: vi.fn(),
  };
});

const SETTINGS: NotificationSettings = {
  channels: ["inbox"],
  available_channels: ["inbox"],
  timezone: "UTC",
  digest: "off",
  digest_hour: 9,
  quiet_start: null,
  quiet_end: null,
  rule_channels: {},
  questions: [],
  rules: [
    {
      name: "large_change",
      metric: "shop.sales",
      severity: "info",
      grain: "week",
      when: { change: "±15%", against: "prior_year" },
    },
  ],
};

vi.mock("../shell/nav", async (importOriginal) => ({
  ...(await importOriginal<typeof shellNavigation>()),
  SideNav: () => null,
}));

beforeEach(() => {
  vi.spyOn(window, "scrollTo").mockImplementation(() => undefined);
});

afterEach(() => {
  close();
  vi.restoreAllMocks();
});

it("opens the read-only alert setup from Notifications without requesting private settings", async () => {
  await import("./demo-screen");
  const fetch = vi.spyOn(globalThis, "fetch");
  const { router } = await openAt("/settings/notifications", (client) => {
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
  expect(
    document.querySelector(
      'input[aria-label="Inbox for Weekly orders drop"]:checked:disabled',
    ),
  ).not.toBeNull();
  expect(document.querySelector("main")?.textContent).not.toContain(
    "personal_e932",
  );
  const starter = document.querySelector<HTMLAnchorElement>(
    'main a[href="/settings/alerts?starter=above_threshold#draft-alert"]',
  );
  expect(starter?.textContent).toContain("Above a threshold");
  if (!starter) throw new Error("Missing alert template link");
  await act(async () => {
    starter.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(router.state.location.pathname).toBe("/settings/alerts");
  expect(router.state.location.search).toEqual({ starter: "above_threshold" });
  expect(
    document.querySelector<HTMLSelectElement>(
      '#draft-alert select[name="condition"]',
    )?.value,
  ).toBe("above");
  expect(
    document.querySelector<HTMLInputElement>(
      '#draft-alert input[name="threshold"]',
    )?.value,
  ).toBe("100");
  expect(
    document.querySelector("#draft-alert button[type=submit]:disabled"),
  ).not.toBeNull();
  expect(fetch).not.toHaveBeenCalled();
  await act(async () => {
    await router.navigate({ to: "/settings/notifications" });
  });

  const setup = document.querySelector<HTMLAnchorElement>(
    'main a[href="/settings/alerts"]',
  );
  expect(setup?.textContent).toBe("Set up alerts");
  if (!setup) throw new Error("Missing alert setup link");
  await act(async () => {
    setup.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  expect(router.state.location.pathname).toBe("/settings/alerts");
  const main = document.querySelector("main");
  expect(main?.querySelector("h1")?.textContent).toBe("Alert rules");
  expect(main?.textContent).toContain("Read-only demo");
  expect(main?.textContent).toContain(
    "Weekly · Drops 10% or more compared with the previous period",
  );
  expect(main?.querySelector('a[href="#draft-alert"]')?.textContent).toBe(
    "View example rule",
  );
  expect(main?.querySelector("#draft-alert")).not.toBeNull();
  const shared = main?.querySelector<HTMLInputElement>(
    '#draft-alert input[type="radio"]:not([value=""])',
  );
  if (!shared) throw new Error("Missing project file choice");
  act(() => {
    shared.click();
  });
  const picker = main?.querySelector<HTMLDetailsElement>(
    ".alert-recipient-picker",
  );
  if (!picker) throw new Error("Missing demo recipient picker");
  await act(async () => {
    picker.querySelector("summary")?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(picker.open).toBe(true);
  expect(picker.textContent).toContain("maya.chen@example.com");

  expect(
    main?.querySelector('a[href="/settings/notifications"]'),
  ).not.toBeNull();
  expect(fetch).not.toHaveBeenCalled();
});

it("lists configured alerts and uses the metric from the setup link in a signed-in draft", async () => {
  const { router } = await openAt(
    "/settings/alerts?metric=shop.sales",
    (client) => {
      client.setQueryData(notificationSettingsQuery.queryKey, SETTINGS);
      client.setQueryData(personalAlertsQuery.queryKey, {
        alerts: [],
        teams: [],
        team_alerts: [],
      });
      client.setQueryData(alertRecipientDirectoryQuery.queryKey, {
        people: [
          { id: "viewer", email: "viewer@example.test" },
          { id: "amy", email: "amy@example.test" },
        ],
        roles: ["finance"],
      });
    },
  );

  const main = document.querySelector("main");
  expect(main?.textContent).toContain("From your company");
  expect(main?.textContent).toContain(
    "Weekly · Changes by 15% or more compared with last year",
  );
  // A screen carries no file names and nothing to hand an agent.
  expect(main?.textContent).not.toContain("alerts/large_change.yml");
  expect(main?.textContent).not.toContain("your agent");
  expect(
    main?.querySelector('a[href="/catalog/metrics/shop/sales"]')?.textContent,
  ).toBe("Sales");
  expect(
    Array.from(
      main?.querySelectorAll<HTMLInputElement>("#draft-alert input") ?? [],
    ).some((input) => input.value === "shop.sales"),
  ).toBe(true);
  const starter = main?.querySelector<HTMLAnchorElement>(
    'a[href="/settings/alerts?metric=shop.sales&starter=outside_expected_range#draft-alert"]',
  );
  if (!starter) throw new Error("Missing contextual alert template link");
  await act(async () => {
    starter.click();
    await Promise.resolve();
  });
  expect(router.state.location.search).toEqual({
    metric: "shop.sales",
    starter: "outside_expected_range",
  });
  const selectedMetric = main?.querySelector<HTMLInputElement>(
    '#draft-alert input[name="metric"]',
  );
  expect(selectedMetric?.value).toBe("shop.sales");
  expect(selectedMetric?.disabled).toBe(false);
  expect(
    main?.querySelector<HTMLSelectElement>(
      '#draft-alert select[name="condition"]',
    )?.value,
  ).toBe("outside");
  const picker = main?.querySelector(".alert-recipient-picker");
  expect(picker?.textContent).toContain("Me");
  expect(picker?.textContent).toContain("amy@example.test");
  expect(picker?.textContent).toContain("Finance");
  expect(picker?.textContent).not.toContain("viewer@example.test");
});

it("creates an active personal alert and requires confirmation before removal", async () => {
  const alert: PersonalAlert = {
    id: "f8d086cf-6889-4a32-8ff9-618e05407b5a",
    name: "personal_f8d086cf68894a328ff9618e05407b5a",
    label: "Watch sales",
    metric: "shop.sales",
    when: { change: "-10%", against: "prior_period" },
    grain: "week",
    severity: "warning",
    filters: [],
    by: null,
    enabled: true,
    channels: null,
  };
  vi.mocked(createPersonalAlert).mockResolvedValueOnce(alert);
  vi.mocked(removePersonalAlert).mockResolvedValueOnce({ removed: true });
  await openAt("/settings/alerts?metric=shop.sales", (client) => {
    client.setQueryData(notificationSettingsQuery.queryKey, SETTINGS);
    client.setQueryData(personalAlertsQuery.queryKey, {
      alerts: [],
      teams: [],
      team_alerts: [],
    });
  });
  const label = document.querySelector<HTMLInputElement>(
    '#draft-alert input[name="label"]',
  );
  const form = document.querySelector<HTMLFormElement>("#draft-alert form");
  if (!label || !form) throw new Error("Missing personal alert form");
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )?.set?.call(label, alert.label);
    label.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    form.dispatchEvent(
      new Event("submit", { bubbles: true, cancelable: true }),
    );
    await vi.waitFor(() => {
      expect(createPersonalAlert).toHaveBeenCalledOnce();
    });
  });
  expect(vi.mocked(createPersonalAlert).mock.calls[0]?.[0]).toEqual({
    label: alert.label,
    metric: alert.metric,
    when: alert.when,
    grain: alert.grain,
    severity: alert.severity,
  });
  const remove = await vi.waitFor(() => {
    const action = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Remove Watch sales"]',
    );
    if (!action) throw new Error("Missing remove action");
    return action;
  });
  expect(
    remove.closest("li")?.querySelector('input[role="switch"]'),
  ).not.toBeNull();
  act(() => {
    remove.click();
  });
  expect(removePersonalAlert).not.toHaveBeenCalled();
  const confirm = Array.from(document.querySelectorAll("button")).find(
    (button) => button.textContent === "Remove alert",
  );
  if (!confirm) throw new Error("Missing confirmation");
  await act(async () => {
    confirm.click();
    await vi.waitFor(() => {
      expect(removePersonalAlert).toHaveBeenCalledOnce();
      expect(vi.mocked(removePersonalAlert).mock.calls[0]?.[0]).toBe(alert.id);
    });
  });
  await vi.waitFor(() => {
    expect(
      document.querySelector('button[aria-label="Remove Watch sales"]'),
    ).toBeNull();
  });
});

it("groups team alerts with their editors and member-only controls", async () => {
  await openAt("/settings/alerts", (client) => {
    client.setQueryData(notificationSettingsQuery.queryKey, SETTINGS);
    client.setQueryData(personalAlertsQuery.queryKey, {
      alerts: [],
      teams: [
        {
          role: "finance",
          member_count: 12,
          declared: true,
          editors: [{ id: "ana", name: "Ana" }],
          can_edit: false,
        },
      ],
      team_alerts: [
        {
          id: "team-rule",
          name: "team_rule",
          team: "finance",
          label: "Watch margin",
          metric: "shop.sales",
          when: { below: 5 },
          grain: "week",
          severity: "warning",
          filters: [],
          by: null,
          enabled: true,
          revision: "revision",
          muted: true,
          can_edit: false,
          created_by: { id: "ana", name: "Ana" },
          latest_change: {
            actor: { id: "ana", name: "Ana" },
            action: "create",
            at: "2026-11-23T12:00:00Z",
            before: null,
            after: null,
            withheld: false,
          },
          last_fired_at: null,
          recipient_count: 12,
          withheld: false,
        },
      ],
    });
  });
  const main = document.querySelector("main");
  expect(main?.textContent).toContain("Finance team");
  expect(main?.textContent).toContain(
    "Ana can change them. You can mute one for yourself.",
  );
  expect(main?.textContent).toContain("Reaches 12 in Finance");
  expect(main?.textContent).toContain("never fired · Muted for you");
  expect(main?.textContent).not.toContain("last fired Never");
  // The first entry is the creation, which "Made by Ana" already says.
  expect(main?.textContent).toContain("Made by Ana");
  expect(main?.textContent).not.toContain("created it");
  expect(main?.textContent).toContain("View only");
  expect(
    main?.querySelector('input[role="switch"]')?.getAttribute("aria-label"),
  ).toBe("Notify me: Watch margin");
});

const TEAM_DATA: Alerts = {
  alerts: [],
  teams: [
    {
      role: "finance",
      member_count: 12,
      declared: true,
      editors: [{ id: "viewer", name: "Viewer" }],
      can_edit: true,
    },
  ],
  team_alerts: [
    {
      id: "rule",
      name: "team_rule",
      team: "finance",
      label: "Watch margin",
      metric: "shop.sales",
      when: { below: 5 },
      grain: "week",
      severity: "warning",
      filters: [],
      by: null,
      enabled: true,
      revision: "current-revision",
      muted: false,
      can_edit: true,
      created_by: { id: "viewer", name: "Viewer" },
      latest_change: null,
      last_fired_at: null,
      recipient_count: 12,
      withheld: false,
    },
  ],
};
const refusal = new ApiError(
  403,
  "alerts.not_team_editor",
  "Only alert editors can change it",
  undefined,
  undefined,
  {
    field: "team",
    value: "finance",
    rule: "Alert editors only",
    suggestion: "Ask Ana to change it",
  },
);
it.each(["empty", "loading", "error", "refusal"])(
  "shows the alert groups' %s state",
  async (state) => {
    await openAt("/settings/alerts", (client) => {
      client.setQueryData(notificationSettingsQuery.queryKey, {
        ...SETTINGS,
        rules: [],
      });
      if (state === "empty")
        client.setQueryData(personalAlertsQuery.queryKey, {
          alerts: [],
          teams: [],
          team_alerts: [],
        });
      if (state === "error" || state === "refusal")
        client
          .getQueryCache()
          .build(client, { queryKey: personalAlertsQuery.queryKey })
          .setState({
            status: "error",
            error: state === "refusal" ? refusal : new Error("Offline"),
          });
    });
    const main = document.querySelector("main");
    if (state === "empty") {
      expect(main?.textContent).toContain("No alerts yet");
      expect(main?.textContent).not.toContain("From your company");
      expect(main?.querySelector("#draft-alert")).toBeNull();
    }
    if (state === "loading")
      expect(main?.textContent).toContain("Loading alerts");
    if (state === "error")
      expect(main?.textContent).toContain("Something went wrong");
    if (state === "refusal")
      expect(main?.textContent).toContain("Ask Ana to change it");
  },
);
async function teamPage() {
  return openAt("/settings/alerts", (client) => {
    client.setQueryData(notificationSettingsQuery.queryKey, SETTINGS);
    client.setQueryData(
      personalAlertsQuery.queryKey,
      structuredClone(TEAM_DATA),
    );
  });
}
function button(text: string) {
  const found = Array.from(document.querySelectorAll("button")).find(
    (each) => each.textContent === text,
  );
  if (!found) throw new Error(`Missing button ${text}`);
  return found;
}
it("mutes only this person's delivery and names the team in the notice", async () => {
  const requests: Request[] = [];
  const middleware = {
    onRequest: ({ request }: { request: Request }) => {
      requests.push(request);
      return Response.json({ applied: true, id: "rule", muted: true });
    },
  };
  await teamPage();
  api.use(middleware);
  await act(async () => {
    document
      .querySelector<HTMLInputElement>(
        'input[aria-label="Notify me: Watch margin"]',
      )
      ?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  api.eject(middleware);
  const request = requests[0];
  if (!(request instanceof Request)) throw new Error("Missing mute request");
  expect(new URL(request.url).pathname).toBe(
    "/api/v1/me/team-alerts/rule/mute",
  );
  expect(await request.json()).toEqual({ muted: true });
  expect(document.querySelector("main")?.textContent).toContain(
    "Muted Watch margin for you. The rest of Finance still gets it.",
  );
});
it("saves a team edit with its revision, fixed scope and metric", async () => {
  const alert = TEAM_DATA.team_alerts[0];
  if (!alert) throw new Error("Missing fixture");
  const requests: Request[] = [];
  const middleware = {
    onRequest: ({ request }: { request: Request }) => {
      requests.push(request);
      return Response.json({ applied: true, alert });
    },
  };
  await teamPage();
  api.use(middleware);
  act(() => {
    button("Edit").click();
  });
  const form = document.querySelector<HTMLFormElement>(
    'section[aria-label="Edit Watch margin"] form',
  );
  expect(form?.querySelector('input[name="metric"]:disabled')).not.toBeNull();
  expect(form?.querySelectorAll('input[name$="-scope"]')).toHaveLength(1);
  await act(async () => {
    form?.dispatchEvent(
      new Event("submit", { bubbles: true, cancelable: true }),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  api.eject(middleware);
  const request = requests[0];
  if (!(request instanceof Request)) throw new Error("Missing update request");
  expect(request.method).toBe("PATCH");
  expect(await request.json()).toEqual({
    revision: "current-revision",
    label: "Watch margin",
    when: { below: 5 },
    grain: "week",
    severity: "warning",
    enabled: true,
  });
  expect(document.querySelector("main")?.textContent).toContain(
    "Saved Watch margin for Finance",
  );
});
it.each(["empty", "loading", "error", "refusal"])(
  "shows alert history %s",
  async (state) => {
    const { client } = await teamPage();
    const alert = TEAM_DATA.team_alerts[0];
    if (!alert) throw new Error("Missing fixture");
    act(() => {
      if (state === "empty")
        client.setQueryData(teamHistoryQuery(alert).queryKey, { history: [] });
      if (state === "error" || state === "refusal")
        client
          .getQueryCache()
          .build(client, { queryKey: teamHistoryQuery(alert).queryKey })
          .setState({
            status: "error",
            error: state === "refusal" ? refusal : new Error("Offline"),
          });
      button("Edit").click();
    });
    act(() => {
      const details = document
        .querySelector('section[aria-label="Edit Watch margin"]')
        ?.parentElement?.querySelector("details");
      if (!details) throw new Error("Missing history");
      details.open = true;
      details.dispatchEvent(new Event("toggle"));
    });
    const main = document.querySelector("main");
    if (state === "empty")
      expect(main?.textContent).toContain("No history yet");
    if (state === "loading")
      expect(main?.textContent).toContain("Loading alert history");
    if (state === "error")
      expect(main?.textContent).toContain("Something went wrong");
    if (state === "refusal")
      expect(main?.textContent).toContain("Ask Ana to change it");
  },
);

// A named type: semgrep cannot parse typeof import() as a type argument.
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

it("creates a team alert for an editable team and names everyone it reaches", async () => {
  await openAt("/settings/alerts?metric=shop.sales", (client) => {
    client.setQueryData(notificationSettingsQuery.queryKey, SETTINGS);
    client.setQueryData(personalAlertsQuery.queryKey, TEAM_DATA);
  });
  const requests: Request[] = [];
  const middleware = {
    onRequest: ({ request }: { request: Request }) => {
      requests.push(request);
      return Response.json({ applied: true, alert: TEAM_DATA.team_alerts[0] });
    },
  };
  api.use(middleware);
  act(() => {
    document
      .querySelector<HTMLInputElement>(
        '#draft-alert input[type="radio"][value="finance"]',
      )
      ?.click();
    const label = document.querySelector('#draft-alert input[name="label"]');
    if (!label) throw new Error("Missing label");
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )?.set?.call(label, "Watch margin");
    label.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(document.querySelector("#draft-alert")?.textContent).toContain(
    "All 12 people in Finance see it and get it.",
  );
  await act(async () => {
    document
      .querySelector<HTMLFormElement>("#draft-alert form")
      ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => {
      expect(requests).toHaveLength(1);
    });
  });
  api.eject(middleware);
  const request = requests[0];
  if (!request) throw new Error("Missing creation request");
  expect(new URL(request.url).pathname).toBe("/api/v1/teams/finance/alerts");
  expect(request.method).toBe("POST");
  expect(document.querySelector("main")?.textContent).toContain(
    "Created Watch margin. All 12 people in Finance get it.",
  );
});
it("shows a stale revision's suggestion and reloads the alert list", async () => {
  const { client } = await teamPage();
  const middleware = {
    onRequest: () =>
      Response.json(
        {
          error: "alerts.stale_revision",
          message: "The alert changed",
          field: "revision",
          value: "current-revision",
          rule: "Use the current revision",
          suggestion: "Reload and try again",
        },
        { status: 409 },
      ),
  };
  api.use(middleware);
  act(() => {
    button("Edit").click();
  });
  await act(async () => {
    document
      .querySelector<HTMLFormElement>(
        'section[aria-label="Edit Watch margin"] form',
      )
      ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => {
      expect(document.querySelector("[data-refusal]")?.textContent).toContain(
        "Reload and try again",
      );
    });
  });
  api.eject(middleware);
  expect(
    client.getQueryState(personalAlertsQuery.queryKey)?.isInvalidated,
  ).toBe(true);
  expect(
    document.querySelector('section[aria-label="Edit Watch margin"]'),
  ).toBeNull();
});
it("shows an unchanged edit as a quiet notice, not a refusal", async () => {
  await teamPage();
  const middleware = {
    onRequest: () =>
      Response.json(
        {
          error: "alerts.no_change",
          message: "Nothing changed.",
          field: "body",
          value: "unchanged",
          rule: "At least one field must change",
          suggestion: "Send at least one changed field.",
        },
        { status: 400 },
      ),
  };
  api.use(middleware);
  act(() => {
    button("Edit").click();
  });
  await act(async () => {
    document
      .querySelector<HTMLFormElement>(
        'section[aria-label="Edit Watch margin"] form',
      )
      ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => {
      expect(document.querySelector("main")?.textContent).toContain(
        "Nothing changed",
      );
    });
  });
  api.eject(middleware);
  expect(document.querySelector("[data-refusal]")).toBeNull();
});
it("sends the revision as a query parameter when deleting", async () => {
  const requests: Request[] = [];
  const middleware = {
    onRequest: ({ request }: { request: Request }) => {
      requests.push(request);
      return Response.json({ applied: true, removed: true, id: "rule" });
    },
  };
  await teamPage();
  api.use(middleware);
  act(() => {
    button("Edit").click();
  });
  act(() => {
    button("Delete").click();
  });
  await act(async () => {
    button("Delete alert").click();
    await vi.waitFor(() => {
      expect(requests).toHaveLength(1);
    });
  });
  api.eject(middleware);
  const request = requests[0];
  if (!(request instanceof Request)) throw new Error("Missing request");
  expect(request.method).toBe("DELETE");
  expect(new URL(request.url).searchParams.get("revision")).toBe(
    "current-revision",
  );
  expect(request.body).toBeNull();
});
it("hides a withheld team alert's metric and condition", async () => {
  const base = TEAM_DATA.team_alerts[0];
  if (!base) throw new Error("Missing fixture");
  const hidden = {
    ...structuredClone(base),
    label: null,
    metric: null,
    when: null,
    can_edit: false,
    withheld: true,
  };
  await openAt("/settings/alerts", (client) => {
    client.setQueryData(notificationSettingsQuery.queryKey, SETTINGS);
    client.setQueryData(personalAlertsQuery.queryKey, {
      ...structuredClone(TEAM_DATA),
      team_alerts: [hidden],
    });
  });
  const text = document.querySelector("main")?.textContent ?? "";
  expect(text).toContain("An alert on a metric you can't see");
  const team = document.querySelector('section[aria-label="Finance team"]');
  expect(team?.querySelector("a")).toBeNull();
  expect(team?.textContent).not.toContain("Below");
});

async function emptyPage(path = "/settings/alerts") {
  return openAt(path, (client) => {
    client.setQueryData(notificationSettingsQuery.queryKey, {
      ...SETTINGS,
      rules: [],
    });
    client.setQueryData(personalAlertsQuery.queryKey, {
      alerts: [],
      teams: [],
      team_alerts: [],
    });
  });
}
it("opens the form from New alert, in place, and closes it with Cancel", async () => {
  await emptyPage();
  expect(document.querySelector("#draft-alert")).toBeNull();
  act(() => {
    button("New alert").click();
  });
  expect(document.querySelector("#draft-alert")).not.toBeNull();
  expect(document.querySelector("main")?.textContent).toContain(
    "Only you get this. You can make team alerts for teams where you are an alert editor.",
  );
  expect(document.querySelector("main")?.textContent).not.toContain(
    "Shared rule",
  );
  act(() => {
    button("Cancel").click();
  });
  expect(document.querySelector("#draft-alert")).toBeNull();
});
it("opens the form from a template and Cancel clears it from the address", async () => {
  const { router } = await emptyPage();
  const starter = document.querySelector<HTMLAnchorElement>(
    'main a[href="/settings/alerts?starter=above_threshold#draft-alert"]',
  );
  if (!starter) throw new Error("Missing template link");
  await act(async () => {
    starter.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(document.querySelector("#draft-alert")).not.toBeNull();
  await act(async () => {
    button("Cancel").click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(router.state.location.search).toEqual({});
  expect(document.querySelector("#draft-alert")).toBeNull();
});
it("opens the edit form on the row and closes it with Cancel", async () => {
  await teamPage();
  expect(document.querySelector("#draft-alert")).toBeNull();
  act(() => {
    button("Edit").click();
  });
  expect(
    document.querySelector('section[aria-label="Edit Watch margin"]'),
  ).not.toBeNull();
  act(() => {
    button("Cancel").click();
  });
  expect(
    document.querySelector('section[aria-label="Edit Watch margin"]'),
  ).toBeNull();
});

function teamAlerts(
  patch: Partial<Alerts["team_alerts"][number]>,
  format?: string,
) {
  return openAt("/settings/alerts", (client) => {
    client.setQueryData(notificationSettingsQuery.queryKey, SETTINGS);
    const data = structuredClone(TEAM_DATA);
    Object.assign(data.team_alerts[0] ?? {}, patch);
    client.setQueryData(personalAlertsQuery.queryKey, data);
    if (format !== undefined)
      client.setQueryData(metricQuery("shop.sales").queryKey, {
        name: "sales",
        dataset: "shop",
        format,
        label: null,
        tags: [],
        values: null,
        from_template: false,
      });
  });
}
it("writes a threshold in the metric's own format", async () => {
  await teamAlerts({ when: { below: 90000 } }, "[$€]#,##0");
  const text = document.querySelector("main")?.textContent ?? "";
  expect(text).toMatch(/Below €\s?90,000/u);
  expect(text).not.toContain("Below 90000");
});
it("writes a whole threshold without cents, and keeps decimals it has", async () => {
  await teamAlerts({ when: { below: 90000 } }, "[$€]#,##0.00");
  let text = document.querySelector("main")?.textContent ?? "";
  expect(text).toMatch(/Below €\s?90,000(?!\.)/u);
  close();
  await teamAlerts({ when: { below: 1234.5 } }, "[$€]#,##0.00");
  text = document.querySelector("main")?.textContent ?? "";
  expect(text).toMatch(/Below €\s?1,234\.50/u);
});
it("writes a threshold with separators until the metric's format is known", async () => {
  await teamAlerts({ when: { above: 250000 } });
  const text = document.querySelector("main")?.textContent ?? "";
  expect(text).toContain("Above 250,000");
  expect(text).not.toContain("250000");
});
it("says how many of the team an alert reaches, and when it was last fired", async () => {
  await teamAlerts({
    muted: false,
    recipient_count: 11,
    last_fired_at: "2026-11-30T21:44:00Z",
  });
  const text = document.querySelector("main")?.textContent ?? "";
  expect(text).toContain("Reaches 11 of 12 in Finance");
  expect(text).toContain("last fired ");
  expect(text).not.toContain("never fired");
  expect(text).not.toContain("Muted for you");
  expect(
    document.querySelector('input[role="switch"]')?.getAttribute("aria-label"),
  ).toBe("Notify me: Watch margin");
});

/**
 * Answers the settings write the way the API does and keeps what was sent.
 * Queries are off in these tests, so it also seeds what a refetch would read.
 */
function settingsServer(start: typeof SETTINGS, cache: () => QueryClient) {
  let stored = structuredClone(start);
  const sent: Record<string, unknown>[] = [];
  const middleware = {
    onRequest: async ({ request }: { request: Request }) => {
      if (request.method === "PUT") {
        const body = (await request.clone().json()) as {
          muted?: boolean;
          rule_channels?: Record<string, string[] | null>;
        };
        if (body.rule_channels === undefined) {
          sent.push(body);
          cache().setQueryData<Alerts>(
            personalAlertsQuery.queryKey,
            (data) =>
              data && {
                ...data,
                team_alerts: data.team_alerts.map((alert) => ({
                  ...alert,
                  muted: body.muted === true,
                })),
              },
          );
          return new Response(JSON.stringify({ muted: body.muted }), {
            headers: { "content-type": "application/json" },
          });
        }
        sent.push(body.rule_channels);
        const next = new Map(Object.entries(stored.rule_channels));
        for (const [name, channels] of Object.entries(body.rule_channels))
          if (channels === null) next.delete(name);
          else next.set(name, channels);
        stored = { ...stored, rule_channels: Object.fromEntries(next) };
        cache().setQueryData(notificationSettingsQuery.queryKey, stored);
      }
      return new Response(JSON.stringify(stored), {
        headers: { "content-type": "application/json" },
      });
    },
  };
  api.use(middleware);
  return {
    sent,
    stop: () => {
      api.eject(middleware);
    },
  };
}
async function flip(section: string, writes: unknown[], checked: boolean) {
  const count = writes.length;
  const found = () => {
    const input = document.querySelector<HTMLInputElement>(
      `section[aria-label="${section}"] input[role="switch"]`,
    );
    if (!input) throw new Error("Missing switch");
    return input;
  };
  await act(async () => {
    found().click();
    await vi.waitFor(() => {
      expect(writes).toHaveLength(count + 1);
    });
  });
  await act(async () => {
    await vi.waitFor(() => {
      expect(found().checked).toBe(checked);
      expect(found().disabled).toBe(false);
    });
  });
}
const RULE = SETTINGS.rules[0]?.name ?? "";
it.each([
  ["the reader's defaults", {}, ["inbox"], null],
  ["channels chosen for it", { [RULE]: ["email"] }, ["inbox"], ["email"]],
  ["the inbox when there is no default", {}, [], ["inbox"]],
])("turns an alert back on to %s", async (_, overrides, defaults, again) => {
  const settings = {
    ...SETTINGS,
    channels: defaults,
    rule_channels: overrides,
  };
  let cache = new QueryClient();
  const server = settingsServer(settings, () => cache);
  try {
    await openAt("/settings/alerts", (client) => {
      cache = client;
      client.setQueryData(notificationSettingsQuery.queryKey, settings);
      client.setQueryData(personalAlertsQuery.queryKey, {
        alerts: [],
        teams: [],
        team_alerts: [],
      });
    });
    // With no default channel it starts off, so the first press turns it on.
    if (defaults.length) await flip("From your company", server.sent, false);
    await flip("From your company", server.sent, true);
  } finally {
    server.stop();
  }
  expect(server.sent).toEqual([
    ...(defaults.length ? [{ [RULE]: [] }] : []),
    { [RULE]: again },
  ]);
});
it("shows a team alert off when no channel is left, and turns it on", async () => {
  const settings = {
    ...SETTINGS,
    rule_channels: { team_rule: [] } as typeof SETTINGS.rule_channels,
  };
  let cache = new QueryClient();
  const server = settingsServer(settings, () => cache);
  try {
    await openAt("/settings/alerts", (client) => {
      cache = client;
      client.setQueryData(notificationSettingsQuery.queryKey, settings);
      client.setQueryData(
        personalAlertsQuery.queryKey,
        structuredClone(TEAM_DATA),
      );
    });
    const found = document.querySelector<HTMLInputElement>(
      'section[aria-label="Finance team"] input[role="switch"]',
    );
    expect(found?.checked).toBe(false);
    await flip("Finance team", server.sent, true);
  } finally {
    server.stop();
  }
  expect(server.sent).toEqual([{ team_rule: null }]);
});
it("clears both the mute and the empty channel list in one press", async () => {
  const settings = {
    ...SETTINGS,
    rule_channels: { team_rule: [] } as typeof SETTINGS.rule_channels,
  };
  let cache = new QueryClient();
  const server = settingsServer(settings, () => cache);
  const data = structuredClone(TEAM_DATA);
  Object.assign(data.team_alerts[0] ?? {}, { muted: true });
  try {
    await openAt("/settings/alerts", (client) => {
      cache = client;
      client.setQueryData(notificationSettingsQuery.queryKey, settings);
      client.setQueryData(personalAlertsQuery.queryKey, data);
    });
    const found = () => {
      const input = document.querySelector<HTMLInputElement>(
        'section[aria-label="Finance team"] input[role="switch"]',
      );
      if (!input) throw new Error("Missing switch");
      return input;
    };
    expect(found().checked).toBe(false);
    await act(async () => {
      found().click();
      await vi.waitFor(() => {
        expect(server.sent).toHaveLength(2);
      });
    });
    await act(async () => {
      await vi.waitFor(() => {
        expect(found().checked).toBe(true);
      });
    });
  } finally {
    server.stop();
  }
  expect(server.sent).toHaveLength(2);
  expect(server.sent).toContainEqual({ muted: false });
  expect(server.sent).toContainEqual({ team_rule: null });
});
