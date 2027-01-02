import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "../api/client";
import { type Connection, connectionsQuery } from "../admin/data";
import { OwnAssistants, whenDone } from "./assistants";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const claude: Connection = {
  id: "consent_1",
  kind: "oauth_client",
  person: { id: "u-1", email: "robin@example.com" },
  client: { id: "https://claude.ai/oauth/metadata.json", name: "Claude" },
  scopes: ["metrics:read", "alerts:write", "apps:use"],
  created_at: "2026-12-03T10:00:00.000Z",
  last_used_at: "2026-12-24T10:00:00.000Z",
  expires_at: "2027-01-02T10:00:00.000Z",
  revoke: "",
  apps: [
    { name: "purchasing", label: "Purchasing", asks: true, level: "look" },
    { name: "stock", label: "Stock counts", asks: false, level: "off" },
  ],
  recent: [
    {
      what: "Stock on hand",
      where: "Purchasing",
      outcome: "refused",
      at: "2026-12-22T09:12:00.000Z",
    },
  ],
};
let container: HTMLElement;
let root: Root;
let sent: object[];
let answer: () => object;
beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  sent = [];
  answer = () => ({
    data: { app: "purchasing", level: "ask" },
    response: new Response(),
  });
  vi.spyOn(api, "GET").mockImplementation((() =>
    Promise.resolve({
      data: {
        connections: [claude],
        service_account_credentials: [],
        truncated: false,
      },
      response: new Response(),
    })) as never);
  vi.spyOn(api, "PUT").mockImplementation(((path: string, init: object) => {
    sent.push({ path, ...init });
    return Promise.resolve(answer());
  }) as never);
});
afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  vi.restoreAllMocks();
});
const show = (connections: Connection[]) => {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity } },
  });
  client.setQueryData(connectionsQuery(true).queryKey, {
    connections,
    service_account_credentials: [],
    truncated: false,
  });
  act(() => {
    root.render(
      <QueryClientProvider client={client}>
        <OwnAssistants />
      </QueryClientProvider>,
    );
  });
};
const group = (label: string) => {
  const found = container.querySelector(`[aria-label="${label}"]`);
  if (found === null) throw new Error(`No switch for ${label}`);
  return [...found.querySelectorAll("label")].map((each) => ({
    words: each.textContent,
    input: each.querySelector("input") as HTMLInputElement,
  }));
};

it("says who the assistant is, what it may do and what it did last", () => {
  show([claude]);
  const text = container.textContent;
  for (const said of [
    "claude.ai",
    "Connected 3 Dec 2026",
    "Ends 2 Jan 2027",
    "Metrics, pages and reports",
    "Manage personal alerts",
    "Stock on hand",
    "Purchasing · Not allowed",
  ])
    expect(text).toContain(said);
  expect(
    group("Purchasing").map(({ words, input }) => [words, input.checked]),
  ).toEqual([
    ["Off", false],
    ["Look", true],
    ["Look and ask", false],
  ]);
  expect(group("Stock counts").map(({ words }) => words)).toEqual([
    "Off",
    "Look",
  ]);
});

it("says beside a service outside, and there alone, that it is sent what is typed", () => {
  show([
    {
      ...claude,
      apps: [
        { name: "purchasing", label: "Purchasing", asks: true, level: "look" },
        {
          name: "shop",
          label: "The shop",
          asks: false,
          sends_out: true,
          level: "off",
        },
      ],
    },
  ]);
  const said = "Look also sends what the assistant types to The shop.";
  expect(container.textContent.split("Look also sends")).toHaveLength(2);
  const shop = container.querySelector('[aria-label="The shop"]');
  const id = shop?.getAttribute("aria-describedby") ?? "";
  expect(document.getElementById(id)?.textContent).toBe(said);
  expect(
    container
      .querySelector('[aria-label="Purchasing"]')
      ?.hasAttribute("aria-describedby"),
  ).toBe(false);
});

it("stores a level as soon as it is pressed", async () => {
  show([claude]);
  await act(async () => {
    group("Purchasing")[2]?.input.click();
    await vi.waitFor(() => {
      expect(sent).toHaveLength(1);
    });
  });
  expect(sent).toEqual([
    {
      path: "/api/v1/me/connections/{id}/apps/{app}",
      params: { path: { id: "consent_1", app: "purchasing" } },
      body: { level: "ask" },
    },
  ]);
});

it("goes back to what is stored, with the api's words, when it is refused", async () => {
  answer = () => ({
    error: {
      error: "assistants.choice_refused",
      message: "An assistant cannot be given that.",
    },
    response: new Response(null, { status: 400 }),
  });
  show([claude]);
  await act(async () => {
    group("Purchasing")[2]?.input.click();
    await vi.waitFor(() => {
      expect(container.textContent).toContain(
        "An assistant cannot be given that.",
      );
    });
  });
  expect(group("Purchasing")[1]?.input.checked).toBe(true);
});

it("writes a name an assistant gave itself as plain text, and says that nobody checked it", () => {
  const name = '<a href="https://evil.example">Claude</a> **now**';
  show([{ ...claude, client: { id: "client_1", name } }]);
  expect(container.querySelector("a")).toBeNull();
  expect(container.querySelector("h2 bdi")?.textContent).toBe(name);
  expect(container.textContent).toContain("Name not checked");
});

it("asks to connect again where the connection may have no apps", () => {
  const old = { ...claude, scopes: ["metrics:read"] };
  delete old.apps;
  show([old]);
  expect(container.querySelector('[role="radiogroup"]')).toBeNull();
  expect(container.textContent).toContain("Connect it again");
});

it("says when in UTC, near days by name", () => {
  const now = new Date("2026-12-24T00:30:00.000Z");
  expect(whenDone("2026-12-24T00:02:00.000Z", now)).toBe("Today 00:02");
  expect(whenDone("2026-12-23T16:20:00.000Z", now)).toBe("Yesterday 16:20");
  expect(whenDone("2026-12-18T15:40:00.000Z", now)).toBe("18 Dec 15:40");
  expect(whenDone("2025-12-18T15:40:00.000Z", now)).toBe("18 Dec 2025 15:40");
});

it("says how what it asked for stands, with a link to what still waits", async () => {
  const id = "11111111-1111-4111-8111-111111111111";
  const asked = (key: string, state: "waiting" | "declined") => ({
    what: `Asked to approve purchase order ${key}`,
    where: null,
    outcome: "ok" as const,
    at: `2026-12-24T1${state === "waiting" ? "4" : "2"}:02:00.000Z`,
    request: { id, state },
  });
  // Without it the page reads again at once, and the answer replaces these.
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity } },
  });
  client.setQueryData(connectionsQuery(true).queryKey, {
    connections: [
      {
        ...claude,
        recent: [asked("PO-1042", "waiting"), asked("PO-1038", "declined")],
      },
    ],
    service_account_credentials: [],
    truncated: false,
  });
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <OwnAssistants />
      </QueryClientProvider>,
    );
    await Promise.resolve();
  });
  const link = container.querySelector(`a[href="/requests/${id}"]`);
  expect(link?.textContent).toBe("Waiting for you");
  expect(container.textContent).toContain(
    "Asked to approve purchase order PO-1042Waiting for you",
  );
  expect(container.textContent).toContain(
    "Asked to approve purchase order PO-1038You declined",
  );
});
