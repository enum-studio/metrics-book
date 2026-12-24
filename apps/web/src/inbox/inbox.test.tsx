import type * as apiClient from "../api/client";
import type { QueryClient } from "@tanstack/react-query";
import type { operations } from "../api/schema";
import { notifyManager } from "@tanstack/react-query";
import { act } from "react";
import { metricQuery } from "../catalog/values/queries";
import { afterEach, expect, it, vi } from "vitest";
import { close, openAt } from "../pages/test-open";
import { followUpQuery } from "./follow-up";
import { ApiError } from "../api/client";
import { inboxQuery, inboxCountQuery } from "./data";
vi.mock("../api/client", async (original) => {
  const module = await original<typeof apiClient>();
  return {
    ...module,
    api: module.createApi({
      baseUrl: "http://api.test",
      fetch: (request) => fetch(request),
    }),
  };
});
type Inbox =
  operations["list_notifications"]["responses"][200]["content"]["application/json"];
type Answer = Omit<Inbox, "messages">;
/** Seeds the inbox as the api answers it: one message per alert rule and period. */
function putInbox(client: QueryClient, answer: Answer) {
  const messages: {
    rule: string | null;
    period: string | null;
    ids: string[];
    unread: number;
  }[] = [];
  for (const item of answer.notifications) {
    const same =
      item.kind === "alert"
        ? messages.find(
            (message) =>
              message.rule === item.rule && message.period === item.period,
          )
        : undefined;
    const message = same ?? {
      rule: item.kind === "alert" ? item.rule : null,
      period: item.kind === "alert" ? item.period : null,
      ids: [],
      unread: 0,
    };
    if (!same) messages.push(message);
    message.ids.push(item.id);
    if (item.read_at === null) message.unread += 1;
  }
  return client.setQueryData(inboxQuery().queryKey, { ...answer, messages });
}
afterEach(() => {
  close();
  vi.restoreAllMocks();
});
it("groups the inbox by local day before severity, links metrics and follow-ups and counts unread alerts on the bell", async () => {
  await openAt("/inbox", (client) => {
    client.setQueryData(inboxCountQuery().queryKey, { unread_count: 2 });
    return putInbox(client, {
      notifications: [
        {
          kind: "alert",
          id: "1",
          team: "finance",
          rule: "sales",
          severity: "warning",
          metric: "shop.sales",
          period: "2026-11-16",
          group: {},
          value: "10.25",
          change: null,
          withheld: false,
          link: "/catalog/metrics/shop/sales",
          link_target: {
            kind: "metric",
            key: { dataset: "shop", name: "sales" },
          },
          follow_up: "record",
          follow_up_type: "metric_follow_up",
          created_at: "2026-11-25T12:00:00Z",
          read_at: null,
        },
        {
          kind: "alert",
          id: "2",
          team: null,
          rule: "profit",
          severity: "critical",
          metric: "shop.profit",
          period: "2026-11-16",
          group: {},
          value: null,
          change: null,
          withheld: true,
          link: "/catalog/metrics/shop/profit",
          link_target: {
            kind: "metric",
            key: { dataset: "shop", name: "profit" },
          },
          follow_up: null,
          follow_up_type: null,
          created_at: "2026-11-24T12:00:00Z",
          read_at: null,
        },
      ],
      unread_count: 3,
      next_cursor: null,
    });
  });
  expect(document.querySelector("main")?.textContent).toContain("Finance team");
  expect(
    [...document.querySelectorAll("[data-inbox-severity]")].map((node) =>
      node.getAttribute("data-inbox-severity"),
    ),
  ).toEqual(["warning", "critical"]);
  expect(document.body.textContent).toContain("25 Nov 2026");
  expect(
    document.querySelector("a[href='/catalog/metrics/shop/sales']"),
  ).not.toBeNull();
  expect(
    document.querySelector("a[href='/inbox#record-record']"),
  ).not.toBeNull();
  expect(document.querySelector("[data-inbox-count]")?.textContent).toBe("2");
  expect(
    document.querySelector("[data-alerts-bell]")?.getAttribute("aria-label"),
  ).toBe("Alerts, 2 unread");
  expect(document.querySelector("main h1")?.textContent).toBe("Alerts");
  expect(
    [...document.querySelectorAll("main [data-page-actions] a")].map((link) =>
      link.getAttribute("href"),
    ),
  ).toEqual(["/settings/alerts", "/settings/notifications"]);
  expect(
    document.querySelector("main [data-page-actions] button")?.textContent,
  ).toBe("Mark all read");
  expect(document.querySelector("[data-withheld]")?.textContent).toContain(
    "Number not shown here. Open the metric to see it, or to ask for access.",
  );
  // A withheld value is not always a missing permission: a row from an older
  // catalog generation is withheld too, so the line claims neither.
  expect(document.querySelector("[data-withheld]")?.textContent).not.toContain(
    "can't see",
  );
  expect(document.querySelector("[data-withheld]")?.textContent).not.toContain(
    "10.25",
  );
});
it("names each alert by its label, and never by a generated rule id", async () => {
  const row = (
    id: string,
    rule: string,
    team: string | null,
    label?: string,
  ) => ({
    id,
    kind: "alert" as const,
    team,
    rule,
    ...(label !== undefined && { label }),
    severity: "warning" as const,
    metric: "shop.sales",
    period: "2026-11-16",
    group: {},
    value: null,
    change: null,
    withheld: true,
    link: "/catalog/metrics/shop/sales",
    link_target: {
      kind: "metric" as const,
      key: { dataset: "shop", name: "sales" },
    },
    follow_up: null,
    follow_up_type: null,
    created_at: "2026-11-25T12:00:00Z",
    read_at: null,
  });
  await openAt("/inbox", (client) =>
    putInbox(client, {
      notifications: [
        row(
          "1",
          "team_d3a75321648342cf8eb141dc930d7a01",
          "finance",
          "Net sales fall",
        ),
        row("2", "team_d3a75321648342cf8eb141dc930d7a02", "finance"),
        row("3", "personal_d3a75321648342cf8eb141dc930d7a03", null),
        row("4", "net_sales_down", null),
      ],
      unread_count: 4,
      next_cursor: null,
    }),
  );
  const meta = [
    ...document.querySelectorAll("[data-notification] p:first-of-type"),
  ].map((node) => node.textContent);
  expect(meta[0]).toContain("Finance team · Net sales fall ·");
  expect(meta[1]).toContain("Finance team · Team alert ·");
  expect(meta[2]).toContain("Your alert ·");
  expect(meta[3]).toContain("Net sales down ·");
  expect(document.querySelector("main")?.textContent).not.toMatch(/d3a75321/i);
});
it("shows no alerts yet", async () => {
  await openAt("/inbox", (client) =>
    putInbox(client, {
      notifications: [],
      unread_count: 0,
      next_cursor: null,
    }),
  );
  expect(document.querySelector("[data-empty-state]")?.textContent).toContain(
    "Alerts and questions sent to you appear here.",
  );
  expect(
    document.querySelector("[data-empty-state] a")?.getAttribute("href"),
  ).toBe("/settings/alerts");
});

const explainAction = { name: "explain_sales", label: "Explain and close" };

const openFollowUp = (
  assignee: string,
  action?: typeof explainAction & { min?: number; max?: number },
  status = "open",
) =>
  openAt("/inbox#record-record", (client) => {
    putInbox(client, {
      notifications: [
        {
          kind: "alert",
          id: "1",
          team: null,
          rule: "sales",
          severity: "warning",
          metric: "shop.sales",
          period: "2026-11-16",
          group: {},
          value: "10",
          change: null,
          withheld: false,
          link: "/catalog/metrics/shop/sales",
          link_target: {
            kind: "metric",
            key: { dataset: "shop", name: "sales" },
          },
          follow_up: "record",
          follow_up_type: "metric_follow_up",
          follow_up_action: action,
          created_at: "2026-11-25T12:00:00Z",
          read_at: null,
        },
      ],
      unread_count: 1,
      next_cursor: null,
    });
    client.setQueryData(followUpQuery("metric_follow_up", "record").queryKey, {
      records: [
        {
          id: "record",
          key: null,
          fields: { status, assignee },
          author: "alerts",
          author_name: null,
          version: 1,
          hidden: false,
          metric: "sales",
          from: "2026-11-16",
          to: null,
          attach_grain: null,
          narrow: {},
          created_at: "2026-11-25T12:00:00Z",
          updated_at: "2026-11-25T12:00:00Z",
        },
      ],
    });
  });

it("counts the explanation against the limit its action takes", async () => {
  await openFollowUp("viewer", { ...explainAction, min: 1, max: 280 });
  const box = document.querySelector("#record-record textarea");
  if (!(box instanceof HTMLTextAreaElement))
    throw new Error("Missing explanation form");
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value",
    )?.set?.call(box, "x".repeat(281));
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(document.querySelector("#record-record")?.textContent).toContain(
    "1 character over the limit",
  );
  expect(box.getAttribute("aria-invalid")).toBe("true");
  expect(box.validity.customError).toBe(true);
});

it("opens the linked follow-up through the records service", async () => {
  await openFollowUp("viewer");
  expect(document.querySelector("#record-record")?.textContent).toContain(
    "Status: Open",
  );
});

it.each([
  { assignee: "another-owner", action: explainAction, status: "open" },
  { assignee: "viewer", action: undefined, status: "open" },
  { assignee: "viewer", action: explainAction, status: "done" },
])(
  "hides the explanation without an open, assigned and permitted follow-up",
  async ({ assignee, action, status }) => {
    await openFollowUp(assignee, action, status);
    expect(document.querySelector("#record-record textarea")).toBeNull();
  },
);

it("runs the offered action with the linked record and refreshes trend annotations", async () => {
  const writes: Request[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation((request) => {
    if (!(request instanceof Request)) throw new Error("Expected a Request");
    const path = new URL(request.url).pathname;
    if (path === "/api/auth/impersonation/context")
      return Promise.resolve(Response.json(null));
    if (request.method === "POST") {
      writes.push(request);
      return Promise.resolve(
        Response.json({ status: "done", record: { id: "record", version: 2 } }),
      );
    }
    if (path.endsWith("/history"))
      return Promise.resolve(Response.json({ records: [] }));
    if (path.endsWith("/count"))
      return Promise.resolve(Response.json({ unread_count: 0 }));
    return Promise.resolve(
      Response.json({
        notifications: [],
        messages: [],
        unread_count: 0,
        next_cursor: null,
      }),
    );
  });
  const { client } = await openFollowUp("viewer", explainAction);
  const trend = ["pages", "annotations", { metric: "sales", dataset: "shop" }];
  client.setQueryData(trend, []);
  const explanation = document.querySelector("#record-record textarea");
  const submit = document.querySelector<HTMLButtonElement>(
    "#record-record button[type=submit]",
  );
  if (!(explanation instanceof HTMLTextAreaElement) || !submit)
    throw new Error("Missing explanation form");
  expect(submit.disabled).toBe(true);
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value",
    )?.set?.call(explanation, "  A delivery missed the cut-off. ");
    explanation.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(submit.disabled).toBe(false);
  await act(async () => {
    submit.click();
    await vi.waitFor(() => {
      expect(client.getMutationCache().getAll()[0]?.state.status).toBe(
        "success",
      );
    });
    await new Promise<void>((resolve) => {
      notifyManager.schedule(resolve);
    });
  });
  expect(writes.map((request) => new URL(request.url).pathname)).toEqual([
    "/api/v1/actions/explain_sales",
  ]);
  expect(await writes[0]?.json()).toEqual({
    record_id: "record",
    fields: { text: "A delivery missed the cut-off." },
  });
  expect(client.getQueryState(trend)?.isInvalidated).toBe(true);
});
it("shows loading while the inbox arrives", async () => {
  await openAt("/inbox");
  expect(document.querySelector("main [data-loading]")).not.toBeNull();
});
it.each([403, 500])(
  "shows an inbox refusal or error for %s",
  async (status) => {
    await openAt("/inbox", (client) => {
      client
        .getQueryCache()
        .build(client, { queryKey: inboxQuery().queryKey })
        .setState({
          status: "error",
          error: new ApiError(status, "failed", "Cannot read inbox"),
        });
    });
    expect(document.querySelector("main [role=alert]")?.textContent).toContain(
      "Cannot read inbox",
    );
  },
);

it("keeps an unread metric distinct from a read metric and formats stored decimal values and dates", async () => {
  await openAt("/inbox", (client) => {
    putInbox(client, {
      notifications: [
        {
          kind: "alert",
          id: "unread",
          team: null,
          rule: "sales_down",
          severity: "warning",
          metric: "shop.sales",
          period: "2026-11-16",
          group: {},
          value: "1234.5",
          change: "-0.125",
          withheld: false,
          link: "/catalog/metrics/shop/sales",
          link_target: {
            kind: "metric",
            key: { dataset: "shop", name: "sales" },
          },
          follow_up: null,
          follow_up_type: null,
          created_at: "2026-11-24T12:00:00Z",
          read_at: null,
        },
        {
          kind: "alert",
          id: "read",
          team: null,
          rule: "sales_up",
          severity: "info",
          metric: "shop.sales",
          period: "2026-11-16",
          group: {},
          value: "1234.5",
          change: null,
          withheld: false,
          link: "/catalog/metrics/shop/sales",
          link_target: {
            kind: "metric",
            key: { dataset: "shop", name: "sales" },
          },
          follow_up: null,
          follow_up_type: null,
          created_at: "2026-11-23T12:00:00Z",
          read_at: "2026-11-24T12:00:00Z",
        },
      ],
      unread_count: 1,
      next_cursor: null,
    });
    client.setQueryData(metricQuery("shop.sales").queryKey, {
      name: "sales",
      dataset: "shop",
      format: "[$€]#,##0.00",
      label: null,
      tags: [],
      values: null,
      from_template: false,
    });
  });
  const unread = document.querySelector('[data-notification="unread"]');
  const read = document.querySelector('[data-notification="read"]');
  expect(unread?.querySelector("a")?.className).toContain("font-medium");
  expect(read?.querySelector("a")?.className).toContain("text-ink-secondary");
  expect(read?.className).toContain("text-ink-secondary");
  expect(read?.className).toContain("grid-cols-[minmax(0,1fr)_6rem]");
  expect(unread?.className).toContain("grid-cols-[minmax(0,1fr)_6rem]");
  const readAction = read?.querySelector("[data-notification-action]");
  const unreadAction = unread?.querySelector("[data-notification-action]");
  expect(readAction).not.toBeNull();
  expect(readAction?.children.length).toBe(0);
  expect(unreadAction?.querySelector("button")?.textContent).toBe("Mark read");
  expect(readAction?.className).toBe(unreadAction?.className);
  expect(document.body.textContent).toContain("Mark all read");
  expect(unread?.textContent).toContain("€1,234.50");
  expect(unread?.textContent).toContain("-12.50%");
  expect(unread?.textContent).toContain("16 Nov 2026");
  expect(document.body.textContent).toContain("Today");
  expect(document.body.textContent).toContain("Yesterday");
});

it("lists question events with their own icon and wording, linking to the question", async () => {
  const question = "3b0c1e7a-2d4f-4a6b-9c8d-1e2f3a4b5c6d";
  const notice = {
    kind: "question" as const,
    question_id: question,
    title: "Why did it drop?",
    resource_label: "Net sales",
    withheld: false,
    link: `/questions/${question}`,
    link_target: { kind: "question" as const, key: { id: question } },
    created_at: "2026-11-25T12:00:00Z",
    read_at: null,
  };
  await openAt("/inbox", (client) => {
    putInbox(client, {
      notifications: [
        { ...notice, id: "asked", event: "asked" as const },
        { ...notice, id: "answered", event: "answered" as const },
        { ...notice, id: "verified", event: "verified" as const },
        {
          ...notice,
          id: "hidden",
          event: "asked" as const,
          title: null,
          resource_label: null,
          withheld: true,
        },
      ],
      unread_count: 4,
      next_cursor: null,
    });
  });
  const row = (id: string) =>
    document.querySelector(`[data-notification="${id}"]`);
  const link = (id: string) => row(id)?.querySelector("a");
  expect(link("asked")?.textContent).toBe(
    "Asked about Net sales: Why did it drop?",
  );
  expect(link("answered")?.textContent).toBe("Answered: Why did it drop?");
  expect(link("verified")?.textContent).toBe("Verified: Why did it drop?");
  expect(link("asked")?.getAttribute("href")).toBe(`/questions/${question}`);
  expect(link("asked")?.querySelector("svg")).not.toBeNull();
  expect(link("hidden")?.textContent).toBe("A question you can no longer see");
  expect(row("hidden")?.textContent).not.toContain("Net sales");
  expect(
    row("asked")?.querySelector("[data-notification-action] button")
      ?.textContent,
  ).toBe("Mark read");
});

it("tells an admin which channel an alert did not reach, why and what to do", async () => {
  await openAt("/inbox", (client) => {
    putInbox(client, {
      notifications: [
        {
          kind: "delivery",
          id: "undelivered",
          alert: "sales_down",
          channel: "leadership",
          metric: "shop.sales",
          reason: "slack_channel_not_member",
          message: "The app is not in the channel. Add it in Slack.",
          uncertain: false,
          link: "/settings/alerts?alert=sales_down",
          link_target: { kind: "alert", key: { name: "sales_down" } },
          created_at: "2026-11-25T12:00:00Z",
          read_at: null,
        },
        {
          kind: "delivery",
          id: "unconfirmed",
          alert: "sales_down",
          channel: "leadership",
          metric: "shop.sales",
          reason: "timeout",
          message: "It is not known whether the message arrived.",
          uncertain: true,
          link: "/settings/alerts?alert=sales_down",
          link_target: { kind: "alert", key: { name: "sales_down" } },
          created_at: "2026-11-25T11:00:00Z",
          read_at: null,
        },
      ],
      unread_count: 2,
      next_cursor: null,
    });
  });
  const row = document.querySelector('[data-notification="undelivered"]');
  expect(row?.querySelector("a")?.textContent).toBe("Sales down");
  expect(row?.querySelector("a")?.getAttribute("href")).toBe(
    "/settings/alerts?alert=sales_down",
  );
  expect(row?.textContent).toContain("Slack channel leadership: not delivered");
  // Nobody knows whether this one arrived, so it is never called not delivered.
  const other = document.querySelector('[data-notification="unconfirmed"]');
  expect(other?.textContent).toContain(
    "Slack channel leadership: not confirmed",
  );
  expect(other?.textContent).not.toContain("not delivered");
  expect(row?.textContent).toContain(
    "The app is not in the channel. Add it in Slack.",
  );
  expect(
    row?.querySelector("[data-notification-action] button")?.textContent,
  ).toBe("Mark read");
});

it("shows an app's owner who gained a sensitive permission, and who was suspended before", async () => {
  const message =
    "Ada Example can now do this in Purchasing: Change costs. Ada Example changed their access. Bo Example was suspended shortly before.";
  await openAt("/inbox", (client) => {
    client.setQueryData(inboxCountQuery().queryKey, { unread_count: 1 });
    putInbox(client, {
      notifications: [
        {
          kind: "access",
          id: "gained",
          app: "purchasing",
          app_label: "Purchasing",
          permission: "change_cost",
          permission_label: "Change costs",
          people: ["Ada Example"],
          count: 1,
          by: "Ada Example",
          cause: "change",
          suspended: ["Bo Example"],
          suspended_count: 1,
          message,
          created_at: "2026-11-25T12:00:00Z",
          read_at: null,
        },
      ],
      unread_count: 1,
      next_cursor: null,
    });
  });
  expect(
    document.querySelector('[data-notification="gained"]')?.textContent,
  ).toContain(message);
});

it("shows a link the api resolved to the project's template as an external link, and a null link as text", async () => {
  const alert = (id: string, link: string | null) => ({
    kind: "alert" as const,
    id,
    team: null,
    rule: `sales_${id}`,
    severity: "warning" as const,
    metric: `shop.metric_${id}`,
    period: "2026-11-16",
    group: {},
    value: "10.25",
    change: null,
    withheld: false,
    link,
    link_target: {
      kind: "metric" as const,
      key: { dataset: "shop", name: `metric_${id}` },
    },
    follow_up: null,
    follow_up_type: null,
    created_at: "2026-11-25T12:00:00Z",
    read_at: null,
  });
  await openAt("/inbox", (client) =>
    putInbox(client, {
      notifications: [
        alert("ours", "/catalog/metrics/shop/metric_ours"),
        alert("theirs", "https://app.example.com/m/shop/metric_theirs"),
        alert("none", null),
      ],
      unread_count: 3,
      next_cursor: null,
    }),
  );
  const row = (id: string) =>
    document.querySelector(`[data-notification="${id}"]`);
  expect(row("ours")?.querySelector("a")?.getAttribute("href")).toBe(
    "/catalog/metrics/shop/metric_ours",
  );
  const theirs = row("theirs")?.querySelector("a");
  expect(theirs?.getAttribute("href")).toBe(
    "https://app.example.com/m/shop/metric_theirs",
  );
  expect(theirs?.getAttribute("rel")).toBe("noreferrer");
  expect(row("none")?.querySelector("a[title]")).toBeNull();
  expect(row("none")?.textContent).toContain("Metric none");
});

const breakdownRow = (id: string, country: string, readAt: string | null) => ({
  kind: "alert" as const,
  id,
  team: null,
  rule: "sales_down",
  severity: "warning" as const,
  metric: "shop.sales",
  period: "2026-11-16",
  group: { "dim_markets.country": country },
  value: "1234",
  change: "-0.12",
  withheld: false,
  link: "/catalog/metrics/shop/sales",
  link_target: {
    kind: "metric" as const,
    key: { dataset: "shop", name: "sales" },
  },
  follow_up: null,
  follow_up_type: null,
  created_at: "2026-11-25T12:00:00Z",
  read_at: readAt,
});
const withheldRow = (id: string) => ({
  ...breakdownRow(id, "", null),
  group: {},
  withheld: true,
  value: null,
  change: null,
});
const seedMetric = (client: QueryClient) =>
  client.setQueryData(metricQuery("shop.sales").queryKey, {
    name: "sales",
    dataset: "shop",
    format: "#,##0.00",
    label: null,
    tags: [],
    values: null,
    from_template: false,
  });
const message = (ids: string[], unread = ids.length) => ({
  rule: "sales_down",
  period: "2026-11-16",
  ids,
  unread,
});
const seedGrouped = (
  client: QueryClient,
  answer: Omit<Inbox, "messages"> & { messages?: Inbox["messages"] },
) => {
  seedMetric(client);
  return client.setQueryData(inboxQuery().queryKey, answer);
};

it("shows the rows of one alert and period as one entry, each value first, and counts plain values when one is withheld", async () => {
  await openAt("/inbox", (client) => {
    seedGrouped(client, {
      notifications: [
        breakdownRow("dk", "Denmark", null),
        withheldRow("hidden"),
        breakdownRow("no", "Norway", "2026-11-25T13:00:00Z"),
      ],
      messages: [message(["dk", "hidden", "no"], 2)],
      unread_count: 2,
      next_cursor: null,
    });
  });
  const entries = document.querySelectorAll("[data-inbox-message]");
  expect(entries.length).toBe(1);
  expect(
    entries[0]?.querySelector("[data-inbox-count-values]")?.textContent,
  ).toBe("3 values");
  expect(
    [...document.querySelectorAll("[data-notification]")].map((node) =>
      node.getAttribute("data-notification"),
    ),
  ).toEqual(["dk", "hidden", "no"]);
  const dk = document.querySelector('[data-notification="dk"]');
  expect(dk?.querySelector("[data-inbox-value-name]")?.textContent).toBe(
    "Denmark",
  );
  expect(dk?.textContent).toContain("Denmark 1,234.00 (-12.00%)");
  expect(dk?.textContent).not.toContain("Country");
  const button = (id: string) =>
    document.querySelector(`[data-notification="${id}"] button`);
  expect(button("dk")?.textContent).toBe("Mark read");
  expect(button("dk")?.getAttribute("aria-label")).toBe("Mark Denmark read");
  expect(button("hidden")?.getAttribute("aria-label")).toBe(
    "Mark value 2 read",
  );
  expect(button("no")).toBeNull();
});

it("says when a value of an earlier day fired, under the day of the newest", async () => {
  await openAt("/inbox", (client) => {
    seedGrouped(client, {
      notifications: [
        breakdownRow("dk", "Denmark", null),
        breakdownRow("se", "Sweden", null),
        {
          ...breakdownRow("no", "Norway", null),
          created_at: "2026-11-23T12:00:00Z",
        },
        {
          ...breakdownRow("fi", "Finland", null),
          created_at: "2026-11-18T12:00:00Z",
        },
      ],
      messages: [message(["dk", "se", "no", "fi"])],
      unread_count: 4,
      next_cursor: null,
    });
  });
  expect(document.querySelectorAll("[data-inbox-day]").length).toBe(1);
  expect(document.querySelector("[data-inbox-count-values]")?.textContent).toBe(
    "4 countries",
  );
  expect(
    [...document.querySelectorAll("[data-inbox-fired]")].map((node) => [
      node.closest("[data-notification]")?.getAttribute("data-notification"),
      node.textContent,
    ]),
  ).toEqual([
    ["no", "yesterday"],
    ["fi", "18 Nov 2026"],
  ]);
});

it("shows an alert edited within its period as two entries, each with its own severity", async () => {
  const critical = { severity: "critical" as const };
  await openAt("/inbox", (client) => {
    seedGrouped(client, {
      notifications: [
        breakdownRow("dk", "Denmark", null),
        { ...breakdownRow("no", "Norway", null), ...critical },
        breakdownRow("se", "Sweden", null),
        { ...breakdownRow("fi", "Finland", null), ...critical },
      ],
      messages: [message(["dk", "se"]), message(["no", "fi"])],
      unread_count: 4,
      next_cursor: null,
    });
  });
  expect(
    [...document.querySelectorAll("[data-inbox-message]")].map((entry) => [
      entry
        .querySelector("[data-inbox-severity]")
        ?.getAttribute("data-inbox-severity"),
      [...entry.querySelectorAll("[data-notification]")].map((row) =>
        row.getAttribute("data-notification"),
      ),
    ]),
  ).toEqual([
    ["warning", ["dk", "se"]],
    ["critical", ["no", "fi"]],
  ]);
});

it("says the count is for this page when the breakdown can continue", async () => {
  await openAt("/inbox", (client) => {
    seedGrouped(client, {
      notifications: [
        breakdownRow("dk", "Denmark", null),
        breakdownRow("se", "Sweden", null),
      ],
      messages: [message(["dk", "se"])],
      unread_count: 2,
      next_cursor: "se",
    });
  });
  expect(document.querySelector("[data-inbox-count-values]")?.textContent).toBe(
    "2 countries on this page",
  );
});

it("lists each row on its own when the answer has no messages", async () => {
  await openAt("/inbox", (client) => {
    seedGrouped(client, {
      notifications: [
        breakdownRow("dk", "Denmark", null),
        breakdownRow("se", "Sweden", null),
      ],
      unread_count: 2,
      next_cursor: null,
    });
  });
  expect(document.querySelector("[data-inbox-message]")).toBeNull();
  expect(document.querySelectorAll("[data-notification]").length).toBe(2);
  expect(
    document.querySelector('[data-notification="dk"] button')?.textContent,
  ).toBe("Mark read");
});

it("still shows a row that no message lists, as a single entry in order", async () => {
  await openAt("/inbox", (client) => {
    seedGrouped(client, {
      notifications: [
        breakdownRow("dk", "Denmark", null),
        breakdownRow("se", "Sweden", null),
        breakdownRow("no", "Norway", null),
      ],
      messages: [message(["dk", "se"])],
      unread_count: 3,
      next_cursor: null,
    });
  });
  expect(document.querySelectorAll("[data-inbox-message]").length).toBe(1);
  const no = document.querySelector('[data-notification="no"]');
  expect(no).not.toBeNull();
  expect(no?.closest("[data-inbox-message]")).toBeNull();
  expect(no?.textContent).toContain("Country: Norway");
});

it("shows a single row as it always did, with no headline of values", async () => {
  await openAt("/inbox", (client) => {
    seedMetric(client);
    putInbox(client, {
      notifications: [breakdownRow("dk", "Denmark", null)],
      unread_count: 1,
      next_cursor: null,
    });
  });
  expect(document.querySelector("[data-inbox-message]")).toBeNull();
  const row = document.querySelector('[data-notification="dk"]');
  expect(row?.querySelector("button")?.textContent).toBe("Mark read");
  expect(row?.querySelector("button")?.getAttribute("aria-label")).toBeNull();
  expect(row?.textContent).toContain("1,234.00 (-12.00%)");
});

it("marks one value read without touching the others", async () => {
  const posts: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
    const request = input as Request;
    posts.push(`${request.method} ${new URL(request.url).pathname}`);
    return Promise.resolve(new Response(null, { status: 204 }));
  });
  await openAt("/inbox", (client) => {
    seedGrouped(client, {
      notifications: [
        breakdownRow("dk", "Denmark", null),
        breakdownRow("se", "Sweden", null),
      ],
      messages: [message(["dk", "se"])],
      unread_count: 2,
      next_cursor: null,
    });
  });
  const button = document.querySelector<HTMLButtonElement>(
    '[data-notification="se"] button',
  );
  await act(async () => {
    button?.click();
    await vi.waitFor(() => {
      expect(posts).toContain("POST /api/v1/me/notifications/se/read");
    });
  });
  expect(posts.filter((request) => request.startsWith("POST"))).toEqual([
    "POST /api/v1/me/notifications/se/read",
  ]);
});

it("says under an alert that its Slack message did not arrive, and why", async () => {
  const one = {
    kind: "alert" as const,
    team: null,
    rule: "sales",
    severity: "warning" as const,
    metric: "shop.sales",
    period: "2026-11-16",
    value: null,
    change: null,
    withheld: true,
    link: null,
    link_target: { kind: "inbox" as const, key: {} },
    follow_up: null,
    follow_up_type: null,
    created_at: "2026-11-25T12:00:00Z",
    read_at: null,
  };
  const failed = {
    channel: "slack" as const,
    reason: "slack_user_not_found",
    message: "Slack has no account with your address.",
    uncertain: false,
  };
  await openAt("/inbox", (client) => {
    client.setQueryData(inboxQuery().queryKey, {
      notifications: [
        { ...one, id: "1", group: {} },
        { ...one, id: "2", group: {}, rule: "costs" },
        { ...one, id: "3", group: {}, rule: "costs" },
        { ...one, id: "4", group: {}, rule: "quiet" },
      ],
      messages: [
        {
          rule: "sales",
          period: one.period,
          ids: ["1"],
          unread: 1,
          undelivered: [failed],
        },
        {
          rule: "costs",
          period: one.period,
          ids: ["2", "3"],
          unread: 2,
          undelivered: [
            { ...failed, channel: "email" as const, uncertain: true },
          ],
        },
        { rule: "quiet", period: one.period, ids: ["4"], unread: 1 },
      ],
      unread_count: 4,
      next_cursor: null,
    });
  });
  expect(
    document.querySelector('[data-notification="1"] [data-undelivered]')
      ?.textContent,
  ).toBe("Slack: not delivered. Slack has no account with your address.");
  const grouped = document.querySelector("[data-inbox-message]");
  expect(grouped?.querySelectorAll("[data-undelivered]")).toHaveLength(1);
  expect(grouped?.textContent).toContain("Email: not confirmed.");
  expect(
    document.querySelector('[data-notification="4"] [data-undelivered]'),
  ).toBeNull();
});
