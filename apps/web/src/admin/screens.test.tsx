import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { api, ApiError } from "../api/client";
import { viewingQuery } from "../shell/viewing";
import {
  assignmentsQuery,
  changeAccess,
  testAccess,
  type Assignment,
} from "./access";
import { Refused } from "./ui";
import { routeTree } from "../router";
import { brandQuery, parseBrand } from "../shell/brand";
import { DEFAULT_LOOK } from "../shell/brand-look.fixture";
import { meQuery } from "../shell/theme";
import { stamp } from "./ui";
import { finishSignOut } from "../settings/connections";
import { SHARED_FILTERS_KEY, writeShared } from "../pages/shared-filters";
import { readTeam, teamsQuery } from "../api/curation";
import { treeQuery } from "../api/catalog";
import { reportsQuery } from "../reports/data";

vi.mock("../api/curation", async (importOriginal) => {
  const actual: typeof import("../api/curation") = await importOriginal();
  return { ...actual, readTeam: vi.fn(actual.readTeam) };
});

// The admin calls keep their real behaviour unless a test answers one itself.
vi.mock("./access", async (importOriginal) => {
  const actual: typeof import("./access") = await importOriginal();
  return {
    ...actual,
    changeAccess: vi.fn(actual.changeAccess),
    testAccess: vi.fn(actual.testAccess),
  };
});
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
vi.stubGlobal("matchMedia", () => ({ matches: false }));
let root: Root | undefined;
let client: QueryClient;
afterEach(() => {
  act(() => root?.unmount());
  client.clear();
  document.body.replaceChildren();
  vi.clearAllMocks();
});
const screens = [
  [
    "/settings/connections",
    ["connections", "own"],
    { connections: [], service_account_credentials: [], truncated: false },
  ],
  [
    "/admin/connections",
    ["connections", "all"],
    { connections: [], service_account_credentials: [], truncated: false },
  ],
  ["/admin/people", ["people"], { people: [], complete: true }],
  ["/admin/curation", teamsQuery.queryKey, []],
  ["/admin/service-accounts", ["service-accounts"], { service_accounts: [] }],
  ["/admin/audit", ["audit", {}], { events: [], next_cursor: null }],
] as const;

it.each([{ key: treeQuery.queryKey }, { key: reportsQuery.queryKey }])(
  "shows a failed curation label source $key instead of invented labels",
  async ({ key }) => {
    await open("/admin/curation?team=admin", key, null, "503", [
      [teamsQuery.queryKey, []],
      [
        ["curation", "team", "admin"],
        {
          sections: [
            {
              role: "admin",
              heading: null,
              revision: "0",
              items: [],
              declared: true,
            },
          ],
        },
      ],
    ]);
    expect(
      document.querySelector('main [role="alert"]')?.textContent,
    ).toContain("Ask your admin.");
    expect(document.querySelector('input[name="target"]')).toBeNull();
  },
);

it("drops an unavailable slot that disappeared when the person reloads", async () => {
  const unavailable = {
    id: "123e4567-e89b-42d3-a456-426614174000",
    label: "Unavailable" as const,
    position: 1,
    unavailable: true as const,
  };
  vi.mocked(readTeam).mockResolvedValue({
    fallback: false,
    sections: [
      {
        role: "admin",
        heading: null,
        revision: "1",
        item_count: 0,
        items: [],
        declared: true,
      },
    ],
    next_cursor: null,
  });
  await open("/admin/curation?team=admin", teamsQuery.queryKey, [], "success", [
    [
      treeQuery.queryKey,
      {
        bridge: null,
        domains: [],
        datasets: [],
        terms: [],
        truncated: false,
        catalog: { git_sha: "abc1234", synced_at: "2026-10-30T10:00:00Z" },
      },
    ],
    [reportsQuery.queryKey, []],
    [
      ["curation", "team", "admin"],
      {
        sections: [
          {
            role: "admin",
            heading: null,
            revision: "0",
            item_count: 1,
            declared: true,
            items: [unavailable],
          },
        ],
      },
    ],
  ]);

  expect(document.querySelector("tbody")?.textContent).toContain("Unavailable");
  const reload = [...document.querySelectorAll("button")].find(
    (button) => button.textContent === "Reload team",
  );
  expect(reload).toBeDefined();
  await act(() => {
    reload?.click();
    return Promise.resolve();
  });
  expect(document.querySelector("tbody")).toBeNull();
  expect(document.querySelector("main")?.textContent).toContain("No items yet");
});
async function open(
  path: string,
  key: readonly unknown[],
  data: unknown,
  state = "success",
  more: readonly (readonly [readonly unknown[], unknown])[] = [],
) {
  client = new QueryClient({
    defaultOptions: {
      queries: { staleTime: Infinity, enabled: false, retry: false },
    },
  });
  client.setQueryData(
    brandQuery.queryKey,
    parseBrand({
      name: "Acme",
      paths: {},
      ...DEFAULT_NUMBER_BRAND,
      ...DEFAULT_LOOK,
    }),
  );
  client.setQueryData(meQuery.queryKey, {
    kind: "person",
    id: "dev-person",
    name: "Development person",
    email: "dev@metrics-book.test",
    may_admin: true,
    access_version: "v1",
    theme: "system",
  });
  client.setQueryData(assignmentsQuery.queryKey, {
    assignments: [],
    complete: true,
  });
  for (const [other, value] of more) client.setQueryData(other, value);
  if (state === "success") client.setQueryData(key, data);
  else if (state !== "pending")
    client
      .getQueryCache()
      .build(client, { queryKey: key })
      .setState({
        status: "error",
        data: undefined,
        error: new ApiError(Number(state), "refused", "Ask your admin."),
        errorUpdatedAt: Date.now(),
      });
  const router = createRouter({
    routeTree,
    context: { queryClient: client },
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  await act(async () => {
    root = createRoot(document.body.appendChild(document.createElement("div")));
    root.render(
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    await router.load();
  });
  return router;
}
it.each(screens)(
  "shows supported empty, loading and error states on %s",
  async (path, key, data) => {
    for (const state of path === "/settings/connections"
      ? ["success", "pending", "503"]
      : ["success", "pending", "403", "503"]) {
      await open(path, key, data, state);
      expect(document.querySelector("h1")?.textContent).toBeTruthy();
      if (state === "success")
        expect(
          document.querySelector("main [data-empty-state]"),
        ).not.toBeNull();
      else if (state === "pending")
        expect(document.querySelector("main [data-loading]")).not.toBeNull();
      else {
        expect(
          document.querySelector("main [role=alert]")?.textContent,
        ).toContain("Ask your admin.");
        expect(
          document.querySelector("main [role=alert] code")?.textContent,
        ).toBe("refused");
      }
      if (path === "/admin/curation")
        expect(
          document.querySelector('nav[aria-label="Breadcrumb"]')?.textContent,
        ).toContain("PeopleTeams");
      act(() => root?.unmount());
      root = undefined;
      client.clear();
      document.body.replaceChildren();
    }
  },
);
it("marks unverified and unknown denials as unproven rather than a person's own attempt", async () => {
  await open("/admin/people", ["people"], {
    people: [false, null, true].map((verified) => ({
      email: `${String(verified)}@example.test`,
      id: null,
      roles: [],
      rules: [],
      rule_matches: [],
      verified,
      decision: "deny",
      access_now: null,
      last_sign_in: "2026-11-02T19:54:28Z",
    })),
    complete: true,
  });
  const rows = document.querySelectorAll('table[aria-label="People"] tbody tr');
  const cells = (row: number) => rows[row]?.querySelectorAll("th, td") ?? [];
  expect(cells(0)[3]?.textContent).toContain("Refused at sign-in, unverified");
  expect(cells(1)[3]?.textContent).toContain("Refused at sign-in, unverified");
  expect(cells(0)[3]?.textContent).toContain(
    "this may not have been this person",
  );
  expect(cells(2)[3]?.textContent).toContain("Refused at sign-in");
  expect(cells(2)[3]?.textContent).not.toContain("unverified");
  // A past sign-in's decision is history; Status says only what holds now.
  for (const row of [0, 1, 2])
    expect(cells(row)[4]?.textContent).toContain("No account yet");
});

it("shows what holds now in Status and a past sign-in's decision only as history", async () => {
  const person = (
    email: string,
    decision: string,
    access_now: string | null,
    suspended = false,
  ) => ({
    id: email,
    email,
    verified: true,
    suspended,
    roles: [],
    rules: [],
    rule_matches: [],
    decision,
    access_now,
    last_sign_in: "2026-11-02T19:54:28Z",
  });
  await open("/admin/people", ["people"], {
    people: [
      person("granted@example.test", "deny", "allow"),
      person("revoked@example.test", "allow", "deny"),
      person("held@example.test", "allow", "deny", true),
    ],
    complete: true,
  });
  const rows = document.querySelectorAll('table[aria-label="People"] tbody tr');
  const cell = (row: number, column: number) =>
    rows[row]?.querySelectorAll("th, td")[column]?.textContent;
  expect(cell(0, 3)).toContain("Refused at sign-in");
  expect(cell(0, 4)).toBe("Allowed now");
  expect(cell(1, 3)).toContain("Allowed at sign-in");
  expect(cell(1, 4)).toBe("Refused now");
  expect(cell(2, 4)).toContain("Suspended");
  expect(cell(2, 4)).not.toContain("Refused now");
});

it("searches people by email address and role, in the address", async () => {
  const person = (email: string, roles: string[]) => ({
    email,
    verified: true,
    roles,
    rules: [],
    rule_matches: [],
    decision: "allow",
    last_sign_in: null,
  });
  const router = await open("/admin/people?q=ADMIN%20ann", ["people"], {
    people: [
      person("ann@example.test", ["admin"]),
      person("ann@other.test", ["viewer"]),
      person("bo@example.test", ["admin"]),
    ],
    complete: false,
  });
  const table = () =>
    document.querySelector('table[aria-label="People"]')?.textContent;
  expect(table()).toContain("ann@example.test");
  expect(table()).not.toContain("ann@other.test");
  expect(table()).not.toContain("bo@example.test");
  expect(
    [...document.querySelectorAll("button")].filter(
      (button) => button.textContent === "Check access",
    ),
  ).toHaveLength(1);
  expect(document.body.textContent).toContain(
    "Only the first 2,000 people, by email address, are listed and searched.",
  );
  await act(async () => {
    await router.navigate({ to: "/admin/people", search: { q: "nobody" } });
  });
  expect(table()).toBeUndefined();
  expect(document.body.textContent).toContain("Nobody matches this search");
  expect(
    document.querySelector<HTMLInputElement>('input[type="search"]')?.value,
  ).toBe("nobody");
});
const TESTED = {
  first_sign_in_requires: ["email_verified" as const],
  definite: false,
  summary:
    "With verified email/domain, possible roles: viewer. Provider and group requirements still apply as listed.",
  rules: [
    {
      rule: 1,
      assignment_id: "00000000-0000-4000-8000-0000000000a1",
      outcome: "conditional" as const,
      matcher: { domain: "example.test" },
      roles: ["viewer"],
      attributes: {},
      requires: ["verified_email"],
    },
    {
      rule: 2,
      outcome: "no_match" as const,
      matcher: { email: "other@example.test" },
      roles: ["admin"],
      attributes: {},
      requires: [],
    },
  ],
};
const askAddress = (address: string) => {
  const input = document.querySelector<HTMLInputElement>(
    'section[aria-labelledby="would-get-in-title"] input',
  );
  expect(input).not.toBeNull();
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )?.set?.call(input, address);
    input?.dispatchEvent(new Event("input", { bubbles: true }));
  });
  act(() => {
    input?.form?.requestSubmit();
  });
  return input;
};
const testedKeys = () =>
  client
    .getQueryCache()
    .getAll()
    .filter((query) => query.queryKey[1] === "test")
    .map((query) => query.queryKey);
const section = () =>
  document.querySelector('section[aria-labelledby="would-get-in-title"]');

it("asks nothing for Who would get in until an address is sent", async () => {
  await open("/admin/people", ["people"], { people: [], complete: true });
  expect(section()?.querySelector("h2")?.textContent).toBe("Who would get in");
  expect(section()?.querySelector("label")?.textContent).toContain(
    "Email address",
  );
  expect(section()?.querySelector("[aria-live]")?.textContent).toBe("");
  expect(testedKeys()).toEqual([]);
});

it("refuses an invalid address in the field and does not ask the api", async () => {
  await open("/admin/people", ["people"], { people: [], complete: true });
  const input = askAddress("not-an-address");
  expect(input?.validity.valid).toBe(false);
  expect(testedKeys()).toEqual([]);
});

it("shows what an address that is not a person would get, announced politely", async () => {
  await open(
    "/admin/people",
    ["people"],
    { people: [], complete: true },
    "success",
    [[["access", "test", "new@example.test"], TESTED]],
  );
  askAddress("new@example.test");
  expect(testedKeys()).toEqual([["access", "test", "new@example.test"]]);
  const live = section()?.querySelector("[aria-live=polite]");
  expect(live?.textContent).toContain(
    "With verified email/domain, possible roles: viewer.",
  );
  expect(live?.textContent).toContain(
    "Domain: example.test: Viewer (if verified email)",
  );
  expect(live?.textContent).not.toContain("other@example.test");
});

it("keeps the live region out of the section's gaps while it is empty", async () => {
  await open("/admin/people", ["people"], { people: [], complete: true });
  const live = section()?.querySelector("[aria-live=polite]");
  expect(live?.childNodes).toHaveLength(0);
  expect(live?.classList.contains("empty:sr-only")).toBe(true);
});

it("never asks the api again for a tested address on focus or reconnect", async () => {
  await open(
    "/admin/people",
    ["people"],
    { people: [], complete: true },
    "success",
    [[["access", "test", "new@example.test"], TESTED]],
  );
  askAddress("new@example.test");
  const options = client
    .getQueryCache()
    .find({ queryKey: ["access", "test", "new@example.test"] })
    ?.observers[0]?.options;
  expect(options?.refetchOnWindowFocus).toBe(false);
  expect(options?.refetchOnReconnect).toBe(false);
  expect(options?.staleTime).toBeGreaterThan(0);
});

it("shows an existing person typed by address as picking them does", async () => {
  await open(
    "/admin/people",
    ["people"],
    {
      people: [
        {
          id: "p1",
          email: "new@example.test",
          verified: true,
          roles: ["viewer"],
          rules: [],
          rule_matches: [],
          decision: "allow",
          access_now: "allow",
          last_sign_in: null,
        },
      ],
      complete: true,
    },
    "success",
    [[["access", "test", "new@example.test"], TESTED]],
  );
  askAddress("new@example.test");
  expect(section()?.textContent).toContain("possible roles: viewer.");
  const check = [...document.querySelectorAll("button")].find(
    (button) =>
      button.textContent === "Check access" &&
      !button.closest("section[aria-labelledby]"),
  );
  act(() => check?.click());
  const row = document.querySelector('table[aria-label="People"] tbody');
  expect(row?.textContent).toContain("possible roles: viewer.");
  expect(testedKeys()).toEqual([["access", "test", "new@example.test"]]);
});

it("says checking while the api has not answered", async () => {
  await open("/admin/people", ["people"], { people: [], complete: true });
  askAddress("slow@example.test");
  expect(section()?.querySelector("[aria-live]")?.textContent).toBe(
    "Checking access.",
  );
});

it("shows the api's refusal of an address as other refusals are shown", async () => {
  await open("/admin/people", ["people"], { people: [], complete: true });
  client
    .getQueryCache()
    .build(client, { queryKey: ["access", "test", "bad@example.test"] })
    .setState({
      status: "error",
      data: undefined,
      error: new ApiError(400, "invalid_request", "Not an email address."),
      errorUpdatedAt: Date.now(),
    });
  askAddress("bad@example.test");
  const alert = section()?.querySelector('[role="alert"]');
  expect(alert?.textContent).toContain("Not an email address.");
});

it("clears cached data, mutations and shared filter values before sign-out navigation", () => {
  client = new QueryClient();
  client.setQueryData(["private"], ["previous person's data"]);
  client.getMutationCache().build(
    client,
    {},
    {
      context: undefined,
      data: "private",
      error: null,
      failureCount: 0,
      failureReason: null,
      isPaused: false,
      status: "success",
      variables: undefined,
      submittedAt: 1,
    },
  );
  writeShared({ country: ["DK"] }, "viewer");
  let navigated = false;
  finishSignOut(client, () => {
    expect(client.getQueryCache().getAll()).toHaveLength(0);
    expect(client.getMutationCache().getAll()).toHaveLength(0);
    expect(localStorage.getItem(SHARED_FILTERS_KEY)).toBeNull();
    navigated = true;
  });
  expect(navigated).toBe(true);
});
it("shows key ages, rotation deadlines and generation commands", async () => {
  await open("/admin/service-accounts", ["service-accounts"], {
    service_accounts: [
      {
        name: "robot",
        owner: "data@example.com",
        roles: ["viewer"],
        max_key_age_days: 90,
        keys: [8, 7, 0, -1].map((due) => ({
          kind: "key_pair",
          id: String(due),
          fingerprint: `fingerprint-${String(due)}`,
          age_days: 90 - due,
          last_used_at: null,
          rotation_due_days: due,
        })),
      },
    ],
  });
  expect(document.body.textContent).toContain("83 of 90 days");
  expect(document.body.textContent).toContain("Rotate within 7 days");
  expect(document.body.textContent).not.toContain("Rotate within 8 days");
  expect(document.body.textContent).toContain("Rotate today");
  expect(document.body.textContent).toContain("Rotation overdue by 1 day");
  expect(document.body.textContent).toContain("mb sa keygen robot");
  expect(document.querySelector('a[href="/admin/ops"]')).not.toBeNull();
});

it("shows a suspended person as suspended and unsuspends them only when asked", async () => {
  const suspended = {
    id: "sus",
    email: "sus@example.com",
    verified: true,
    suspended: true,
    roles: ["viewer"],
    rules: [],
    rule_matches: [],
    decision: "allow",
    access_now: "deny",
    last_sign_in: null,
  };
  await open("/admin/people", ["people"], {
    people: [suspended],
    complete: true,
  });
  const row = () =>
    document.querySelector('table[aria-label="People"] tbody tr');
  expect(row()?.textContent).toContain("Suspended");
  expect(row()?.textContent).toContain("Cannot sign in");
  expect(row()?.textContent).not.toContain("Allowed");
  // The api refuses viewing as a suspended person, so the screen offers none.
  expect(row()?.textContent).not.toContain("View as");
  const button = (name: string) =>
    [...document.querySelectorAll("button")].find(
      (each) => (each.getAttribute("aria-label") ?? each.textContent) === name,
    );
  const sent = () =>
    client
      .getMutationCache()
      .getAll()
      .map((mutation) => mutation.state.variables);
  act(() => button("Unsuspend sus@example.com")?.click());
  expect(sent()).toEqual([]);
  expect(document.body.textContent).toContain(
    "Unsuspend sus@example.com? They can sign in again at once",
  );
  vi.mocked(changeAccess).mockImplementationOnce(() => {
    // The people list as the api answers it after the change.
    client.setQueryData(["people"], {
      people: [{ ...suspended, suspended: false, access_now: "allow" }],
      complete: true,
    });
    return Promise.resolve({
      applied: true,
      actor: "dev-person",
      affected_count: 1,
      changes: [{ kind: "person", id: "sus" }],
      diff: {
        before: { id: "sus", banned: true },
        after: { id: "sus", banned: false },
        related: [],
      },
      person: { id: "sus", banned: false },
    });
  });
  act(() => button("Unsuspend")?.click());
  expect(sent()).toEqual([{ kind: "unsuspend", person_id: "sus" }]);
  await act(() => new Promise((settle) => setTimeout(settle, 50)));
  // The people list says what holds now; no access test is spent on it.
  expect(changeAccess).toHaveBeenCalledTimes(1);
  expect(testAccess).not.toHaveBeenCalled();
  expect(row()?.querySelectorAll("th, td")[4]?.textContent).toBe("Allowed now");
});

it("gives a phone's card the person's status under the address, each other cell's heading, and the expanded row after it", async () => {
  await open("/admin/people", ["people"], {
    people: [
      {
        id: "held",
        email: "held@example.com",
        verified: true,
        suspended: false,
        roles: ["viewer"],
        rules: [],
        rule_matches: [],
        decision: "allow",
        access_now: "allow",
        last_sign_in: "2026-11-02T19:54:28Z",
      },
    ],
    complete: true,
  });
  const row = document.querySelector('table[aria-label="People"] tr.data-row');
  if (row === null) throw new Error("The person's row is missing.");
  expect(row.querySelector(".data-title")?.textContent).toBe(
    "held@example.com",
  );
  const lead = row.querySelector(".data-lead");
  expect(lead?.textContent).toBe("Allowed now");
  expect(lead?.hasAttribute("data-label")).toBe(false);
  expect(
    [...row.querySelectorAll("[data-label]")].map((cell) =>
      cell.getAttribute("data-label"),
    ),
  ).toEqual(["Roles", "Given by", "Last sign-in"]);
  act(() =>
    row
      .querySelector<HTMLButtonElement>(
        'button[aria-label="Suspend held@example.com"]',
      )
      ?.click(),
  );
  const detail = row.nextElementSibling;
  expect(detail?.classList.contains("data-detail")).toBe(true);
  expect(detail?.textContent).toContain(
    "Suspend held@example.com? They are signed out at once",
  );
  expect(detail?.querySelector("input[required]")).not.toBeNull();
});

it("suspends a person only with a reason and when asked, and never offers it on one's own row", async () => {
  const person = (id: string, email: string) => ({
    id,
    email,
    verified: true,
    suspended: false,
    roles: ["viewer"],
    rules: [],
    rule_matches: [],
    decision: "allow",
    last_sign_in: null,
  });
  await open("/admin/people", ["people"], {
    people: [
      person("dev-person", "dev@metrics-book.test"),
      person("act", "act@example.com"),
    ],
    complete: true,
  });
  const button = (name: string) =>
    [...document.querySelectorAll("button")].find(
      (each) => (each.getAttribute("aria-label") ?? each.textContent) === name,
    );
  const sent = () =>
    client
      .getMutationCache()
      .getAll()
      .map((mutation) => mutation.state.variables);
  expect(button("Suspend dev@metrics-book.test")).toBeUndefined();
  act(() => button("Suspend act@example.com")?.click());
  expect(sent()).toEqual([]);
  expect(document.body.textContent).toContain(
    "Suspend act@example.com? They are signed out at once and cannot sign in until someone unsuspends them",
  );
  const confirm = button("Suspend");
  expect(confirm?.disabled).toBe(true);
  const reason = document.querySelector<HTMLInputElement>(
    'table[aria-label="People"] input',
  );
  if (reason === null) throw new Error("The reason field is missing.");
  expect(reason.required).toBe(true);
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )?.set?.call(reason, "  Left the company ");
    reason.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(sent()).toEqual([]);
  act(() => button("Suspend")?.click());
  expect(sent()).toEqual([
    { kind: "suspend", person_id: "act", reason: "Left the company" },
  ]);
});

it("shows email, domain and group matchers, refusals and changed rules", async () => {
  await open("/admin/people", ["people"], {
    people: [
      {
        email: "person@example.com",
        roles: ["viewer"],
        rules: [0, 1, 2, 3],
        rule_matches: [
          { rule: 0, matcher: { email: "person@example.com" } },
          { rule: 1, matcher: { domain: "example.com" } },
          { rule: 2, matcher: { idp_group: "finance", provider: "okta" } },
          { rule: 3, matcher: null },
        ],
        last_sign_in: null,
        decision: "allow",
      },
      {
        email: "refused@example.com",
        roles: [],
        rules: [],
        rule_matches: [],
        last_sign_in: null,
        decision: "deny",
      },
    ],
    complete: true,
  });
  const rows = document.querySelectorAll('table[aria-label="People"] tbody tr');
  expect(rows[0]?.textContent).toContain("Email: person@example.com");
  expect(rows[0]?.textContent).toContain("Domain: example.com");
  expect(rows[0]?.textContent).toContain("Group: finance (okta)");
  expect(rows[0]?.textContent).toContain("Rule has changed");
  expect(rows[0]?.querySelectorAll("td:nth-child(3) li")).toHaveLength(4);
  expect(rows[1]?.textContent).toContain("No matching rule");
  expect(document.body.textContent).not.toContain("zero-based");
});

it("formats admin timestamps in UTC and labels pages that show times", async () => {
  expect(stamp("2026-11-02T23:24:23Z")).toBe("2 Nov 2026, 23:24");

  for (const [path, key, data] of [
    ["/admin/people", ["people"], { people: [], complete: true }],
    ["/admin/service-accounts", ["service-accounts"], { service_accounts: [] }],
    [
      "/admin/connections",
      ["connections", "all"],
      { connections: [], service_account_credentials: [], truncated: false },
    ],
    [
      "/settings/connections",
      ["connections", "own"],
      { connections: [], service_account_credentials: [], truncated: false },
    ],
  ] as const) {
    await open(path, key, data);
    expect(document.body.textContent).toContain("All times are UTC.");
  }
});

it("opens the audit filters from one button that counts the filters applied", async () => {
  await open(
    "/admin/audit?decision=deny&via=mcp",
    ["audit", { decision: "deny", via: "mcp" }],
    {
      events: [],
      next_cursor: null,
    },
  );
  const button = [...document.querySelectorAll("button")].find((each) =>
    each.textContent.startsWith("Filters"),
  );
  const form = document.querySelector(
    'form[aria-label="Filter the audit log"]',
  );
  expect(
    document.querySelector('option[value="alert_check"]')?.textContent,
  ).toBe("Alert check");
  expect(
    document.querySelector('option[value="alert_test"]')?.textContent,
  ).toBe("Alert test");
  expect(button?.textContent).toBe("Filters (2 on)");
  expect(button?.getAttribute("aria-controls")).toBe(form?.id);
  expect(button?.getAttribute("aria-expanded")).toBe("false");
  expect(form?.classList.contains("hidden")).toBe(true);
  act(() => button?.click());
  expect(button?.getAttribute("aria-expanded")).toBe("true");
  expect(form?.classList.contains("hidden")).toBe(false);
});
it("offers active users by email and filters audit events by their account IDs", async () => {
  await open(
    "/admin/audit",
    ["audit", {}],
    { events: [], next_cursor: null },
    "success",
    [
      [
        ["alert-recipient-directory"],
        { people: [{ id: "user-7", email: "maya@example.com" }], roles: [] },
      ],
    ],
  );
  const select = document.querySelector<HTMLSelectElement>(
    'select[aria-label="User"]',
  );
  if (!select?.form)
    throw new Error("Expected the user filter in the audit form");
  const form = select.form;
  expect(
    [...select.options].map((option) => [option.value, option.text]),
  ).toEqual([
    ["", "All users"],
    ["user-7", "maya@example.com"],
  ]);
  act(() => {
    select.value = "user-7";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await act(() => {
    form.requestSubmit();
    return Promise.resolve();
  });
  expect(select.value).toBe("user-7");
  expect(
    document.querySelector("button[aria-controls]")?.textContent,
  ).toContain("1 on");
});
it("renders audit labels, UTC time, resources and textual Denied decisions", async () => {
  await open("/admin/audit", ["audit", {}], {
    events: [
      {
        id: "event",
        at: "2026-11-02T19:54:28.123456Z",
        principal_id: "opaque-id",
        principal_label: "person@example.com",
        principal_kind: "person",
        via: "cli",
        action: "query",
        resource_kind: "dataset",
        resource_id: "sales",
        decision: "deny",
        reason: "policy",
        rows: 0,
        duration_ms: 9,
      },
    ],
    next_cursor: null,
  });
  expect(document.querySelector('[title="opaque-id"]')?.textContent).toContain(
    "person@example.com",
  );
  expect(document.querySelector("time")?.textContent).toBe(
    "2026-11-02 19:54:28",
  );
  expect(
    document.querySelector('table[aria-label="Audit events"]')?.textContent,
  ).toContain("Denied");
  expect(document.querySelector('[title="dataset: sales"]')).not.toBeNull();
  const cells = [
    ...document.querySelectorAll(
      'table[aria-label="Audit events"] tbody tr > *',
    ),
  ].map((cell) => cell.textContent);
  expect(cells).toEqual([
    "2026-11-02 19:54:28",
    "person@example.comCommand line",
    "QueryDataset · Sales",
    "Denied",
    "0",
    "9",
  ]);
  expect(
    [
      ...document.querySelectorAll('table[aria-label="Audit events"] thead th'),
    ].map((head) => head.textContent),
  ).toEqual(["Time", "User", "Action", "Result", "Rows", "ms"]);
});

it("lays the audit table out as cards: time as title, action as lead, headed cells, a denied row tinted", async () => {
  const event = (id: string, decision: "allow" | "deny") => ({
    id,
    at: "2026-11-02T19:54:28Z",
    principal_id: "opaque-id",
    principal_label: "person@example.com",
    principal_kind: "person" as const,
    via: "cli" as const,
    action: "query",
    resource_kind: "dataset",
    resource_id: "sales",
    decision,
    reason: null,
    rows: 3,
    duration_ms: 9,
  });
  await open("/admin/audit", ["audit", {}], {
    events: [event("a", "allow"), event("d", "deny")],
    next_cursor: null,
  });
  const rows = [
    ...document.querySelectorAll(".data-table tr.data-row"),
  ] as HTMLElement[];
  expect(rows).toHaveLength(2);
  const [allowed, denied] = rows;
  expect(allowed?.querySelector(".data-title")?.textContent).toBe(
    "2026-11-02 19:54:28",
  );
  const lead = allowed?.querySelector(".data-lead");
  expect(lead?.textContent).toBe("QueryDataset · Sales");
  expect(lead?.hasAttribute("data-label")).toBe(false);
  expect(
    [...(allowed?.querySelectorAll("[data-label]") ?? [])].map((cell) =>
      cell.getAttribute("data-label"),
    ),
  ).toEqual(["User", "Result", "Rows", "ms"]);
  expect(denied?.classList.contains("bg-worse-soft")).toBe(true);
  expect(allowed?.classList.contains("bg-worse-soft")).toBe(false);
});

const rule = (overrides: Partial<Assignment>): Assignment => ({
  id: "00000000-0000-4000-8000-000000000001",
  email: null,
  domain: null,
  idp_group: null,
  provider: "google",
  roles: ["viewer"],
  attributes: {},
  state: "active",
  revision: "1",
  created_by: "dev-person",
  created_at: "2026-11-01T09:00:00Z",
  expires_at: null,
  accepted_at: null,
  revoked_at: null,
  ...overrides,
});

it("lists waiting and expired invitations apart from the live rules, and leaves revoked ones out", async () => {
  await open(
    "/admin/people",
    ["people"],
    { people: [], complete: true },
    "success",
    [
      [
        assignmentsQuery.queryKey,
        {
          complete: true,
          assignments: [
            rule({
              domain: "example.com",
              attributes: { region: ["eu", "us"] },
            }),
            rule({
              id: "00000000-0000-4000-8000-000000000002",
              email: "new@example.com",
              state: "pending",
              expires_at: "2099-01-01T00:00:00Z",
            }),
            rule({
              id: "00000000-0000-4000-8000-000000000003",
              email: "late@example.com",
              state: "pending",
              expires_at: "2026-01-01T00:00:00Z",
            }),
            rule({
              id: "00000000-0000-4000-8000-000000000004",
              email: "gone@example.com",
              state: "revoked",
            }),
          ],
        },
      ],
    ],
  );
  const text = (label: string) =>
    document.querySelector(`table[aria-label="${label}"]`)?.textContent ?? "";
  expect(text("Invitations")).toContain("new@example.com");
  expect(text("Invitations")).toContain("Expired");
  expect(text("Access rules")).toContain("Domain: example.com");
  expect(text("Access rules")).toContain("Region: eu, us");
  expect(document.body.textContent).not.toContain("gone@example.com");
  expect(
    document.querySelector('[aria-label="Edit the rule for example.com"]'),
  ).not.toBeNull();
});

it("shows a refused change with the api's code and the suggestion that would pass", () => {
  client = new QueryClient();
  act(() => {
    root = createRoot(document.body.appendChild(document.createElement("div")));
    root.render(
      <Refused
        suggestion={null}
        error={
          new ApiError(
            403,
            "access.scope_required",
            "Access changes require access:write.",
            undefined,
            undefined,
            {
              field: "scope",
              value: "metrics:read",
              rule: "access changes require access:write",
              suggestion:
                "mb login --scopes access:write --url https://example.com",
            },
          )
        }
      />,
    );
  });
  const alert = document.querySelector("[role=alert]")?.textContent;
  expect(alert).toContain("Access changes require access:write.");
  expect(alert).toContain("access.scope_required");
  expect(alert).toContain(
    "mb login --scopes access:write --url https://example.com",
  );
});

it("names whom an admin views as, that it is read only, the time left and the way back", async () => {
  await open("/catalog", viewingQuery.queryKey, {
    actor: { id: "dev-person", email: "dev@metrics-book.test" },
    target: { id: "guest", email: "guest@example.com" },
    remaining_seconds: 600,
  });
  const banner = document.querySelector('[role="status"]');
  expect(banner?.textContent).toContain(
    "Viewing as guest@example.com. Read only.",
  );
  expect(banner?.textContent).toContain("10 minutes left");
  expect(banner?.textContent).toContain("signed in as dev@metrics-book.test");
  expect(banner?.querySelector("button")?.textContent).toBe(
    "Return to your account",
  );
  expect(document.documentElement.classList.contains("viewing-as")).toBe(true);
  // Settings is refused while viewing, so the account is no link to it.
  expect(document.querySelector('a[href="/settings/connections"]')).toBeNull();
  const close = () => {
    act(() => root?.unmount());
    root = undefined;
    client.clear();
    document.body.replaceChildren();
  };
  close();
  expect(document.documentElement.classList.contains("viewing-as")).toBe(false);
  await open("/catalog", viewingQuery.queryKey, "ended");
  expect(document.querySelector('[role="status"]')?.textContent).toContain(
    "Your view as another person has ended.",
  );
  close();
  await open("/catalog", viewingQuery.queryKey, null);
  expect(document.body.textContent).not.toContain("Return to your account");
  expect(document.documentElement.classList.contains("viewing-as")).toBe(false);
  close();
  // The server may still hold a view the browser could not ask about.
  await open("/catalog", viewingQuery.queryKey, null, "503");
  const unchecked = document.querySelector('[role="status"]');
  expect(unchecked?.textContent).toContain(
    "Your view as another person could not be checked. Return if you started one.",
  );
  expect(unchecked?.querySelector("button")?.textContent).toBe(
    "Return to your account",
  );
  expect(document.documentElement.classList.contains("viewing-as")).toBe(true);
});

it("asks whether the browser views as someone even when reading the person failed", async () => {
  const asked: string[] = [];
  const answer = {
    onRequest({ request }: { request: Request }) {
      asked.push(new URL(request.url).pathname);
      return Response.json(
        { error: "forbidden", code: "access.impersonation_read_only" },
        { status: 403 },
      );
    },
  };
  api.use(answer);
  try {
    await open("/catalog", meQuery.queryKey, null, "503");
    await act(() => new Promise((settle) => setTimeout(settle, 50)));
    expect(asked).toContain("/api/auth/impersonation/context");
    expect(document.querySelector('[role="status"]')?.textContent).toContain(
      "Your view as another person has ended.",
    );
  } finally {
    api.eject(answer);
  }
});
