import type { QueryClient } from "@tanstack/react-query";
import { afterEach, expect, it } from "vitest";
import { ApiError } from "../api/client";
import type { ShellApp } from "../apps/contract";
import { type OwnWork, workQuery } from "../apps/work";
import { shellQuery, type Shell } from "../pages/data";
import { close, openAt, SHELL } from "../pages/test-open";
import { viewingQuery } from "../shell/viewing";
import { type OwnRequest, requestsQuery } from "../requests/data";
import { inboxCountQuery, inboxQuery } from "./data";

afterEach(close);

const app = (name: string, label: string): ShellApp => ({
  name,
  label,
  origin: `https://${name}.example.com`,
  version: "v1",
  screens: [{ name: "orders", label: "Orders", icon: null, path: "/orders" }],
  permissions: [],
  labels: {},
  actions: [],
  reads: [],
  records: [],
  pages: [],
  opens: {},
});
const WITH_APPS: Shell = {
  ...SHELL,
  apps: [app("purchasing", "Purchasing"), app("leave", "Leave")],
};
const item = (
  of: Partial<OwnWork["items"][number]>,
): OwnWork["items"][number] => ({
  app: "purchasing",
  app_label: "Purchasing",
  work: "order_to_approve",
  label: "Order to approve",
  screen: "orders",
  title: "PO-1042 to Example Supplier",
  due: null,
  open: { name: "order", key: "PO-1042" },
  link: "/apps/purchasing/orders/PO-1042",
  ...of,
});
const WORK: OwnWork = {
  items: [
    item({ due: "2027-01-04" }),
    item({
      app: "leave",
      app_label: "Leave",
      work: "leave_to_approve",
      label: "Leave to approve",
      title: "Two days in January",
      link: "/apps/leave/requests?id=7",
    }),
    item({ title: "PO-1043", link: "/apps/purchasing/orders/PO-1043" }),
  ],
  counts: [
    { app: "purchasing", screen: "orders", count: 2 },
    { app: "leave", screen: "orders", count: 1 },
  ],
};

const openInbox = (
  seed: (client: QueryClient) => void,
  shell: Shell = WITH_APPS,
  address = "/inbox",
) =>
  openAt(address, (client) => {
    client.setQueryData(shellQuery.queryKey, structuredClone(shell));
    client.setQueryData(inboxQuery().queryKey, {
      notifications: [],
      messages: [],
      unread_count: 0,
      next_cursor: null,
    });
    seed(client);
  });
const waiting = () => document.querySelector("[data-inbox-waiting]");

it("lists what waits by app, each piece with its kind, its day and the app's screen", async () => {
  await openInbox((client) => {
    client.setQueryData(workQuery.queryKey, WORK);
  });
  expect(waiting()?.querySelector("h2")?.textContent).toBe("Waiting for you");
  // No box says that there is nothing here, below what waits.
  expect(document.querySelector("main")?.textContent).not.toContain(
    "No alerts yet",
  );
  const groups = [...(waiting()?.querySelectorAll("tbody") ?? [])];
  expect(
    groups.map((group) => [
      group.querySelector(".table-group")?.textContent,
      [...group.querySelectorAll("a")].map((link) => [
        link.textContent,
        link.getAttribute("href"),
      ]),
    ]),
  ).toEqual([
    [
      "Purchasing",
      [
        ["PO-1042 to Example Supplier", "/apps/purchasing/orders/PO-1042"],
        ["PO-1043", "/apps/purchasing/orders/PO-1043"],
      ],
    ],
    ["Leave", [["Two days in January", "/apps/leave/requests?id=7"]]],
  ]);
  expect(groups[0]?.textContent).toContain("Order to approve");
  const due = waiting()?.querySelectorAll("time") ?? [];
  expect([...due].map((day) => day.textContent)).toEqual(["4 Jan 2027"]);
  expect(waiting()?.querySelector("[data-waiting-cut]")).toBeNull();
});

it("says how many wait when the list holds only the first", async () => {
  await openInbox((client) => {
    client.setQueryData(workQuery.queryKey, {
      ...WORK,
      counts: [{ app: "purchasing", screen: "orders", count: 340 }],
    });
  });
  expect(waiting()?.querySelector("[data-waiting-cut]")?.textContent).toBe(
    "The first 3 of 340, the earliest due first.",
  );
});

it("is absent when nothing waits", async () => {
  await openInbox((client) => {
    client.setQueryData(workQuery.queryKey, { items: [], counts: [] });
  });
  expect(waiting()).toBeNull();
  expect(document.querySelector("main")?.textContent).toContain(
    "No alerts yet",
  );
});

it("says that it is loading", async () => {
  await openInbox(() => undefined);
  expect(waiting()?.querySelector("[data-loading]")?.textContent).toContain(
    "Loading what waits for you",
  );
});

it("says why it could not be read, beside the alerts, and offers another try", async () => {
  await openInbox((client) => {
    client
      .getQueryCache()
      .build(client, { queryKey: workQuery.queryKey })
      .setState({
        status: "error",
        error: new ApiError(503, "unavailable", "The work could not be read."),
      });
  });
  expect(waiting()?.querySelector("[role=alert]")?.textContent).toContain(
    "The work could not be read.",
  );
  expect(waiting()?.querySelector("button")?.textContent).toBe("Try again");
  expect(document.querySelector("main")?.textContent).toContain(
    "No alerts yet",
  );
});

it("is absent without an app, on older alerts and while viewing as someone else", async () => {
  const seed = (client: QueryClient) => {
    client.setQueryData(workQuery.queryKey, WORK);
  };
  await openInbox(seed, SHELL);
  expect(waiting()).toBeNull();
  close();
  await openInbox(seed, WITH_APPS, "/inbox?cursor=older");
  expect(waiting()).toBeNull();
  close();
  await openInbox((client) => {
    seed(client);
    client.setQueryData(viewingQuery.queryKey, "ended");
  });
  expect(waiting()).toBeNull();
});

const REQUEST: OwnRequest = {
  id: "11111111-1111-4111-8111-111111111111",
  label: "Approve purchase order",
  key: "PO-1042",
  asked_by: {
    name: "Claude",
    kind: "assistant",
    host: "claude.ai",
    not_checked: false,
  },
  expires_at: "2026-11-25T10:02:00.000Z",
  in: { name: "purchasing", label: "Purchasing" },
};
const note = () => document.querySelector("main .page-note")?.textContent;

it("holds what an assistant asks for beside the work of its app, first and due by the hour", async () => {
  await openInbox((client) => {
    client.setQueryData(workQuery.queryKey, WORK);
    client.setQueryData(requestsQuery.queryKey, { requests: [REQUEST] });
    client.setQueryData(inboxCountQuery().queryKey, { unread_count: 2 });
  });
  const [purchasing] = [...(waiting()?.querySelectorAll("tbody") ?? [])];
  const [first] = [...(purchasing?.querySelectorAll("a") ?? [])];
  expect([first?.textContent, first?.getAttribute("href")]).toEqual([
    "Approve purchase order PO-1042",
    `/requests/${REQUEST.id}`,
  ]);
  expect(purchasing?.querySelectorAll("a")).toHaveLength(3);
  const row = first?.closest("tr")?.textContent;
  expect(row).toContain("Asked by Claude");
  expect(row).toMatch(/Tomorrow \d\d:02/u);
  expect(note()).toBe(
    "What waits for you, then what fired, newest first. Your rules and how alerts reach you are in Settings.",
  );
  // One number behind the bell: what is unread, and what waits for an answer.
  const bell = document.querySelector("[data-alerts-bell]");
  expect(bell?.querySelector("[data-inbox-count]")?.textContent).toBe("3");
  expect(bell?.getAttribute("aria-label")).toBe(
    "Alerts, 2 unread, 1 waiting for you",
  );
});

it("holds it for a person without an app too, and says today's words where nothing waits", async () => {
  await openInbox((client) => {
    client.setQueryData(requestsQuery.queryKey, { requests: [REQUEST] });
  }, SHELL);
  expect(waiting()?.querySelectorAll("a")).toHaveLength(1);
  close();
  await openInbox((client) => {
    client.setQueryData(requestsQuery.queryKey, { requests: [] });
    client.setQueryData(inboxCountQuery().queryKey, { unread_count: 0 });
  }, SHELL);
  expect(waiting()).toBeNull();
  expect(note()).toBe(
    "What fired for you, newest first. Your rules and how alerts reach you are in Settings.",
  );
  expect(document.querySelector("[data-inbox-count]")).toBeNull();
});

it("names a key and a client by the marks that are in them", async () => {
  await openInbox((client) => {
    client.setQueryData(requestsQuery.queryKey, {
      requests: [
        {
          ...REQUEST,
          key: "PO\u202E1",
          asked_by: { ...REQUEST.asked_by, name: "Cla\u202Eude" },
        },
      ],
    });
  }, SHELL);
  expect(waiting()?.textContent).not.toContain("\u202E");
});
