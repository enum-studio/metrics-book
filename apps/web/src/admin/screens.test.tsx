import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import {
  onlineManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { api, ApiError } from "../api/client";
import { viewingQuery } from "../shell/viewing";
import {
  accessRolesQuery,
  actionRightsQuery,
  personAccessQuery,
  personActionsQuery,
  assignmentsQuery,
  changeAccess,
  changePause,
  pausesQuery,
  type Pauses,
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
import { useDialogs } from "../shell/dialog-test";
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
    changePause: vi.fn(actual.changePause),
    // Nothing sensitive: a change goes through as it was pressed.
    previewAccess: vi.fn(() =>
      Promise.resolve({
        people: [],
        complete: true,
        later: null,
        told: [],
        refused: null,
        suspended: null,
      }),
    ),
    testAccess: vi.fn(actual.testAccess),
  };
});
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
vi.stubGlobal("matchMedia", () => ({ matches: false }));
useDialogs();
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
  ["/admin/access", ["people"], { people: [], complete: true }],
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
const ROLE = {
  team: false,
  heading: null,
  admin_actions: [],
  ops_actions: [],
  datasets: 0,
  restricted_datasets: 0,
  restricted_domains: [],
  restricted_domain_datasets: {},
  pages: [],
  reports: [],
  actions: [],
  record_types: [],
  target_folders: [],
  secrets: false,
  policy_tags: [],
  source: "project" as const,
  scope: null,
  people: 0,
  invited: 0,
  service_accounts: 0,
};
const ROLES = {
  datasets: 4,
  restricted_datasets: 1,
  restricted_domain_datasets: { finance: 1 },
  truncated: false,
  roles: [
    {
      ...ROLE,
      role: "admin",
      admin_actions: [
        "manage_access" as const,
        "impersonate" as const,
        "manage_credentials" as const,
        "revoke_connection" as const,
        "read_access" as const,
        "read_audit" as const,
        "test_alerts" as const,
      ],
      ops_actions: [
        "read" as const,
        "queue" as const,
        "rollback" as const,
        "discard" as const,
      ],
      datasets: 4,
      restricted_datasets: 1,
      restricted_domains: ["finance"],
      restricted_domain_datasets: { finance: 1 },
    },
    { ...ROLE, role: "viewer", datasets: 3 },
    {
      ...ROLE,
      role: "ops_reader",
      ops_actions: ["read" as const, "queue" as const],
    },
    { ...ROLE, role: "leads", team: true, heading: "Team leads" },
    { ...ROLE, role: "support", team: true },
  ],
};
const ID = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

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
  client.setQueryData(accessRolesQuery.queryKey, ROLES);
  client.setQueryData(actionRightsQuery.queryKey, { actions: [] });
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
        ).toContain("AccessTeams");
      act(() => root?.unmount());
      root = undefined;
      client.clear();
      document.body.replaceChildren();
    }
  },
);
/** A person as the api lists one; a test names only what it is about. */
const person = (email: string, over: Record<string, unknown> = {}) => ({
  id: email,
  email,
  title: null,
  verified: true,
  suspended: false,
  impersonate: "allowed",
  roles: ["viewer"],
  rules: [],
  rule_matches: [],
  assignments: [],
  decision: "allow",
  access_now: "allow",
  last_sign_in: "2026-11-02T19:54:28Z",
  ...over,
});
type Given = readonly (readonly [readonly unknown[], unknown])[];
const openPeople = (
  people: readonly unknown[],
  rules: readonly Assignment[] = [],
  path = "/admin/access",
  more: Given = [],
) => {
  // The people say how many actions there are, as many as the table lists.
  const rights = more.find(([key]) => key === actionRightsQuery.queryKey)?.[1];
  const actions = (rights as { actions: unknown[] } | undefined)?.actions;
  const pauses = more.find(([key]) => key === pausesQuery.queryKey)?.[1] as
    Pauses | undefined;
  const pausable = pauses && pauses.apps.length + pauses.connections.length;
  return open(
    path,
    ["people"],
    {
      people,
      complete: true,
      actions: actions?.length ?? 0,
      pausable: pausable ?? 0,
    },
    "success",
    [
      [assignmentsQuery.queryKey, { assignments: rules, complete: true }],
      ...more,
    ],
  );
};
const button = (name: string, within: ParentNode = document) =>
  [...within.querySelectorAll("button")].find(
    (each) => (each.getAttribute("aria-label") ?? each.textContent) === name,
  );
const press = (name: string, within?: ParentNode) => {
  const found = button(name, within);
  if (found === undefined) throw new Error(`No button says ${name}.`);
  act(() => {
    found.click();
  });
};
/** The panel or the modal in front: the last one that opened. */
const front = () => {
  const dialog = [...document.querySelectorAll("dialog[open]")].at(-1);
  if (dialog === undefined) throw new Error("Nothing is open.");
  return dialog;
};
const type = (input: Element | null | undefined, value: string) => {
  if (!(input instanceof HTMLInputElement))
    throw new Error("The field is missing.");
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return input;
};
const submit = () => {
  act(() => {
    front().querySelector("form")?.requestSubmit();
  });
};
/** What was changed or set out to be, the question asked before it aside. */
const sent = () =>
  client
    .getMutationCache()
    .getAll()
    .filter(({ options }) => options.mutationKey?.[1] !== "preview")
    .map((mutation) => mutation.state.variables);
/** Confirms a change that may give something, which is asked about first. */
const confirm = async () => {
  submit();
  await until(() => sent().length > 0);
};
/** Lets what was answered draw, however busy the machine is. */
const until = async (ready: () => boolean) => {
  for (let turn = 0; turn < 100 && !ready(); turn += 1)
    await act(() => new Promise((settle) => setTimeout(settle, 10)));
};
const rowOf = (email: string) =>
  [...document.querySelectorAll("tr.data-row")].find((row) =>
    row.querySelector("th")?.textContent.includes(email),
  );

it("marks an unverified or unknown denial as unproven rather than a person's own attempt", async () => {
  await openPeople(
    [false, null, true].map((verified) =>
      person(`${String(verified)}@example.test`, {
        id: null,
        roles: [],
        verified,
        decision: "deny",
        access_now: null,
      }),
    ),
    [],
    "/admin/access?show=no-access",
  );
  for (const [verified, unproven] of [
    ["false", true],
    ["null", true],
    ["true", false],
  ] as const) {
    const email = `${verified}@example.test`;
    // A past sign-in's decision is history; the list says what holds now.
    expect(rowOf(email)?.textContent).toContain("Refused");
    press(email);
    const text = front().textContent;
    expect(text).toContain("2 Nov 2026, 19:54, refused");
    expect(text.includes("refused, unverified")).toBe(unproven);
    expect(text.includes("this may not have been this person")).toBe(unproven);
    press("Close", front());
  }
});

it("keeps people without access apart, and says what holds now rather than what a sign-in was given", async () => {
  const people = [
    person("granted@example.test", { decision: "deny" }),
    person("revoked@example.test", { roles: [], access_now: "deny" }),
    person("held@example.test", { access_now: "deny", suspended: true }),
  ];
  await openPeople(people);
  const status = (email: string) =>
    rowOf(email)?.querySelector('[data-label="Last sign-in"]')?.textContent;
  expect(status("granted@example.test")).toMatch(/^2 Nov/u);
  expect(status("held@example.test")).toBe("Suspended");
  expect(rowOf("revoked@example.test")).toBeUndefined();
  press("granted@example.test");
  expect(front().textContent).toContain("2 Nov 2026, 19:54, refused");
  act(() => root?.unmount());
  await openPeople(people, [], "/admin/access?show=no-access");
  expect(status("revoked@example.test")).toMatch(/^No access, 2 Nov/u);
  expect(document.querySelectorAll("tr.data-row")).toHaveLength(1);
});

it("searches people by address, title, role and status without changing the address", async () => {
  const router = await open("/admin/access", ["people"], {
    people: [
      person("ann@example.test", { roles: ["admin"] }),
      person("ann@other.test"),
      person("bo@example.test", { roles: ["admin"], title: "Head of finance" }),
    ],
    complete: false,
  });
  const shown = () =>
    [...document.querySelectorAll("tr.data-row th button")].map(
      (each) => each.textContent,
    );
  const search = (q: string) =>
    type(document.querySelector('input[type="search"]'), q);
  const historyChange = vi.fn();
  const unsubscribe = router.history.subscribe(historyChange);
  search("ann@example.test");
  expect(shown()).toEqual(["ann@example.test"]);
  search("ADMIN ann");
  expect(shown()).toEqual(["ann@example.test"]);
  expect(document.body.textContent).toContain(
    "Only the first 2,000 people, by email address, are listed and searched.",
  );
  search("head active");
  expect(shown()).toEqual(["bo@example.test"]);
  search("nobody");
  expect(router.history.location.href).toBe("/admin/access");
  expect(historyChange).not.toHaveBeenCalled();
  unsubscribe();
  expect(shown()).toEqual([]);
  expect(document.body.textContent).toContain("Nothing matches this search");
  expect(
    document.querySelector<HTMLInputElement>('input[type="search"]')?.value,
  ).toBe("nobody");
});

it.each([
  [
    "/admin/access?show=suspended&q=reader%40example.test",
    "/admin/access?show=suspended",
  ],
  [
    "/admin/people?view=automatic&q=reader%40example.test",
    "/admin/access?tab=rules",
  ],
])(
  "replaces a saved search at %s with only its list or tab",
  async (path, clean) => {
    const router = await openPeople([], [], path);
    await until(() => router.history.location.href === clean);
    expect(router.history.location.href).toBe(clean);
    expect(router.history.length).toBe(1);
    expect(
      document.querySelector<HTMLInputElement>('input[type="search"]')?.value,
    ).toBe("");
  },
);

it("lists an invited person among the people, and lets the invitation be changed", async () => {
  const pending = {
    email: "new@example.com",
    state: "pending",
    expires_at: "2099-01-01T00:00:00Z",
  } as const;
  await openPeople(
    [],
    [
      rule({ domain: "example.com", attributes: { region: ["eu", "us"] } }),
      rule({ id: ID(2), ...pending }),
      rule({
        id: ID(3),
        ...pending,
        email: "late@example.com",
        expires_at: "2026-01-01T00:00:00Z",
      }),
      rule({ id: ID(4), email: "gone@example.com", state: "revoked" }),
    ],
  );
  expect(rowOf("new@example.com")?.textContent).toContain("Invited");
  expect(rowOf("late@example.com")?.textContent).toContain(
    "Invitation expired",
  );
  expect(document.body.textContent).not.toContain("gone@example.com");
  // A rule for a whole domain is not a person.
  expect(rowOf("Everyone at example.com")).toBeUndefined();

  press("new@example.com");
  expect(front().textContent).toContain("/sign-in");
  press("Change access", front());
  const admin = front().querySelector<HTMLInputElement>(
    'label:has([title="admin"]) input',
  );
  act(() => {
    admin?.click();
  });
  await confirm();
  expect(sent()).toEqual([
    {
      kind: "update",
      id: ID(2),
      revision: "1",
      roles: ["viewer", "admin"],
      attributes: {},
    },
  ]);
});

it("sends a rule's own attributes back with a change of its roles, and never a rule without a role", async () => {
  await openPeople(
    [],
    [rule({ domain: "example.com", attributes: { region: ["eu", "us"] } })],
    "/admin/access?tab=rules",
  );
  press("Everyone at example.com");
  expect(front().querySelector("textarea")?.value).toBe("region: eu, us");
  const tick = (role: string) => {
    act(() => {
      front()
        .querySelector<HTMLInputElement>(`label:has([title="${role}"]) input`)
        ?.click();
    });
  };
  tick("viewer");
  expect(button("Save", front())?.disabled).toBe(true);
  submit();
  expect(client.getMutationCache().getAll()).toEqual([]);
  tick("ops_reader");
  await confirm();
  expect(sent()).toEqual([
    {
      kind: "update",
      id: ID(1),
      revision: "1",
      roles: ["ops_reader"],
      attributes: { region: ["eu", "us"] },
    },
  ]);
});

it("shows a number, sends it back as one, and says when a typed one is none", async () => {
  await openPeople(
    [],
    [
      rule({
        domain: "example.com",
        attributes: { refund_limit: 1000, "team:north": ["Berg, Ida"] },
      }),
    ],
    "/admin/access?tab=rules",
  );
  press("Everyone at example.com");
  const text = front().querySelector("textarea");
  if (text === null) throw new Error("The field is missing.");
  const other = "team:north: Berg, Ida";
  expect(text.value).toBe(`refund_limit = 1000\n${other}`);
  const write = (value: string) => {
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        "value",
      )?.set?.call(text, value);
      text.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  write("refund_limit = a lot");
  submit();
  // Nothing was asked about either.
  expect(client.getMutationCache().getAll()).toEqual([]);
  expect(front().querySelector('[role="alert"]')?.textContent).toContain(
    '"refund_limit = a lot" is not a name and a number.',
  );
  write(`refund_limit = 5000\n${other}`);
  await confirm();
  expect(sent()).toEqual([
    expect.objectContaining({
      attributes: { refund_limit: 5000, "team:north": ["Berg, Ida"] },
    }),
  ]);
});

it("stays open with the warning of a change that was saved", async () => {
  const said =
    "seats is a list in one assignment and a number in another (a1).";
  vi.mocked(changeAccess).mockResolvedValueOnce({
    applied: true,
    actor: "dev-person",
    affected_count: 1,
    changes: [],
    diff: { before: null, after: {}, related: [] },
    warnings: [said],
  });
  await openPeople(
    [],
    [rule({ domain: "example.com", attributes: { seats: 3 } })],
    "/admin/access?tab=rules",
  );
  press("Everyone at example.com");
  submit();
  await until(() => front().textContent.includes(said));
});

it("keeps the revision that was on screen when the form opened", async () => {
  await openPeople(
    [],
    [rule({ domain: "example.com" })],
    "/admin/access?tab=rules",
  );
  press("Everyone at example.com");
  act(() => {
    client.setQueryData(assignmentsQuery.queryKey, {
      assignments: [rule({ domain: "example.com", revision: "2" })],
      complete: true,
    });
  });
  await confirm();
  expect(sent()).toEqual([expect.objectContaining({ revision: "1" })]);
});

it("invites a person with the roles ticked, says no email was sent and hands over the link", async () => {
  vi.mocked(changeAccess).mockResolvedValueOnce({
    applied: true,
    actor: "dev-person",
    affected_count: 1,
    changes: [],
    diff: { before: null, after: {}, related: [] },
    sign_in_url: "https://metrics.example.com/sign-in",
    assignment: rule({
      email: "new@example.com",
      state: "pending",
      expires_at: "2099-01-01T00:00:00Z",
    }),
  });
  await openPeople([], [rule({ domain: "example.com" })]);
  press("Add person");
  expect(button("Add person", front())?.disabled).toBe(true);
  type(front().querySelector('input[type="email"]'), "new@example.com");
  act(() => {
    front()
      .querySelector<HTMLInputElement>('label:has([title="viewer"]) input')
      ?.click();
  });
  await confirm();
  expect(sent()).toEqual([
    {
      kind: "create",
      email: "new@example.com",
      provider: "google",
      roles: ["viewer"],
      attributes: {},
    },
  ]);
  await until(() => front().querySelector("code") !== null);
  expect(front().textContent).toContain("No email was sent");
  expect(front().querySelector("code")?.textContent).toBe(
    "https://metrics.example.com/sign-in",
  );
});

it("gives a role that is not in the list, typed by name", async () => {
  await openPeople([], [rule({ domain: "example.com" })]);
  press("Add person");
  type(front().querySelector('input[type="email"]'), "new@example.com");
  press("Use a role that is not listed", front());
  type(front().querySelector('input[aria-label="Role name"]'), " board ");
  press("Add role", front());
  await confirm();
  expect(sent()).toEqual([
    expect.objectContaining({ kind: "create", roles: ["board"] }),
  ]);
});

const TESTED: Awaited<ReturnType<typeof testAccess>> = {
  first_sign_in_requires: ["email_verified"],
  definite: false,
  summary:
    "With verified email/domain, possible roles: viewer. Provider and group requirements still apply as listed.",
  rules: [
    {
      rule: 1,
      assignment_id: "00000000-0000-4000-8000-0000000000a1",
      outcome: "conditional",
      matcher: { domain: "example.test" },
      roles: ["viewer"],
      attributes: {},
      requires: ["provider:google", "domain_verified"],
    },
    {
      rule: 2,
      outcome: "no_match",
      matcher: { email: "other@example.test" },
      roles: ["admin"],
      attributes: {},
      requires: [],
    },
  ],
};
/** An address that is not in the list is tested beside the rules that would let it in. */
const RULES_TAB = "/admin/access?tab=rules";
const askAddress = (address: string) => {
  press("Test an address");
  const input = type(front().querySelector("input"), address);
  submit();
  return input;
};
const testedKeys = () =>
  client
    .getQueryCache()
    .getAll()
    .filter((query) => query.queryKey[1] === "test")
    .map((query) => query.queryKey);
const live = () => front().querySelector("[aria-live=polite]");

it("asks nothing about an address until it is sent", async () => {
  await openPeople([person("new@example.test")]);
  // Opening a person spends no access test either: each writes an audit row.
  press("new@example.test");
  press("Close", front());
  expect(button("Test an address")).toBeUndefined();
  act(() => {
    document.querySelector<HTMLElement>('nav a[href*="tab=rules"]')?.click();
  });
  await until(() => button("Test an address") !== undefined);
  press("Test an address");
  type(front().querySelector("input"), "new@example.test");
  expect(live()?.childNodes).toHaveLength(0);
  expect(live()?.classList.contains("empty:sr-only")).toBe(true);
  expect(testedKeys()).toEqual([]);
});

it("refuses an invalid address in the field and does not ask the api", async () => {
  await openPeople([], [], RULES_TAB);
  expect(askAddress("not-an-address").validity.valid).toBe(false);
  expect(testedKeys()).toEqual([]);
});

it("shows what any address would get, announced politely and asked once", async () => {
  await openPeople([], [], RULES_TAB, [
    [["access", "test", "new@example.test"], TESTED],
  ]);
  askAddress("new@example.test");
  expect(testedKeys()).toEqual([["access", "test", "new@example.test"]]);
  expect(live()?.textContent).toContain(
    "Rules that fit this address, and what each one needs:",
  );
  expect(live()?.textContent).not.toContain("possible roles");
  expect(live()?.textContent).toContain(
    "Everyone at example.testViewer, needs sign-in with Google and a verified domain",
  );
  expect(live()?.textContent).not.toContain("other@example.test");
  // A focus or a reconnect never asks the api again.
  const options = client
    .getQueryCache()
    .find({ queryKey: ["access", "test", "new@example.test"] })
    ?.observers[0]?.options;
  expect(options?.refetchOnWindowFocus).toBe(false);
  expect(options?.refetchOnReconnect).toBe(false);
  expect(options?.staleTime).toBeGreaterThan(0);
});

it("shows the api's own warning about an address that nobody can verify", async () => {
  const summary = "This address cannot be verified.";
  const email = "new@example.\u212a";
  await openPeople(
    [
      person(email, {
        access_now: "deny",
        roles: [],
        impersonate: "no_access",
      }),
    ],
    [],
    "/admin/access?show=no-access",
    [[["access", "test", email], { ...TESTED, summary }]],
  );
  press(email);
  press("Check access", front());
  expect(live()?.textContent).toContain(summary);
});

it("offers a reader who may not see the page no way to add to it", async () => {
  await open("/admin/access", ["people"], undefined, "403", [
    [assignmentsQuery.queryKey, { assignments: [], complete: true }],
  ]);
  expect(document.body.textContent).toContain("Ask your admin.");
  expect(button("Add person")).toBeUndefined();
});

it.each([{ key: ["people"] }, { key: assignmentsQuery.queryKey }])(
  "keeps an open form and what is typed in it when a background read of $key fails",
  async ({ key }) => {
    await openPeople([], []);
    press("Add person");
    const field = () => front().querySelector<HTMLInputElement>("input");
    type(field(), "new@example.test");

    const query = client.getQueryCache().find({ queryKey: key, exact: true });
    if (!query) throw new Error("Missing access query.");
    act(() => {
      query.setState({
        status: "error",
        error: new ApiError(503, "unavailable", "Try again."),
        errorUpdatedAt: Date.now(),
      });
    });
    await until(() => document.body.textContent.includes("Try again."));
    expect(field()?.value).toBe("new@example.test");
  },
);

it.each([{ key: ["people"] }, { key: assignmentsQuery.queryKey }])(
  "closes the person panel and its form when a background read of $key is refused",
  async ({ key }) => {
    const email = "reader@example.test";
    const own = rule({ id: ID(1), email });
    await openPeople([person(email)], [own]);
    press(email);
    press("Change access", front());
    expect(document.querySelectorAll("dialog[open]")).toHaveLength(2);

    const query = client.getQueryCache().find({ queryKey: key, exact: true });
    if (!query) throw new Error("Missing access query.");
    const data = query.state.data;
    act(() => {
      query.setState({
        status: "error",
        error: new ApiError(403, "refused", "Ask your admin."),
        errorUpdatedAt: Date.now(),
      });
    });
    await until(() => document.body.textContent.includes("Ask your admin."));
    expect(document.body.textContent).toContain("Ask your admin.");
    expect(query.state.data).toBe(data);
    expect(document.body.textContent).not.toContain(email);
    expect(document.querySelector("dialog[open]")).toBeNull();
    expect(button("Add person")).toBeUndefined();

    act(() => {
      client.setQueryData(key, data);
    });
    await until(() => button(email) !== undefined);
    expect(button(email)).toBeDefined();
    expect(document.querySelector("dialog[open]")).toBeNull();
  },
);

it("checks a person's access from their panel as the typed address does", async () => {
  await openPeople(
    [
      person("new@example.test", {
        access_now: "deny",
        roles: [],
        impersonate: "no_access",
      }),
    ],
    [],
    "/admin/access?show=no-access",
    [[["access", "test", "new@example.test"], TESTED]],
  );
  press("new@example.test");
  press("Check access", front());
  expect(front().textContent).toContain("Check access");
  expect(live()?.textContent).toContain("Rules that fit this address");
  expect(testedKeys()).toEqual([["access", "test", "new@example.test"]]);
});

it("offers Check access only where the panel cannot explain the person's access", async () => {
  await openPeople(
    [person("shown@example.com"), person("other@example.com")],
    [rule({ id: ID(1), email: "shown@example.com" })],
  );
  press("shown@example.com");
  expect(button("Check access", front())).toBeUndefined();
  press("Close", front());
  // A role no rule on screen gives them: the test says where it comes from.
  press("other@example.com");
  expect(button("Check access", front())).toBeDefined();
});

it("says checking while the api has not answered", async () => {
  await openPeople([], [], RULES_TAB);
  askAddress("slow@example.test");
  expect(live()?.textContent).toBe("Checking access.");
});

it("shows the api's refusal of an address as other refusals are shown", async () => {
  await openPeople([], [], RULES_TAB);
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
  expect(live()?.querySelector('[role="alert"]')?.textContent).toContain(
    "Not an email address.",
  );
});

it("says which other rules still let a person in before their access is removed", async () => {
  const own = rule({ id: ID(9), email: "new@example.test", revision: "3" });
  let answer: (tested: Awaited<ReturnType<typeof testAccess>>) => void = () =>
    undefined;
  vi.mocked(testAccess).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        answer = resolve;
      }),
  );
  // An answer from a test some minutes ago says nothing about now.
  await openPeople([person("new@example.test")], [own], "/admin/access", [
    [["access", "test", "new@example.test"], { ...TESTED, rules: [] }],
  ]);
  press("new@example.test");
  press("Remove access", front());
  expect(front().textContent).not.toContain("No other rule");
  // Not before the api has said what the person keeps.
  expect(button("Remove access", front())?.disabled).toBe(true);
  submit();
  expect(sent()).toEqual([]);
  answer(TESTED);
  await until(() => button("Remove access", front())?.disabled === false);
  expect(front().textContent).toContain(
    "These rules may still let them in, if what each one needs is met",
  );
  expect(front().textContent).toContain("Everyone at example.test");
  submit();
  expect(sent()).toEqual([{ kind: "revoke", id: ID(9), revision: "3" }]);
});

it("never removes access while the browser is offline and the other rules are unread", async () => {
  const own = rule({ id: ID(9), email: "new@example.test" });
  await openPeople([person("new@example.test")], [own]);
  onlineManager.setOnline(false);
  try {
    press("new@example.test");
    press("Remove access", front());
    expect(button("Remove access", front())?.disabled).toBe(true);
    submit();
    expect(sent()).toEqual([]);
  } finally {
    onlineManager.setOnline(true);
  }
});

it("shows why a removal was refused, also when the question before it failed", async () => {
  vi.mocked(testAccess).mockRejectedValueOnce(
    new ApiError(429, "rate_limited", "Too many tests."),
  );
  vi.mocked(changeAccess).mockRejectedValueOnce(
    new ApiError(409, "access.last_admin", "Nobody else could manage access."),
  );
  const own = rule({
    id: ID(9),
    email: "new@example.test",
    provider: "okta",
  });
  await openPeople([person("new@example.test")], [own]);
  press("new@example.test");
  press("Remove access", front());
  expect(front().textContent).toContain("Signs in with Okta");
  await until(() => front().textContent.includes("Too many tests."));
  submit();
  await until(() => front().textContent.includes("Nobody else"));
  expect(front().textContent).toContain("Nobody else could manage access.");
});

it("keeps what an invitation adds, the provider and stored attributes in sight and intact", async () => {
  const invited = rule({
    id: ID(5),
    email: "ann@example.com",
    provider: "okta",
    state: "pending",
    expires_at: "2099-01-01T00:00:00Z",
    roles: ["ops_reader"],
    attributes: { region: ["a, b"] },
  });
  await openPeople([person("ann@example.com")], [invited]);
  press("ann@example.com");
  // The invitation gives nothing yet, so it explains no role they hold.
  expect(button("Check access", front())).toBeDefined();
  expect(
    front().querySelector('[aria-label="Given access"]')?.textContent,
  ).toContain("Region: a, b");
  expect(rowOf("ann@example.com")?.textContent).toContain("Ops reader");
  press("Change access", front());
  expect(front().textContent).toContain("Signs in with Okta");
  act(() => box("viewer")?.click());
  await confirm();
  // A value with a comma in it stays one value.
  expect(sent()).toEqual([
    expect.objectContaining({
      roles: ["ops_reader", "viewer"],
      attributes: { region: ["a, b"] },
    }),
  ]);
});

it("holds the form until a typed role is added or cleared", async () => {
  await openPeople([]);
  press("Add person");
  type(front().querySelector("input[type=email]"), "new@example.com");
  act(() => box("viewer")?.click());
  press("Use a role that is not listed", front());
  const typed = [...front().querySelectorAll("input")].find(
    (each) => each === document.activeElement,
  );
  type(typed, "fin");
  // Leaving the field neither gives the half-typed role nor moves the form.
  act(() => typed?.blur());
  expect(typed?.isConnected).toBe(true);
  expect(typed?.checkValidity()).toBe(false);
  submit();
  // Nothing was asked about either.
  expect(client.getMutationCache().getAll()).toEqual([]);
  type(typed, "");
  expect(typed?.checkValidity()).toBe(true);
});

const box = (role: string) =>
  front().querySelector<HTMLInputElement>(`label:has([title="${role}"]) input`);

it("shows a person's teams apart from their access, by the names the sidebar uses", async () => {
  const roles = ["leads", "viewer"];
  const own = rule({ id: ID(1), email: "ann@example.test", roles });
  await openPeople([person("ann@example.test", { roles })], [own]);
  const cell = (label: string) =>
    rowOf("ann@example.test")?.querySelector(`[data-label="${label}"]`)
      ?.textContent;
  expect(cell("Role")).toBe("Viewer");
  expect(cell("Team")).toBe("Team leads");
  press("ann@example.test");
  expect(front().textContent).toContain("Team leads team");
  press("Change access", front());
  const choices = [...front().querySelectorAll("fieldset")].map((group) => [
    group.querySelector("legend")?.textContent,
    ...[...group.querySelectorAll("label [title]")].map((each) =>
      each.getAttribute("title"),
    ),
  ]);
  expect(choices).toEqual([
    ["Team", "leads", "support"],
    ["Access", "admin", "viewer", "ops_reader"],
  ]);
  // One list to the api, in which each picker changes only its own.
  act(() => box("support")?.click());
  act(() => box("ops_reader")?.click());
  await confirm();
  expect(sent()).toEqual([
    expect.objectContaining({
      roles: ["leads", "viewer", "support", "ops_reader"],
    }),
  ]);
});

it("folds the budget owner roles into one group the search opens", async () => {
  const owners = ["sales", "marketing", "finance", "legal", "supply", "people"];
  await openPeople([person("ann@example.test")], [], "/admin/people", [
    [
      accessRolesQuery.queryKey,
      {
        ...ROLES,
        roles: [
          ...ROLES.roles,
          ...owners.map((team) => ({ ...ROLE, role: `${team}_budget_owner` })),
        ],
      },
    ],
  ]);
  press("Add person");
  const group = front().querySelector("details");
  expect(group?.querySelector("summary")?.textContent).toBe(
    "Budget owners6 roles",
  );
  expect(group?.open).toBe(false);
  expect(group?.querySelectorAll("label")).toHaveLength(6);
  const find = front().querySelector<HTMLInputElement>(
    'input[aria-label="Find an access role"]',
  );
  type(find, "legal");
  expect(group?.open).toBe(true);
  expect(group?.querySelectorAll("label")).toHaveLength(1);
  act(() => box("legal_budget_owner")?.click());
  // Closed during a search, it opens again when the search goes on.
  act(() => {
    if (group) group.open = false;
    group?.dispatchEvent(new Event("toggle"));
  });
  expect(group?.open).toBe(false);
  type(find, "lega");
  expect(group?.open).toBe(true);
  // Closed again, then cleared: the same word shows its match again.
  act(() => {
    if (group) group.open = false;
    group?.dispatchEvent(new Event("toggle"));
  });
  type(find, "");
  type(find, "lega");
  expect(group?.open).toBe(true);
  type(find, "");
  expect(group?.querySelector("summary")?.textContent).toBe(
    "Budget owners6 roles, 1 ticked",
  );
});

it("opens the budget owners for a person who holds one, and keeps it when closed", async () => {
  const roles = ["sales_budget_owner"];
  await openPeople(
    [person("ann@example.test", { roles })],
    [rule({ id: ID(1), email: "ann@example.test", roles })],
    "/admin/people",
    [
      [
        accessRolesQuery.queryKey,
        {
          ...ROLES,
          roles: [...ROLES.roles, { ...ROLE, role: "sales_budget_owner" }],
        },
      ],
    ],
  );
  press("ann@example.test");
  press("Change access", front());
  const group = front().querySelector("details");
  expect(group?.open).toBe(true);
  expect(group?.querySelector("summary")?.textContent).toBe(
    "Budget owners1 role, 1 ticked",
  );
  act(() => {
    if (group) group.open = false;
    group?.dispatchEvent(new Event("toggle"));
  });
  act(() => box("viewer")?.click());
  await confirm();
  expect(sent()).toEqual([
    expect.objectContaining({ roles: ["sales_budget_owner", "viewer"] }),
  ]);
});

it("shows no teams where the project declares none", async () => {
  await openPeople([person("ann@example.test")], [], "/admin/access", [
    [
      accessRolesQuery.queryKey,
      { ...ROLES, roles: ROLES.roles.filter(({ team }) => !team) },
    ],
  ]);
  expect(
    rowOf("ann@example.test")?.querySelector('[data-label="Team"]'),
  ).toBeNull();
  press("Add person");
  expect(front().querySelectorAll("fieldset")).toHaveLength(1);
});

it("invites again with what the invitation that ran out offered", async () => {
  await openPeople(
    [],
    [
      rule({
        id: ID(3),
        email: "late@example.com",
        provider: "okta",
        state: "pending",
        expires_at: "2026-01-01T00:00:00Z",
        roles: ["ops_reader"],
        attributes: { region: ["eu"] },
      }),
      rule({ id: ID(4), domain: "example.com" }),
    ],
  );
  press("late@example.com");
  press("Invite again", front());
  await confirm();
  expect(sent()).toEqual([
    {
      kind: "create",
      email: "late@example.com",
      provider: "okta",
      roles: ["ops_reader"],
      attributes: { region: ["eu"] },
    },
  ]);
});

it("says nothing about an address past the last person read", async () => {
  await open(
    "/admin/access",
    ["people"],
    { people: [], complete: false },
    "success",
    [
      [
        assignmentsQuery.queryKey,
        {
          assignments: [rule({ id: ID(1), email: "zoe@example.com" })],
          complete: true,
        },
      ],
    ],
  );
  expect(
    rowOf("zoe@example.com")?.querySelector('[data-label="Last sign-in"]')
      ?.textContent,
  ).toBe("Not read");
  press("zoe@example.com");
  expect(front().textContent).toContain("Not read");
});

it("closes the panel of an invitation that is gone", async () => {
  const invited = rule({
    id: ID(2),
    email: "new@example.com",
    state: "pending",
    expires_at: "2099-01-01T00:00:00Z",
  });
  await openPeople([], [invited]);
  press("new@example.com");
  const set = (assignments: Assignment[]) =>
    act(async () => {
      client.setQueryData(assignmentsQuery.queryKey, {
        assignments,
        complete: true,
      });
      await new Promise((settle) => setTimeout(settle, 0));
    });
  await set([]);
  await set([invited]);
  expect(document.querySelector("dialog[open]")).toBeNull();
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
  // A sign-in this year is shown without its year, so the year is fixed.
  vi.useFakeTimers({
    toFake: ["Date"],
    now: Date.parse("2026-11-20T12:00:00Z"),
  });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const suspended = person("sus@example.com", {
    id: "sus",
    suspended: true,
    access_now: "deny",
  });
  await openPeople([suspended]);
  const status = () =>
    rowOf("sus@example.com")?.querySelector('[data-label="Last sign-in"]')
      ?.textContent;
  expect(status()).toBe("Suspended");
  press("sus@example.com");
  press("Unsuspend", front());
  expect(sent()).toEqual([]);
  expect(front().textContent).toContain("Unsuspend sus@example.com?");
  expect(front().textContent).toContain("They can sign in again at once");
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
  await confirm();
  expect(sent()).toEqual([{ kind: "unsuspend", person_id: "sus" }]);
  await until(() => status() === "2 Nov");
  // The people list says what holds now; no access test is spent on it.
  expect(changeAccess).toHaveBeenCalledTimes(1);
  expect(testAccess).not.toHaveBeenCalled();
  expect(status()).toBe("2 Nov");
});

it("gives a phone's card the address as its title and each other cell's heading", async () => {
  await openPeople([person("held@example.com")]);
  const row = rowOf("held@example.com");
  expect(row?.querySelector(".data-title")?.textContent).toBe(
    "held@example.com",
  );
  expect(
    [...(row?.querySelectorAll("[data-label]") ?? [])].map((cell) =>
      cell.getAttribute("data-label"),
    ),
  ).toEqual(["Role", "On top of the role", "Team", "Last sign-in"]);
});

it("suspends a person only with a reason and when asked, and never offers it to oneself", async () => {
  await openPeople([
    person("dev@metrics-book.test", { id: "dev-person" }),
    person("act@example.com", { id: "act" }),
  ]);
  press("dev@metrics-book.test");
  expect(button("Suspend", front())).toBeUndefined();
  press("Close", front());
  press("act@example.com");
  press("Suspend", front());
  expect(sent()).toEqual([]);
  expect(front().textContent).toContain("Suspend act@example.com?");
  expect(front().textContent).toContain(
    "They are signed out at once and cannot sign in until someone unsuspends them",
  );
  expect(button("Suspend", front())?.disabled).toBe(true);
  const reason = type(front().querySelector("input"), "  Left the company ");
  expect(reason.required).toBe(true);
  expect(sent()).toEqual([]);
  submit();
  expect(sent()).toEqual([
    { kind: "suspend", person_id: "act", reason: "Left the company" },
  ]);
});

it("impersonates from the row in one click, without opening the person", async () => {
  const started: unknown[] = [];
  const answer = {
    async onRequest({ request }: { request: Request }) {
      if (!request.url.endsWith("/api/auth/impersonation/start")) return;
      started.push(await request.json());
      return Response.json(
        { error: "not_found", message: "Person not found." },
        { status: 404 },
      );
    },
  };
  api.use(answer);
  try {
    // Undecided by the list is the start's to decide, so the button works.
    await openPeople([
      person("act@example.com", { id: "act", impersonate: "undecided" }),
    ]);
    press("Impersonate act@example.com");
    const refusal = () => document.querySelector("main [role=alert]");
    await until(() => refusal() !== null);
    expect(started).toEqual([{ person_id: "act" }]);
    // The list is as old as its read: a refusal of the start is shown.
    expect(refusal()?.textContent).toContain("Person not found.");
    expect(document.querySelector("dialog[open]")).toBeNull();
  } finally {
    api.eject(answer);
  }
});

it("greys out Impersonate with the api's reason, and starts nothing", async () => {
  await openPeople(
    [
      person("dev@metrics-book.test", { impersonate: "yourself" }),
      person("boss@example.com", { impersonate: "admin" }),
      person("sus@example.com", { impersonate: "suspended", suspended: true }),
    ],
    [
      rule({
        id: ID(1),
        email: "new@example.com",
        state: "pending",
        expires_at: "2099-01-01T00:00:00Z",
      }),
    ],
  );
  for (const [email, reason] of [
    ["dev@metrics-book.test", "This is you."],
    ["boss@example.com", "An admin cannot be impersonated."],
    ["sus@example.com", "A suspended person cannot be impersonated."],
    ["new@example.com", "They have no account until they sign in."],
  ] as const) {
    const greyed = button(`Impersonate ${email}`, rowOf(email));
    expect(greyed?.getAttribute("aria-disabled")).toBe("true");
    expect(greyed?.textContent).toBe("Impersonate");
    const words = greyed?.getAttribute("aria-describedby") ?? "";
    expect(document.getElementById(words)?.textContent).toBe(reason);
    press(`Impersonate ${email}`);
    expect(document.querySelector("[data-hint-text]")?.textContent).toBe(
      reason,
    );
  }
  expect(sent()).toEqual([]);
  expect(document.querySelector("dialog[open]")).toBeNull();
});

it("shows no Impersonate to a reader who may impersonate nobody", async () => {
  await openPeople([
    person("act@example.com", { impersonate: "not_permitted" }),
  ]);
  expect(document.querySelector("main")?.textContent).not.toContain(
    "Impersonate",
  );
  press("act@example.com");
  expect(front().textContent).not.toContain("Impersonate");
});

it("shows what a person can do as the api answers it, and what gives each right", async () => {
  const own = rule({
    id: ID(1),
    email: "ann@example.com",
    roles: ["ops_reader"],
    attributes: { refund_limit: 1000, store: ["1000"] },
  });
  const domain = rule({
    id: ID(2),
    domain: "example.com",
    attributes: { refund_limit: 5000 },
  });
  const none = { ...ROLE, role: undefined };
  const answer = {
    id: "ann",
    email: "ann@example.com",
    title: null,
    suspended: false,
    assignments: [own, domain],
    attributes: { refund_limit: 5000 },
    roles: ROLES.roles.filter(({ role }) =>
      ["viewer", "ops_reader"].includes(role),
    ),
    together: { ...none, datasets: 3, ops_actions: ["read"] },
    hidden_policy_tags: ["salary"],
    row_limits: [{ attribute: "region", values: ["eu"], datasets: ["sales"] }],
    datasets: 4,
    restricted_datasets: 1,
    restricted_domain_datasets: { finance: 1 },
    truncated: false,
  };
  await openPeople(
    [
      person("ann@example.com", {
        id: "ann",
        roles: ["ops_reader", "viewer"],
        assignments: [own, domain],
      }),
    ],
    [own, domain],
    "/admin/access",
    [[personAccessQuery("ann").queryKey, answer]],
  );
  press("ann@example.com");
  const rights = [...front().querySelectorAll('[aria-label="Rights"] > li')];
  expect(rights.map((each) => each.textContent)).toEqual([
    "ReadsAll open dataViewer, Everyone at example.com",
    "Hidden from themSalary",
    expect.stringMatching(
      /^OperationsSees runs and system health.*Ops reader$/u,
    ),
    expect.stringMatching(/^Only these rowsRegion: eu/u),
    "At mostRefund limit: 5000Everyone at example.com",
  ]);
  // A long list of pages starts folded, with nothing left unsaid.
  const pages = Array.from({ length: 12 }, (_, n) => `Page ${String(n)}`);
  act(() => {
    client.setQueryData(personAccessQuery("ann").queryKey, {
      ...answer,
      together: { ...answer.together, pages },
    } as never);
  });
  await until(() => button("and 4 more", front()) !== undefined);
  expect(front().textContent).not.toContain("Page 8");
  press("and 4 more", front());
  expect(front().textContent).toContain(pages.join(", "));
  // Until the roles are in, it cannot tell what every viewer opens.
  act(() => {
    void client.resetQueries(accessRolesQuery);
  });
  await until(() => front().querySelector("[data-loading]") !== null);
  expect(front().querySelector('[aria-label="Rights"]')).toBeNull();
  // Refused once, it does not hold the answer back while it asks again.
  act(() => {
    client
      .getQueryCache()
      .find({ queryKey: accessRolesQuery.queryKey })
      ?.setState({ fetchFailureCount: 1 });
  });
  await until(() => front().querySelector('[aria-label="Rights"]') !== null);
  // Every role is explained, so there is nothing left to check.
  expect(button("Check access", front())).toBeUndefined();
});

it("shows a rule's own values, with a text that reads as a number quoted", async () => {
  // A rule's values are listed where it waits or stands beside another.
  await openPeople(
    [],
    [
      rule({
        email: "ann@example.com",
        state: "pending",
        expires_at: "2099-01-01T00:00:00Z",
        attributes: { refund_limit: 1000, store: ["1000"] },
      }),
    ],
  );
  press("ann@example.com");
  expect(front().textContent).toContain('Store: "1000"');
  expect(front().textContent).toContain("Refund limit: 1000");
});

it("marks one tab as the open one", async () => {
  for (const [path, label] of [
    ["/admin/access", "People"],
    ["/admin/access?show=suspended&q=ann", "People"],
    ["/admin/access?tab=rules", "Sign-in rules"],
  ] as const) {
    await openPeople([person("ann@example.com")], [], path);
    const current = document.querySelectorAll(
      'nav[aria-label="Access tabs"] a[aria-current="page"]',
    );
    expect(current).toHaveLength(1);
    expect(current[0]?.textContent).toContain(label);
    act(() => root?.unmount());
    root = undefined;
    document.body.replaceChildren();
  }
});

it("shows that a suspended person can do nothing, and what unsuspending brings back", async () => {
  const everyone = rule({
    id: "everyone",
    email: null,
    domain: "example.com",
    roles: ["viewer"],
  });
  await openPeople(
    [
      person("ann@example.com", {
        suspended: true,
        access_now: "deny",
        assignments: [everyone],
      }),
    ],
    [
      everyone,
      rule({ id: "own", email: "ann@example.com", roles: ["ops_reader"] }),
      // Ran out before it was accepted, so it brings nothing back.
      rule({
        id: "old",
        email: "ann@example.com",
        state: "pending",
        expires_at: "2026-01-01T00:00:00Z",
        roles: ["admin"],
      }),
    ],
  );
  press("ann@example.com");
  expect(front().textContent).toContain(
    "Nothing while suspended. Unsuspend them and they get back at least:",
  );
  expect(
    [...front().querySelectorAll('[aria-label="Given back"] li')].map(
      (each) => each.textContent,
    ),
  ).toEqual(["Ops reader", "Viewer, Everyone at example.com"]);
  // Another sign-in rule may fit them by now; the test asks every one.
  expect(button("Check access", front())).toBeDefined();
});

it("formats admin timestamps in UTC and labels pages that show times", async () => {
  expect(stamp("2026-11-02T23:24:23Z")).toBe("2 Nov 2026, 23:24");

  for (const [path, key, data] of [
    ["/admin/access", ["people"], { people: [], complete: true }],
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
    events: [
      event("a", "allow"),
      { ...event("d", "deny"), principal_kind: "channel" as const },
    ],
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
  const user = (row?: Element) =>
    row?.querySelector('[data-label="User"]')?.textContent;
  expect(user(allowed)).not.toContain("Slack channel");
  expect(user(denied)).toContain("Slack channel, ");
  expect(user(denied)).not.toContain("Service account");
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

it("names whom an admin impersonates, that it is read only, the time left and the way back", async () => {
  await open("/catalog", viewingQuery.queryKey, {
    actor: { id: "dev-person", email: "dev@metrics-book.test" },
    target: { id: "guest", email: "guest@example.com" },
    remaining_seconds: 600,
  });
  const banner = document.querySelector('[role="status"]');
  expect(banner?.textContent).toContain(
    "Impersonating guest@example.com. Read only.",
  );
  expect(banner?.textContent).toContain("10 minutes left");
  expect(banner?.textContent).toContain("signed in as dev@metrics-book.test");
  expect(banner?.querySelector("button")?.textContent).toBe("Exit");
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
    "Impersonation has ended.",
  );
  close();
  await open("/catalog", viewingQuery.queryKey, null);
  expect(button("Exit impersonation")).toBeUndefined();
  expect(document.documentElement.classList.contains("viewing-as")).toBe(false);
  close();
  // The server may still hold a view the browser could not ask about.
  await open("/catalog", viewingQuery.queryKey, null, "503");
  const unchecked = document.querySelector('[role="status"]');
  expect(unchecked?.textContent).toContain(
    "Impersonation could not be checked. Exit if you started it.",
  );
  expect(unchecked?.querySelector("button")?.textContent).toBe("Exit");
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
      "Impersonation has ended.",
    );
  } finally {
    api.eject(answer);
  }
});

const LINE = {
  role: "support",
  everyone: false,
  people: 12,
  on: "Own market, status is open",
  each_time: "1,000 DKK",
  in_total: [{ amount: "5,000 DKK", span: "in 7 days" }],
  more_rules: false,
  reads_data: true,
};
const RIGHTS = {
  actions: [
    {
      action: "refund",
      label: "Refund an order",
      services: ["Shop", "Books"],
      roles: [
        {
          ...LINE,
          role: "leads",
          people: 1,
          on: "More rules apply",
          in_total: [{ amount: "No limit", span: null }],
          more_rules: true,
        },
        LINE,
      ],
    },
    {
      action: "create",
      label: "Create a product",
      services: [],
      roles: [
        { ...LINE, role: "everyone", everyone: true, reads_data: false },
        { ...LINE, more_rules: true },
      ],
    },
  ],
};
const ACTIONS_TAB = "/admin/access?tab=actions";
const tabs = () =>
  [...document.querySelectorAll('nav[aria-label="Access tabs"] a')].map(
    (tab) => tab.textContent,
  );
const openRights = (rights: unknown, path = ACTIONS_TAB) =>
  openPeople([person("ann@example.com")], [], path, [
    [actionRightsQuery.queryKey, rights],
  ]);

it("has a tab for actions only where the project has actions", async () => {
  await openRights({ actions: [] }, "/admin/access");
  expect(tabs()).toEqual(["People1", "Sign-in rules0"]);
  act(() => root?.unmount());
  document.body.replaceChildren();
  await openRights(RIGHTS, "/admin/access");
  expect(tabs()).toEqual(["People1", "Sign-in rules0", "Actions2"]);
});

it("lists each action once with a line for each role, in the api's words", async () => {
  await openRights(RIGHTS);
  expect(button("Add person")).toBeUndefined();
  const [refund, create] = [...document.querySelectorAll("tbody.data-span")];
  const title = refund?.querySelector('[role="rowheader"]');
  expect(title?.getAttribute("rowspan")).toBe("2");
  expect(title?.textContent).toBe("Refund an orderShop and Books");
  const lines = [...(refund?.querySelectorAll("tr") ?? [])].map((row) =>
    [...row.querySelectorAll("td")].map((cell) => cell.textContent),
  );
  expect(lines).toEqual([
    ["Team leads 1 person", "More rules apply", "1,000 DKK", "No limit"],
    [
      "Support 12 people",
      "Own market, status is open",
      "1,000 DKK",
      "5,000 DKK in 7 days",
    ],
  ]);
  expect(
    [...(refund?.querySelectorAll(".text-warning") ?? [])].map(
      (each) => each.textContent,
    ),
  ).toEqual(["No limit"]);
  // Where no column says that something else decides, the line does, and a role
  // that cannot read the data says that in its own words.
  const on = [...(create?.querySelectorAll('td[data-label="On"]') ?? [])];
  expect(on.map((cell) => cell.textContent)).toEqual([
    "Own market, status is openNeeds another role that may read its data",
    "Own market, status is openMore rules apply",
  ]);
  expect(create?.textContent).toContain("Everyone signed in");
});

it("says that the actions could not be read, with a way to try again", async () => {
  await open(ACTIONS_TAB, actionRightsQuery.queryKey, null, "503");
  expect(document.querySelector("main [role=alert]")?.textContent).toContain(
    "Ask your admin.",
  );
  expect(button("Try again")).toBeDefined();
  expect(document.querySelector("main tbody")).toBeNull();
  expect(tabs()).toContain("Actions");
});

it("says that nobody has a role yet, beside what is read of it", async () => {
  await openRights({
    actions: [
      {
        ...RIGHTS.actions[0],
        roles: [{ ...LINE, people: 0, more_rules: true }],
      },
    ],
  });
  expect(document.querySelector("main tbody td")?.textContent).toBe(
    "Support Nobody has this role yet",
  );
});

const canDo = () => front().querySelector('[aria-label="Actions"]');
const openPerson = async (state: unknown) => {
  await openPeople([person("ann@example.com")], [], "/admin/access", [
    [actionRightsQuery.queryKey, RIGHTS],
    ...(state === undefined
      ? []
      : [[personActionsQuery("ann@example.com").queryKey, state] as const]),
  ]);
  press("ann@example.com");
};

it("says what a person may do with each action, and why not", async () => {
  const shared = { everyone: false, more_rules: false, services: [] };
  await openPerson({
    actions: [
      {
        ...shared,
        action: "refund",
        label: "Refund an order",
        allowed: true,
        through: ["support"],
        text: "Up to 1,000 DKK each time.",
      },
      {
        ...shared,
        action: "create",
        label: "Create a product",
        allowed: false,
        through: [],
        text: "Not allowed. Merchandisers may.",
      },
    ],
  });
  const [may, mayNot] = [...(canDo()?.querySelectorAll("li") ?? [])];
  expect(may?.textContent).toBe(
    "Refund an orderUp to 1,000 DKK each time.Through Support",
  );
  expect(mayNot?.textContent).toBe(
    "Create a productNot allowed. Merchandisers may.",
  );
  expect(mayNot?.querySelector("h4")?.className).toContain("text-ink-muted");
});

it("does not show a person's actions as none while they load or after a failed read", async () => {
  await openPerson(undefined);
  expect(canDo()?.querySelector("[data-loading]")).not.toBeNull();
  expect(canDo()?.querySelector("li")).toBeNull();
  act(() => {
    client
      .getQueryCache()
      .find({ queryKey: personActionsQuery("ann@example.com").queryKey })
      ?.setState({
        status: "error",
        error: new ApiError(503, "refused", "Ask your admin."),
      });
  });
  await until(() => canDo()?.querySelector("[role=alert]") != null);
  expect(canDo()?.textContent).toContain("Ask your admin.");
  expect(canDo()?.querySelector("li")).toBeNull();
  expect(button("Try again", front())).toBeDefined();
});

const HELD = {
  by: { name: "Alex Winther", email: "alex@example.com" },
  at: "2026-11-02T14:05:00Z",
  reason: "Orders were booked twice.",
};
const PAUSES: Pauses = {
  can_change: true,
  apps: [
    {
      name: "purchasing",
      label: "Purchasing",
      owner: "kim@example.com",
      paused: null,
      waiting: 0,
      permissions: [
        {
          name: "see_orders",
          label: "See orders",
          writes: false,
          sensitive: false,
          roles: [
            { role: "buyer", label: "Buyer", people: 1 },
            { role: "viewer", label: "Viewer", people: 1234 },
            { role: "guest", label: "Guest", people: null },
          ],
        },
        {
          name: "change_cost",
          label: "Change costs",
          writes: true,
          sensitive: true,
          roles: [{ role: "lead", label: "Purchasing lead", people: 0 }],
        },
      ],
    },
    {
      name: "staff",
      label: "Staff",
      owner: "sam@example.com",
      paused: HELD,
      waiting: 0,
      permissions: [
        {
          name: "see",
          label: "See the team",
          writes: false,
          sensitive: false,
          roles: [],
        },
      ],
    },
  ],
  connections: [
    {
      name: "shop",
      label: "Shop",
      host: "shop.example.com",
      actions: ["Create a product", "Refund an order"],
      paused: null,
      waiting: 3,
    },
  ],
};
const APPS_TAB = "/admin/access?tab=apps";
const openApps = (pauses: Pauses = PAUSES, path = APPS_TAB) =>
  openPeople([person("ann@example.com")], [], path, [
    [pausesQuery.queryKey, pauses],
  ]);
const listNamed = (label: string) =>
  document.querySelector(`main table[aria-label="${label}"]`);
const groupsOf = (label: string) => [
  ...(listNamed(label)?.querySelectorAll("tbody") ?? []),
];

it("has a tab for apps only where the project has an app or a connection", async () => {
  await openApps(
    { can_change: true, apps: [], connections: [] },
    "/admin/access",
  );
  expect(tabs()).toEqual(["People1", "Sign-in rules0"]);
  act(() => root?.unmount());
  document.body.replaceChildren();
  await openApps({ ...PAUSES, apps: [] }, "/admin/access");
  expect(tabs()).toEqual(["People1", "Sign-in rules0", "Apps1"]);
  act(() => root?.unmount());
  document.body.replaceChildren();
  await openApps();
  expect(tabs()).toEqual(["People1", "Sign-in rules0", "Apps3"]);
  expect(button("Add person")).toBeUndefined();
  // Its times are the reader's own.
  expect(document.querySelector("main header")?.textContent).not.toContain(
    "UTC",
  );
});

it("lists what people can do in each app and who, and what goes through each system", async () => {
  vi.stubEnv("TZ", "Europe/Copenhagen");
  await openApps();
  expect(document.querySelector("main")?.textContent).toContain(
    "What a person does inside an app is in the app's own log, not here.",
  );
  const [purchasing, staff] = groupsOf("Your own apps");
  const cells = (group: Element | undefined) =>
    [...(group?.querySelectorAll("tr") ?? [])].map((row) =>
      [...row.querySelectorAll("td.data-cell")].map((cell) => cell.textContent),
    );
  expect(purchasing?.querySelector("th")?.textContent).toBe(
    "Purchasingkim@example.com",
  );
  expect(cells(purchasing)).toEqual([
    ["See orders", "Buyer 1 personViewer 1,234 peopleGuest some of them"],
    ["Change costsSensitiveChanges something", "Purchasing lead nobody yet"],
  ]);
  const held = staff?.querySelector("th");
  // By the reader's own clock, whose zone the title says.
  expect(held?.textContent).toBe(
    "Staffsam@example.comPaused by Alex Winther on 2 Nov 2026 at 15:05Orders were booked twice.",
  );
  expect(held?.querySelector("time")?.title).toBe("2 Nov 2026, 15:05 CET");
  vi.unstubAllEnvs();
  expect(cells(staff)).toEqual([["See the team", "No role has this"]]);
  const [shop] = groupsOf("Outside systems");
  expect(shop?.querySelector("th")?.textContent).toBe("Shopshop.example.com");
  expect(cells(shop)).toEqual([["Create a product, Refund an order"]]);
  expect(button("Pause Purchasing")?.textContent).toBe("Pause");
  expect(button("Resume Staff")?.textContent).toBe("Resume");
  expect(button("Pause Shop")).toBeDefined();
});

it("shows who only reads access the same without a button", async () => {
  await openApps({ ...PAUSES, can_change: false });
  expect(groupsOf("Your own apps")).toHaveLength(2);
  expect(document.querySelector("main table button")).toBeNull();
  expect(listNamed("Your own apps")?.querySelectorAll("thead th")).toHaveLength(
    3,
  );
});

it("shows who may not read access neither the tab nor what it held", async () => {
  await open(APPS_TAB, ["people"], null, "403", [
    [pausesQuery.queryKey, PAUSES],
  ]);
  expect(tabs()).not.toContain("Apps");
  expect(document.querySelector("main table")).toBeNull();
  expect(document.querySelector("main [role=alert]")?.textContent).toContain(
    "Ask your admin.",
  );
});

it("says that the apps could not be read, with a way to try again", async () => {
  await open(APPS_TAB, pausesQuery.queryKey, null, "503");
  expect(document.querySelector("main [role=alert]")?.textContent).toContain(
    "Ask your admin.",
  );
  expect(button("Try again")).toBeDefined();
  expect(tabs()).toContain("Apps");
});

it("asks before it pauses, says what stops, and sends the reason", async () => {
  await openApps();
  press("Pause Shop");
  expect(front().querySelector("h2")?.textContent).toBe("Pause Shop?");
  expect(
    [...front().querySelectorAll("form p")].map((line) => line.textContent),
  ).toEqual([
    "Stops the actions that send through this connection. Syncs and pipelines keep running.",
    "3 sends are waiting. They will not go out. People can send them again later.",
    "What is already on its way still finishes.",
  ]);
  press("Keep running", front());
  expect(document.querySelector("dialog[open]")).toBeNull();
  expect(changePause).not.toHaveBeenCalled();

  press("Pause Purchasing");
  // Nothing waits, so no number is said.
  expect(
    [...front().querySelectorAll("form p")].map((line) => line.textContent),
  ).toEqual([
    "Nobody can open it, and its figures and tasks are gone from pages and inboxes until you resume it. Figures already loaded from its feeds stay as they are and get no newer.",
    "What is already on its way still finishes.",
  ]);
  const why = front().querySelector("input");
  expect(why?.maxLength).toBe(200);
  expect(why?.closest("label")?.textContent).toBe(
    "WhyOptional, only people who can read Access or the audit log see it",
  );
  type(why, " Wrong prices ");
  vi.mocked(changePause).mockResolvedValueOnce({
    name: "purchasing",
    label: "Purchasing",
    waiting: 0,
    paused: { ...HELD, reason: "Wrong prices" },
  });
  press("Pause Purchasing", front());
  await until(() => document.querySelector("dialog[open]") === null);
  expect(vi.mocked(changePause).mock.calls[0]?.[0]).toEqual({
    kind: "app",
    name: "purchasing",
    reason: "Wrong prices",
  });
  expect(groupsOf("Your own apps")[0]?.textContent).toContain("Wrong prices");
  expect(button("Resume Purchasing")).toBeDefined();
});

it("keeps the question open when the pause fails, with the api's words", async () => {
  await openApps();
  press("Pause Purchasing");
  vi.mocked(changePause).mockRejectedValueOnce(
    new ApiError(503, "unavailable", "Nothing was changed."),
  );
  press("Pause Purchasing", front());
  await until(() => front().querySelector("[role=alert]") !== null);
  expect(front().querySelector("[role=alert]")?.textContent).toContain(
    "Nothing was changed.",
  );
  expect(
    button("Pause Purchasing", listNamed("Your own apps") ?? document),
  ).toBeDefined();
});

it("resumes at once, and says beside it when that fails", async () => {
  await openApps();
  vi.mocked(changePause).mockRejectedValueOnce(
    new ApiError(403, "forbidden", "Ask an administrator."),
  );
  press("Resume Staff");
  const staff = () => groupsOf("Your own apps")[1];
  await until(() => staff()?.querySelector("[role=alert]") != null);
  expect(document.querySelector("dialog[open]")).toBeNull();
  expect(staff()?.textContent).toContain("Ask an administrator.");
  expect(staff()?.textContent).toContain("Paused by Alex Winther");

  vi.mocked(changePause).mockResolvedValueOnce({
    name: "staff",
    label: "Staff",
    waiting: 0,
    paused: null,
  });
  press("Resume Staff");
  await until(() => button("Pause Staff") !== undefined);
  expect(vi.mocked(changePause).mock.calls.at(-1)?.[0]).toEqual({
    kind: "app",
    name: "staff",
  });
  expect(staff()?.textContent).not.toContain("Paused by");
  expect(staff()?.querySelector("[role=alert]")).toBeNull();
});
