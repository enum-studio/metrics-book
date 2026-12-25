import { DEFAULT_NUMBER_BRAND, formatValue } from "@metrics-book/charts";
import { HOME_TILE_VIEW, keyNumbers } from "@metrics-book/charts/page-queries";
import {
  focusManager,
  onlineManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as apiClient from "../api/client";
import { connectionsQuery } from "../admin/data";
import { ApiError } from "../api/client";
import { treeQuery, type Tree } from "../api/catalog";
import { ownHomeQuery, type TeamHome } from "../api/curation";
import { followsQuery } from "../catalog/metric/ownership";
import {
  metricQuery,
  resolveView,
  type Metric,
  type Values,
  valuesQuery,
} from "../catalog/values/queries";
import { inboxCountQuery } from "../inbox/data";
import { shellQuery, type Shell } from "../pages/data";
import { personalCountQuery } from "../questions/data";
import { type Pin, pinsQuery, type Pins } from "../saved/queries";
import { brandQuery, parseBrand } from "../shell/brand";
import { compactValue } from "../pages/blocks/kpi-tiles";
import { DEFAULT_LOOK } from "../shell/brand-look.fixture";
import { meQuery } from "../shell/theme";
import { viewingQuery } from "../shell/viewing";
import {
  type AttentionKind,
  type HealthItem,
  metricOwnershipQuery,
  type MetricOwnership,
  type QuestionsForMe,
  questionsForMeQuery,
  type RecentItem,
} from "./data";
import Home from "./page";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

// An absolute origin, so each request reaches the fetch a test spies on.
vi.mock("../api/client", async (importOriginal) => {
  const client = await importOriginal<typeof apiClient>();
  return {
    ...client,
    api: client.createApi({
      baseUrl: "https://app.example.test",
      fetch: (request) => fetch(request),
    }),
  };
});

// ECharts draws nothing in jsdom; the trend line is checked by what it is given.
vi.mock("../charts/line", () => ({
  LineView: (props: { categories: string[]; sparkline?: boolean }) => (
    <div
      data-line
      data-sparkline={props.sparkline === true ? "yes" : "no"}
      data-points={String(props.categories.length)}
    />
  ),
}));

const ME = {
  kind: "person" as const,
  id: "viewer",
  name: "Viewer",
  email: "Viewer@Example.test",
  may_admin: false,
  access_version: "v1",
  theme: "system" as const,
};
const DEMO = {
  kind: "anonymous" as const,
  id: "anonymous",
  email: "",
  name: "Public demo",
  may_admin: false,
  access_version: "v1",
  theme: "system" as const,
};

const metric = (name: string) => ({
  name,
  label: `Metric ${name}`,
  dataset: "shop",
  tier: null,
  summary: name === "m0" ? "What the shop sold." : null,
});
const TREE: Tree = {
  bridge: null,
  domains: [
    { name: "sales.orders", metrics: ["m0", "m1", "m2", "m3"].map(metric) },
    { name: "costs", metrics: ["m4", "m5", "m6", "m7", "m8"].map(metric) },
  ],
  datasets: [],
  terms: [],
  truncated: false,
  catalog: { git_sha: "abc1234", synced_at: "2026-11-30T10:00:00Z" },
};

const SHELL: Shell = {
  days: { today: "2026-12-02", through: "2026-12-01" },
  guides: [],
  guide_jobs: [],
  groups: [
    {
      name: "Finance",
      teams: ["finance"],
      pages: [
        {
          path: "finance/profit",
          title: "Profit",
          kind: "dashboard",
          subpages: [],
          badge: null,
          icon: null,
        },
        {
          path: "goals",
          title: "Goals",
          kind: "dashboard",
          app: "goals",
          subpages: [],
          badge: null,
          icon: null,
        },
      ],
    },
    {
      name: "Marketing",
      teams: ["marketing"],
      pages: [
        {
          path: "marketing/acquisition",
          title: "Acquisition",
          kind: "dashboard",
          subpages: [],
          badge: null,
          icon: null,
        },
      ],
    },
    {
      name: "Metrics Book",
      book: true,
      pages: [
        {
          path: "book/start",
          title: "Start here",
          kind: "guide",
          subpages: [],
          badge: null,
          icon: null,
        },
      ],
    },
  ],
  filters: [],
  exports: [],
  csv: true,
  ui: { enabled: true, sections: { off: [] }, links: {} },
};

const owner = (
  name: string,
  email: string | null,
  following = false,
): MetricOwnership => ({
  metric: name,
  owner: email === null ? null : { email, name: null, title: null },
  owner_team: null,
  follower_count: 0,
  following,
  can_assign: false,
});

const TEAM: TeamHome = {
  role: "finance",
  heading: "Finance",
  revision: "1",
  item_count: 3,
  declared: true,
  items: [
    {
      id: "00000000-0000-4000-8000-000000000001",
      position: 0,
      kind: "area",
      label: "Sales",
      target_name: "sales",
      link: "/catalog?area=sales",
      link_target: null,
      metric_count: 4,
    },
    {
      id: "00000000-0000-4000-8000-000000000002",
      position: 1,
      kind: "page",
      label: "Profit",
      target_name: "finance/profit",
      link: "/pages/finance/profit",
      link_target: { kind: "page", key: { path: "finance/profit" } },
    },
    {
      id: "00000000-0000-4000-8000-000000000003",
      position: 2,
      label: "Unavailable",
      unavailable: true,
    },
  ],
};

type Person = {
  pins?: Pins["items"];
  owners?: MetricOwnership[];
  /** The follows read; by default the owners rows the person follows. */
  follows?: string[];
  questions?: QuestionsForMe["questions"];
  forMe?: number;
  unread?: number;
  team?: TeamHome[];
  /** The person's attention choice; absent leaves the api's field out. */
  attention?: AttentionKind[];
  /** The home read's recents; null as during a view-as. */
  recent?: RecentItem[] | null;
  health?: HealthItem[];
};

const BRAND = parseBrand({
  name: "Test",
  paths: {},
  ...DEFAULT_NUMBER_BRAND,
  ...DEFAULT_LOOK,
});

let root: Root | undefined;
afterEach(() => {
  vi.restoreAllMocks();
  act(() => root?.unmount());
  document.body.replaceChildren();
});

async function open(
  fill: (client: QueryClient) => void,
  path = "/",
  /**
   * Let queries without data fetch, to see what the screen asks the api for;
   * "stale" lets every read go stale at once, so a refocus refetches all but
   * those that keep their own staleness.
   */
  live: boolean | "stale" = false,
): Promise<QueryClient> {
  const client = new QueryClient({
    defaultOptions: {
      queries:
        live === "stale"
          ? { staleTime: 0, retry: false }
          : live
            ? { staleTime: Infinity, retry: false }
            : { enabled: false },
    },
  });
  client.setQueryData(shellQuery.queryKey, SHELL);
  client.setQueryData(treeQuery.queryKey, TREE);
  client.setQueryData(brandQuery.queryKey, BRAND);
  fill(client);
  const router = createRouter({
    routeTree: createRootRoute({ component: Home }),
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
  return client;
}

const asPerson =
  ({
    pins = [],
    owners = [],
    follows,
    questions = [],
    forMe,
    unread = 0,
    team,
    attention,
    recent = [],
    health = [],
  }: Person = {}) =>
  (client: QueryClient) => {
    client.setQueryData(meQuery.queryKey, ME);
    client.setQueryData(viewingQuery.queryKey, null);
    client.setQueryData(pinsQuery.queryKey, { items: pins, revision: "r1" });
    client.setQueryData(metricOwnershipQuery.queryKey, owners);
    client.setQueryData(followsQuery.queryKey, {
      metrics:
        follows ??
        owners.filter((row) => row.following).map((row) => row.metric),
    });
    client.setQueryData(questionsForMeQuery.queryKey, {
      questions,
      next_cursor: null,
    });
    client.setQueryData(personalCountQuery.queryKey, {
      for_me_open: forMe ?? questions.length,
      asked_by_me_open: 0,
    });
    client.setQueryData(inboxCountQuery().queryKey, { unread_count: unread });
    client.setQueryData(connectionsQuery(true).queryKey, {
      connections: [],
      service_account_credentials: [],
      truncated: false,
    });
    client.setQueryData(ownHomeQuery.queryKey, {
      fallback: team === undefined,
      sections: team ?? [],
      next_cursor: null,
      ...(attention === undefined ? {} : { attention }),
      recent: recent === null ? null : { items: recent },
      health: { count: health.length, items: health },
    });
  };

const sections = () =>
  [...document.querySelectorAll("[data-home-section]")].map((section) =>
    section.getAttribute("data-home-section"),
  );
const hrefs = (selector: string) =>
  [...document.querySelectorAll(selector)].map((link) =>
    link.getAttribute("href"),
  );

it("gives the demo's visitor the project's pages and nothing that needs a sign-in", async () => {
  await open((cache) => {
    cache.setQueryData(meQuery.queryKey, DEMO);
  });
  expect(document.querySelector("h1")?.textContent).toBe("Home");
  expect(sections()).toEqual(["team"]);
  expect(document.querySelector("#home-team")?.textContent).toBe("Pages");
  // Every team's pages, grouped; the Metrics Book has its own place in the sidebar.
  expect(
    [...document.querySelectorAll("[data-home-section] h3")].map(
      (heading) => heading.textContent,
    ),
  ).toEqual(["Finance", "Marketing"]);
  expect(hrefs("[data-team-item]")).toEqual([
    "/pages/finance/profit",
    "/goals",
    "/pages/marketing/acquisition",
  ]);
  expect(document.body.textContent).not.toMatch(/pin|sign in/iu);
  expect(document.querySelector("button")).toBeNull();
});

it("asks the api for nothing the demo's visitor may not read", async () => {
  const requests: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
    requests.push(
      new URL(input instanceof Request ? input.url : String(input)).pathname,
    );
    return Promise.resolve(Response.json({}, { status: 404 }));
  });
  await open(
    (cache) => {
      cache.setQueryData(meQuery.queryKey, DEMO);
    },
    "/",
    true,
  );
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  // The shell and tree are already read; no pins, owners, questions, alerts, viewing or role home.
  expect(requests).toEqual([]);
  expect(document.querySelector("h1")?.textContent).toBe("Home");
});

it("shows the demo's visitor only the team the sidebar chose", async () => {
  localStorage.setItem("mb-page-rail:team:anonymous", "marketing");
  try {
    await open((cache) => {
      cache.setQueryData(meQuery.queryKey, DEMO);
    });
    expect(document.querySelector("#home-team")?.textContent).toBe(
      "Your team · Marketing",
    );
    expect(hrefs("[data-team-item]")).toEqual(["/pages/marketing/acquisition"]);
  } finally {
    localStorage.removeItem("mb-page-rail:team:anonymous");
  }
});

it("gives a new person Customize beside the key numbers, then their team's home", async () => {
  await open(asPerson({ team: [TEAM] }));
  expect(sections()).toEqual(["key-numbers", "team-finance"]);
  expect(
    document.querySelector("[data-home-section=key-numbers] button")
      ?.textContent,
  ).toBe("Customize");
  expect(document.querySelector("#home-team-finance")?.textContent).toBe(
    "Your team · Finance",
  );
  // The curated pages only; an item the person cannot see is left out.
  expect(hrefs("[data-team-item]")).toEqual([
    "/catalog?area=sales",
    "/pages/finance/profit",
  ]);
  expect(document.body.textContent).toContain("Area · 4 metrics");
});

it("points a person with no connected app to the steps", async () => {
  await open(asPerson({ team: [TEAM] }));
  const nudge = document.querySelector("[data-home-connect]");
  expect(nudge?.textContent).toContain(
    "Ask about your numbers from Claude or ChatGPT",
  );
  expect(nudge?.querySelector("a")?.getAttribute("href")).toBe(
    "/settings/connections#connect",
  );
});

it("says nothing about connecting while the settings section is off", async () => {
  await open((cache) => {
    asPerson({ team: [TEAM] })(cache);
    cache.setQueryData(shellQuery.queryKey, {
      ...SHELL,
      ui: { enabled: true, sections: { off: ["settings"] }, links: {} },
    });
  });
  // The steps live in settings, so the nudge would only lead to not found.
  expect(document.querySelector("[data-home-connect]")).toBeNull();
});

it("says nothing about connecting once a person has connected an app", async () => {
  await open((client) => {
    asPerson({ team: [TEAM] })(client);
    client.setQueryData(connectionsQuery(true).queryKey, {
      connections: [
        {
          client: { id: "claude", name: "Claude" },
          created_at: "2026-12-01T00:00:00Z",
          expires_at: null,
          id: "c1",
          kind: "oauth_client",
          last_used_at: "2026-12-02T00:00:00Z",
          person: { email: "viewer@example.test", id: "viewer" },
          revoke: "/",
          scopes: ["metrics:read", "offline_access"],
        },
      ],
      service_account_credentials: [],
      truncated: false,
    });
  });
  expect(document.querySelector("[data-home-connect]")).toBeNull();
});

it("falls back to the project's pages when nobody curated a home", async () => {
  await open(asPerson());
  expect(sections()).toEqual(["key-numbers", "team"]);
  expect(hrefs("[data-team-item]")).toEqual([
    "/pages/finance/profit",
    "/goals",
    "/pages/marketing/acquisition",
  ]);
});

it("leaves a Goals card off the home's pages while the goals section is off", async () => {
  await open((cache) => {
    asPerson()(cache);
    cache.setQueryData(shellQuery.queryKey, {
      ...SHELL,
      ui: { enabled: true, sections: { off: ["goals"] }, links: {} },
    });
  });
  expect(hrefs("[data-team-item]")).toEqual([
    "/pages/finance/profit",
    "/pages/marketing/acquisition",
  ]);
});

it("shows each section in order, each thing once", async () => {
  const owners = [
    ...["m0", "m1", "m2", "m3", "m4", "m5", "m6"].map((name) =>
      owner(`shop.${name}`, "viewer@example.test", name === "m0"),
    ),
    owner("shop.m7", "someone@example.test", true),
    owner("shop.m8", null),
  ];
  await open(
    asPerson({
      pins: [
        {
          kind: "page",
          target: "finance/profit",
          position: 0,
          label: "Profit",
          href: "/pages/finance/profit",
          link_target: { kind: "page", key: { path: "finance/profit" } },
          state: "ok",
        },
        {
          kind: "metric",
          target: "shop.m0",
          position: 1,
          label: "Metric m0",
          href: "/catalog/metrics/shop/m0",
          link_target: { kind: "metric", key: { dataset: "shop", name: "m0" } },
          state: "ok",
        },
        {
          kind: "metric",
          target: "shop.hidden",
          position: 2,
          label: "Hidden metric",
          href: "/catalog/metrics/shop/hidden",
          link_target: null,
          state: "hidden",
        },
      ],
      owners,
      questions: [
        {
          id: "00000000-0000-4000-8000-000000000010",
          title: "Why did returns jump?",
          status: "open",
          answer_count: 0,
          asked_by: "Ann",
          asked_client: null,
          asked_via: "web",
          created_at: "2026-11-30T10:00:00Z",
          updated_at: "2026-11-30T10:00:00Z",
          docs_state: "none",
          resource: {
            kind: "metric",
            key: "shop.m1",
            label: "Metric m1",
            href: "/catalog/metrics/shop/m1",
            link_target: {
              kind: "metric",
              key: { dataset: "shop", name: "m1" },
            },
          },
          routed_to: { kind: "person", label: "Viewer" },
        },
      ],
      forMe: 7,
      unread: 3,
      team: [TEAM],
    }),
  );
  expect(sections()).toEqual([
    "attention",
    "key-numbers",
    "pins",
    "yours",
    "following",
    "team-finance",
  ]);

  const attention = document.querySelector("[data-home-section=attention]");
  expect(
    [...(attention?.querySelectorAll("[data-attention]") ?? [])].map((row) =>
      row.getAttribute("data-attention"),
    ),
  ).toEqual(["question", "alerts"]);
  expect(attention?.textContent).toContain("Why did returns jump?");
  expect(attention?.textContent).toContain("3 unread alerts");
  expect(hrefs("[data-home-section=attention] a")).toEqual([
    "/questions?tab=you",
    "/questions/00000000-0000-4000-8000-000000000010",
    "/inbox",
  ]);

  // The pinned metrics are the key numbers, the hidden one as a tile with its
  // menu; the page is pinned as a card like Recent's.
  const numbers = document.querySelector("[data-home-section=key-numbers]");
  expect(
    [...(numbers?.querySelectorAll("[data-pin]") ?? [])].map((tile) =>
      tile.getAttribute("data-pin"),
    ),
  ).toEqual(["metric", "metric"]);
  expect(numbers?.querySelector("[data-key-number]")).toBeNull();
  expect(numbers?.textContent).toContain("Sales · Orders");
  expect(numbers?.textContent).toContain("What the shop sold.");
  expect(numbers?.querySelector("[data-pin-hidden]")?.textContent).toContain(
    "Hidden for you",
  );
  expect(
    numbers?.querySelectorAll("li button[aria-haspopup=dialog]"),
  ).toHaveLength(2);
  const pins = document.querySelector("[data-home-section=pins]");
  expect(pins?.querySelector("[data-pin]")).toBeNull();
  const page = pins?.querySelector("[data-also-pinned] li a");
  expect(page?.textContent).toBe("Profit");
  expect(page?.querySelector("svg")).not.toBeNull();
  expect(pins?.querySelectorAll("button[aria-haspopup=dialog]")).toHaveLength(
    1,
  );

  // Yours: five of seven, the email matched without case, and All opens the rest.
  const yours = () =>
    [
      ...document.querySelectorAll(
        "[data-home-section=yours] [data-home-metric]",
      ),
    ].map((row) => row.getAttribute("data-home-metric"));
  expect(yours()).toEqual([
    "shop.m0",
    "shop.m1",
    "shop.m2",
    "shop.m3",
    "shop.m4",
  ]);
  const all = document.querySelector<HTMLButtonElement>(
    "[data-home-section=yours] button[aria-expanded]",
  );
  expect(all?.textContent).toBe("All 7");
  act(() => {
    all?.click();
  });
  expect(yours()).toHaveLength(7);

  // Following leaves out m0, which is already in Yours, and reads labels from the tree.
  expect(
    document.querySelector("[data-home-section=following] a")?.textContent,
  ).toBe("Metric m7");
  expect(
    [
      ...document.querySelectorAll(
        "[data-home-section=following] [data-home-metric]",
      ),
    ].map((row) => row.getAttribute("data-home-metric")),
  ).toEqual(["shop.m7"]);
});

it("announces loading until the person's sections are read", async () => {
  await open((cache) => {
    cache.setQueryData(meQuery.queryKey, ME);
    cache.setQueryData(viewingQuery.queryKey, null);
  });
  expect(document.querySelector('[role="status"]')?.textContent).toBe(
    "Loading your home",
  );
});

it("shows a refused section in place and keeps the rest", async () => {
  await open((cache) => {
    asPerson({ team: [TEAM] })(cache);
    cache
      .getQueryCache()
      .find({ queryKey: pinsQuery.queryKey })
      ?.setState({
        status: "error",
        data: undefined,
        error: new ApiError(
          403,
          "saved.person_required",
          "Pins and saved folders belong to a person.",
        ),
      });
  });
  expect(
    document.querySelector("[data-home-section=pins] [role=alert]")
      ?.textContent,
  ).toContain("Pins and saved folders belong to a person.");
  expect(sections()).toContain("team-finance");
});

it("shows a failed session read instead of an empty home", async () => {
  await open((cache) => {
    cache
      .getQueryCache()
      .build(cache, { queryKey: meQuery.queryKey })
      .setState({
        status: "error",
        error: new ApiError(
          503,
          "unavailable",
          "Your session could not be checked.",
        ),
      });
  });
  expect(document.querySelector('[role="alert"]')?.textContent).toContain(
    "Your session could not be checked.",
  );
});

it("leads with the team's numbers, without their name cards, until the person pins", async () => {
  const team: TeamHome = {
    ...TEAM,
    items: [
      ...TEAM.items,
      {
        id: "00000000-0000-4000-8000-000000000004",
        position: 3,
        kind: "metric",
        label: "Metric m5",
        target_name: "shop.m5",
        link: "/catalog/metrics/shop/m5",
        link_target: {
          kind: "metric",
          key: { dataset: "shop", name: "m5" },
        },
      },
    ],
    key_numbers: [{ dataset: "shop", metric: "m5" }],
  };
  await open(asPerson({ team: [team] }));
  const numbers = () =>
    document.querySelector("[data-home-section=key-numbers]");
  expect(numbers()?.querySelector("h2")?.textContent).toBe(
    "Key numbers · Finance",
  );
  expect(
    [...document.querySelectorAll("[data-key-number]")].map((tile) =>
      tile.getAttribute("data-key-number"),
    ),
  ).toEqual(["shop.m5"]);
  expect(document.querySelector("[data-team-item=metric]")).toBeNull();

  act(() => root?.unmount());
  document.body.replaceChildren();
  await open(
    asPerson({
      team: [team],
      pins: [
        {
          kind: "metric",
          target: "shop.m1",
          position: 0,
          label: "Metric m1",
          href: "/catalog/metrics/shop/m1",
          link_target: null,
          state: "ok",
        },
      ],
    }),
  );
  expect(numbers()?.querySelector("h2")?.textContent).toBe("Key numbers");
  expect(
    document.querySelector("[data-team-item=metric]")?.getAttribute("href"),
  ).toBe("/catalog/metrics/shop/m5");
});

it("reads only the team's pages while an admin views as someone", async () => {
  const client = await open((cache) => {
    asPerson({ team: [TEAM] })(cache);
    cache.setQueryData(viewingQuery.queryKey, {
      user: { id: "other", name: "Other", email: "other@example.test" },
      expires_at: "2026-12-01T12:15:00Z",
    } as never);
    cache.removeQueries({ queryKey: pinsQuery.queryKey });
  });
  expect(sections()).toEqual(["team-finance"]);
  expect(client.getQueryCache().find({ queryKey: pinsQuery.queryKey })).toBe(
    undefined,
  );
});

const BLOCK = {
  matures_after_days: 0,
  date: "dates.calendar_date",
  periods: ["12m"],
  period: "12m",
  grain: "auto" as const,
  compare: "last_year" as const,
  breakdowns: {},
  breakdown: "none",
};
const definition = (name: string): Metric => ({
  name,
  label: `Metric ${name}`,
  dataset: "shop",
  tags: [],
  from_template: false,
  format: "#,##0",
  values: BLOCK,
});
const answer = (
  value: string | null,
  change: number | null,
  points: (string | null)[] = [],
): Values => ({
  metric: "shop.m0",
  through: "2026-11-30",
  period: "12m",
  from: "2025-12-01",
  to: "2026-11-30",
  grain: "month",
  compare: "last_year",
  headline: {
    value,
    comparison: "100",
    change,
    // The API calls any change under 0.5% flat.
    verdict:
      change === null
        ? null
        : Math.abs(change) < 0.005
          ? "flat"
          : change > 0
            ? "better"
            : "worse",
  },
  series: [
    {
      name: "current",
      points: points.map((point, index) => ({
        start: `2026-0${String(index + 1)}-01`,
        value: point,
        partial: false,
      })),
    },
  ],
  breakdown: null,
  aql: "explore {}",
  aql_exact: true,
  csv_url: "/csv",
});
const metricPin = (name: string, position: number): Pin => ({
  kind: "metric",
  target: `shop.${name}`,
  position,
  label: `Metric ${name}`,
  href: `/catalog/metrics/shop/${name}`,
  link_target: { kind: "metric", key: { dataset: "shop", name } },
  state: "ok",
});
const tile = (name: string) =>
  document.querySelector(
    `[data-home-section=key-numbers] [data-pin] a[href$="/${name}"]`,
  );

it.each([
  [0.00049, "0.0%", "flat"],
  [-0.00049, "0.0%", "flat"],
  [0.00051, "↑ 0.1%", "flat"],
  [-0.00051, "↓ 0.1%", "flat"],
  [0.003, "↑ 0.3%", "flat"],
  [-0.003, "↓ 0.3%", "flat"],
  [0.02, "↑ 2.0%", "better"],
])(
  "shows a pinned change of %s as %s, with no arrow when it rounds to zero",
  async (change, text, said) => {
    await open((cache) => {
      asPerson({ pins: [metricPin("m0", 0)] })(cache);
      cache.setQueryData(metricQuery("shop.m0").queryKey, definition("m0"));
      cache.setQueryData(
        valuesQuery("shop.m0", resolveView(BLOCK, {})).queryKey,
        answer("1234", change, ["1", "2", "3"]),
      );
    });
    const shown = tile("m0")?.querySelector("[data-home-change]");
    expect(shown?.textContent).toBe(text);
    expect(shown?.getAttribute("data-verdict")).toBe(said);
  },
);

it("shows a pinned metric's value, change on last year and trend, sharing the values page's answer when its default compares with last year", async () => {
  await open((cache) => {
    asPerson({ pins: [metricPin("m0", 0)] })(cache);
    cache.setQueryData(metricQuery("shop.m0").queryKey, definition("m0"));
    // BLOCK's default compare is last year, so the values page's default view is the tile's.
    cache.setQueryData(
      valuesQuery("shop.m0", resolveView(BLOCK, {})).queryKey,
      answer("1234", 0.125, ["1", "2", "3"]),
    );
  });
  const figure = tile("m0");
  expect(
    figure?.querySelector("[data-home-value]")?.getAttribute("data-home-value"),
  ).toBe("ready");
  expect(figure?.textContent).toContain(formatValue("1234", "#,##0", BRAND));
  const change = figure?.querySelector("[data-home-change]");
  expect(change?.textContent).toBe(
    `↑ ${formatValue(0.125, "0.0%", { ...BRAND, signDisplay: "never" })}`,
  );
  expect(change?.getAttribute("data-verdict")).toBe("better");
  // The answer's own period and its last day, which a page's number runs past.
  expect(figure?.querySelector("[data-home-period]")?.textContent).toBe(
    "Last 12 months to 30 Nov, vs last year",
  );
  expect(
    figure?.querySelector("[data-line]")?.getAttribute("data-points"),
  ).toBe("3");
});

describe("a pinned tile's value by width", () => {
  const seed = (cache: QueryClient) => {
    asPerson({ pins: [metricPin("m0", 0)] })(cache);
    cache.setQueryData(metricQuery("shop.m0").queryKey, definition("m0"));
    cache.setQueryData(
      valuesQuery("shop.m0", resolveView(BLOCK, {})).queryKey,
      answer("106713.81", 0.125),
    );
  };
  const width = (wide: boolean) =>
    vi.stubGlobal("matchMedia", () => ({
      matches: wide,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }));
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    ["below 768 px", false],
    ["from 768 px up", true],
  ])(
    "shows the compact value %s, the full value in its title and name, on one line",
    async (_, wide) => {
      width(wide);
      await open(seed);
      const value = tile("m0")?.querySelector("[data-home-headline]");
      const full = formatValue("106713.81", "#,##0", BRAND);
      const compact = value?.querySelector("[aria-hidden]")?.textContent;
      expect(compact).toBe(
        compactValue(106713.81, "#,##0", BRAND) ?? "no compact form",
      );
      expect(compact?.length).toBeLessThan(full.length);
      expect(value?.getAttribute("title")).toBe(full);
      expect(value?.querySelector(".sr-only")?.textContent).toBe(full);
      // A number never breaks across lines.
      expect(value?.className).toContain("whitespace-nowrap");
      expect(value?.className).not.toContain("overflow-wrap");
    },
  );

  it("shows a value too short to compact as it is, with no title", async () => {
    width(true);
    await open((cache) => {
      seed(cache);
      cache.setQueryData(
        valuesQuery("shop.m0", resolveView(BLOCK, {})).queryKey,
        answer("8771", 0.125),
      );
    });
    const value = tile("m0")?.querySelector("[data-home-headline]");
    expect(value?.textContent).toBe(formatValue("8771", "#,##0", BRAND));
    expect(value?.getAttribute("title")).toBeNull();
  });
});

it("says No value, leaves a tile without a number while its read is pending, and says so once it failed", async () => {
  vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
    const request = input instanceof Request ? input : new Request(input);
    return new URL(request.url).pathname.endsWith("/shop.m2/values")
      ? Promise.resolve(
          Response.json(
            { error: "unavailable", message: "anfra is down." },
            { status: 503 },
          ),
        )
      : new Promise<Response>(() => undefined);
  });
  await open(
    (cache) => {
      asPerson({
        pins: [metricPin("m0", 0), metricPin("m1", 1), metricPin("m2", 2)],
      })(cache);
      for (const name of ["m0", "m1", "m2"])
        cache.setQueryData(
          metricQuery(`shop.${name}`).queryKey,
          definition(name),
        );
      cache.setQueryData(
        valuesQuery("shop.m0", resolveView(BLOCK, {})).queryKey,
        answer(null, null, ["1"]),
      );
    },
    "/",
    true,
  );
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
  expect(tile("m0")?.textContent).toContain("No value");
  // One point draws no line.
  expect(tile("m0")?.querySelector("[data-line]")).toBeNull();
  const card = (name: string) => tile(name)?.closest("li");
  const state = (name: string) =>
    card(name)
      ?.querySelector("[data-home-value]")
      ?.getAttribute("data-home-value");
  expect(state("m1")).toBe("none");
  expect(state("m2")).toBe("failed");
  for (const name of ["m1", "m2"])
    expect(card(name)?.querySelector("[data-home-change]")).toBeNull();
  expect(card("m1")?.textContent).not.toContain("could not be read");
  expect(card("m2")?.textContent).toContain("This number could not be read.");
  expect(card("m2")?.textContent).toContain("anfra is down.");
  // The button is no part of the link, which still opens the metric.
  expect(card("m2")?.querySelector("a button")).toBeNull();
  expect(tile("m2")?.textContent).toBe("Metric m2");
  expect(
    document.querySelector("[data-home-section=key-numbers] [role=alert]"),
  ).toBeNull();
});

it("draws Following from the follows read without waiting for the owners list", async () => {
  await open((cache) => {
    asPerson({ follows: ["shop.m7"] })(cache);
    cache.removeQueries({ queryKey: metricOwnershipQuery.queryKey });
  });
  expect(sections()).toContain("following");
  expect(sections()).not.toContain("yours");
});

it("counts every followed metric where Following's All opens them", async () => {
  await open(
    asPerson({
      owners: [owner("shop.m0", "viewer@example.test")],
      follows: ["m0", "m1", "m2", "m3", "m4", "m5", "m6"].map(
        (name) => `shop.${name}`,
      ),
    }),
  );
  const following = document.querySelector("[data-home-section=following]");
  // Six shown here, as m0 is in Yours; Settings lists all seven.
  expect(following?.querySelector("h2")?.textContent).toBe("Following6");
  const all = following?.querySelector<HTMLAnchorElement>(
    'a[href="/settings/following"]',
  );
  expect(all?.textContent).toBe("All 7 followed");
});

it("opens all of Yours in place and closes it again", async () => {
  await open(
    asPerson({
      owners: ["m0", "m1", "m2", "m3", "m4", "m5", "m6"].map((name) =>
        owner(`shop.${name}`, "viewer@example.test"),
      ),
    }),
  );
  const rows = () =>
    document.querySelectorAll("[data-home-section=yours] [data-home-metric]")
      .length;
  const toggle = document.querySelector<HTMLButtonElement>(
    "[data-home-section=yours] button[aria-expanded]",
  );
  expect(rows()).toBe(5);
  act(() => {
    toggle?.click();
  });
  expect(rows()).toBe(7);
  expect(toggle?.textContent).toBe("Fewer");
  expect(toggle?.getAttribute("aria-expanded")).toBe("true");
  act(() => {
    toggle?.click();
  });
  expect(rows()).toBe(5);
  expect(toggle?.textContent).toBe("All 7");
});

it("keeps the questions when the alert count fails, and says so on the alerts line only", async () => {
  await open((cache) => {
    asPerson({
      questions: [
        {
          id: "00000000-0000-4000-8000-000000000010",
          title: "Why did returns jump?",
          status: "open",
          answer_count: 0,
          asked_by: "Ann",
          asked_client: null,
          asked_via: "web",
          created_at: "2026-11-30T10:00:00Z",
          updated_at: "2026-11-30T10:00:00Z",
          docs_state: "none",
          resource: {
            kind: "metric",
            key: "shop.m1",
            label: "Metric m1",
            href: "/catalog/metrics/shop/m1",
            link_target: {
              kind: "metric",
              key: { dataset: "shop", name: "m1" },
            },
          },
          routed_to: { kind: "person", label: "Viewer" },
        },
      ],
    })(cache);
    cache
      .getQueryCache()
      .find({ queryKey: inboxCountQuery().queryKey })
      ?.setState({
        status: "error",
        data: undefined,
        error: new ApiError(503, "unavailable", "The inbox is down."),
      });
  });
  const attention = document.querySelector("[data-home-section=attention]");
  expect(
    [...(attention?.querySelectorAll("[data-attention]") ?? [])].map((each) =>
      each.getAttribute("data-attention"),
    ),
  ).toEqual(["question", "failed"]);
  expect(attention?.querySelector("[role=alert]")?.textContent).toContain(
    "Your unread alerts could not be loaded.",
  );
});

it("points to the catalog when the project has no pages and nobody curated a home", async () => {
  await open((cache) => {
    asPerson()(cache);
    cache.setQueryData(shellQuery.queryKey, {
      ...SHELL,
      groups: SHELL.groups.filter((group) => group.book === true),
    });
  });
  const team = document.querySelector("[data-home-section=team]");
  expect(team?.querySelector("[data-empty-state] h2")?.textContent).toBe(
    "No pages yet",
  );
  expect(team?.querySelector('a[href="/catalog"]')?.textContent).toBe(
    "Browse the catalog",
  );
});

describe("the pin menu", () => {
  type Call = { method: string; path: string; query: string; body: unknown };
  let calls: Call[];
  let reply: (call: Call) => Response;
  beforeEach(() => {
    calls = [];
    reply = () => Response.json({ items: [], revision: "r2" });
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const request =
        input instanceof Request ? input : new Request(String(input), init);
      const url = new URL(request.url);
      const text = await request.clone().text();
      const call = {
        method: request.method,
        path: url.pathname,
        query: url.search,
        body: text === "" ? null : (JSON.parse(text) as unknown),
      };
      // The pin menu's writes; a read the page refreshes keeps what it had.
      if (call.method === "GET") return new Promise<Response>(() => undefined);
      calls.push(call);
      return reply(call);
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const pins = [metricPin("m0", 0), metricPin("m1", 1), metricPin("m2", 2)];
  const choose = async (label: string, option: string) => {
    act(() => {
      document
        .querySelector<HTMLButtonElement>(
          `button[aria-label="Pin options for ${label}"]`,
        )
        ?.click();
    });
    const button = [
      ...document.querySelectorAll<HTMLButtonElement>("button.opt-row"),
    ].find((each) => each.textContent === option);
    expect(button, option).toBeDefined();
    await act(async () => {
      button?.click();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  };

  it("moves a pin at the revision it was read at", async () => {
    await open(asPerson({ pins }));
    await choose("Metric m2", "Move to the front");
    expect(calls).toEqual([
      {
        method: "PUT",
        path: "/api/v1/me/pins",
        query: "",
        body: {
          order: ["m2", "m0", "m1"].map((name) => ({
            kind: "metric",
            target: `shop.${name}`,
          })),
          revision: "r1",
        },
      },
    ]);
  });

  it("says why a move failed after the pins changed elsewhere", async () => {
    reply = () =>
      Response.json(
        {
          code: "pins.stale_revision",
          message: "Your pins changed since this page read them.",
          suggestion: "Reload the page and move it again.",
        },
        { status: 409 },
      );
    await open(asPerson({ pins }));
    await choose("Metric m0", "Move later");
    expect(document.querySelector(".pop-note[role=alert]")?.textContent).toBe(
      "Your pins changed since this page read them. Reload the page and move it again.",
    );
  });

  it("removes a pinned metric whose number is hidden from its card, with no Undo", async () => {
    const hidden = {
      kind: "metric" as const,
      target: "shop.cost",
      position: 3,
      label: "Cost",
      href: "/catalog/metrics/shop/cost",
      link_target: null,
      state: "hidden" as const,
    };
    await open(asPerson({ pins: [...pins, hidden] }));
    const card = document.querySelector("[data-pin-hidden]");
    await act(async () => {
      card
        ?.querySelector<HTMLButtonElement>("button[aria-label='Remove Cost']")
        ?.click();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(calls[0]).toMatchObject({
      method: "DELETE",
      path: "/api/v1/me/pins",
      query: "?kind=metric&target=shop.cost",
    });
    expect(document.body.textContent).toContain("Removed Cost");
    expect(
      [...document.querySelectorAll("button")].some(
        (each) => each.textContent === "Undo",
      ),
    ).toBe(false);
  });

  it("says a pinned metric whose number is withheld is hidden, and draws no number for it", async () => {
    const hidden = {
      kind: "metric" as const,
      target: "shop.cost",
      position: 3,
      label: "Cost",
      href: "/catalog/metrics/shop/cost",
      link_target: null,
      state: "hidden" as const,
    };
    await open(asPerson({ pins: [...pins, hidden] }));
    const card = document.querySelector("[data-pin-hidden]");
    expect(card?.textContent).toContain("Hidden for youCost");
    expect(card?.querySelector("button")?.textContent).toBe("Remove");
  });

  it("unpins, and Undo pins it again", async () => {
    await open(asPerson({ pins }));
    await choose("Metric m1", "Unpin");
    expect(calls[0]).toMatchObject({
      method: "DELETE",
      path: "/api/v1/me/pins",
      query: "?kind=metric&target=shop.m1",
    });
    const undo = [...document.querySelectorAll("button")].find(
      (each) => each.textContent === "Undo",
    );
    expect(document.body.textContent).toContain("Unpinned Metric m1");
    await act(async () => {
      undo?.click();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(calls.at(-1)).toMatchObject({
      method: "POST",
      path: "/api/v1/me/pins",
      body: { kind: "metric", target: "shop.m1" },
    });
  });
});

it("reads every page of the owners list", async () => {
  const cursors: (string | null)[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const cursor = url.searchParams.get("cursor");
    cursors.push(cursor);
    expect(url.searchParams.get("limit")).toBe("50");
    return Promise.resolve(
      Response.json(
        cursor === null
          ? {
              metrics: [owner("shop.m0", "viewer@example.test")],
              next_cursor: "page-2",
            }
          : { metrics: [owner("shop.m1", null, true)], next_cursor: null },
      ),
    );
  });
  const client = new QueryClient();
  const rows = await client.query(metricOwnershipQuery);
  expect(cursors).toEqual([null, "page-2"]);
  expect(rows.map((each) => each.metric)).toEqual(["shop.m0", "shop.m1"]);
});

/** The shell read failed, as the api answers a view-as or any other failure. */
const failShell = (cache: QueryClient, error: ApiError) =>
  cache
    .getQueryCache()
    .find({ queryKey: shellQuery.queryKey })
    ?.setState({ status: "error", data: undefined, error });
const viewAs = (cache: QueryClient) => {
  cache.setQueryData(viewingQuery.queryKey, {
    user: { id: "other", name: "Other", email: "other@example.test" },
    expires_at: "2026-12-01T12:15:00Z",
  } as never);
  failShell(
    cache,
    new ApiError(403, "access.impersonation_read_only", "Read only."),
  );
};

it("shows the curated home of the person viewed though the api refuses the shell to a view-as", async () => {
  await open((cache) => {
    asPerson({ team: [TEAM] })(cache);
    viewAs(cache);
  });
  expect(sections()).toEqual(["team-finance"]);
  expect(hrefs("[data-team-item]")).toEqual([
    "/catalog?area=sales",
    "/pages/finance/profit",
  ]);
  expect(document.querySelector("[role=alert]")).toBeNull();
});

it("draws nothing for the team while viewing as someone with no curated team", async () => {
  await open((cache) => {
    asPerson()(cache);
    viewAs(cache);
  });
  expect(sections()).not.toContain("team");
  expect(document.querySelector("[data-home-section=team]")).toBeNull();
  expect(document.querySelector("[role=alert]")).toBeNull();
});

it("says the team's pages failed when the shell fails for any other reason", async () => {
  await open((cache) => {
    asPerson()(cache);
    failShell(cache, new ApiError(500, "internal", "The api failed."));
  });
  expect(
    document.querySelector("[data-home-section=team] [role=alert]"),
  ).not.toBeNull();
});

it("reads definitions and values for the first 8 metric tiles only, and neither again when the tab comes back within 5 minutes", async () => {
  const names = Array.from({ length: 10 }, (_, index) => `m${String(index)}`);
  const reads: string[] = [];
  const definitions: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
    const request = input instanceof Request ? input : new Request(input);
    const path = new URL(request.url).pathname;
    const values = /^\/api\/v1\/metrics\/shop\.(m\d+)\/values$/u.exec(path);
    if (values !== null) {
      reads.push(values[1] ?? "");
      return Promise.resolve(Response.json(answer("1", 0.1, ["1", "2"])));
    }
    const metric = /^\/api\/v1\/metrics\/shop\.(m\d+)$/u.exec(path);
    if (metric !== null) {
      definitions.push(metric[1] ?? "");
      return Promise.resolve(Response.json(definition(metric[1] ?? "")));
    }
    // Every other read keeps the data the test gave it.
    return new Promise<Response>(() => undefined);
  });
  await open(
    (cache) => {
      asPerson({ pins: names.map((name, index) => metricPin(name, index)) })(
        cache,
      );
      // Its own page failed to read it: a tile with no number has none to miss.
      cache
        .getQueryCache()
        .build(cache, { queryKey: metricQuery("shop.m9").queryKey })
        .setState({
          status: "error",
          error: new ApiError(503, "unavailable", "anfra is down."),
          errorUpdateCount: 1,
        });
    },
    "/",
    "stale",
  );
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
  expect(reads).toEqual(names.slice(0, 8));
  expect(definitions).toEqual(names.slice(0, 8));
  expect(
    document.querySelectorAll(
      "[data-home-section=key-numbers] [data-home-value]",
    ),
  ).toHaveLength(8);
  expect(
    tile("m9")?.closest("li")?.querySelector("[data-home-value]"),
  ).toBeNull();
  expect(tile("m9")?.textContent).toContain("Metric m9");

  // Back to the tab: the app refetches stale reads on focus, but no tile reads
  // its definition or values again.
  await act(async () => {
    focusManager.setFocused(false);
    focusManager.setFocused(true);
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
  focusManager.setFocused(undefined);
  expect(reads).toHaveLength(8);
  expect(definitions).toHaveLength(8);
});

describe("Key numbers", () => {
  const leading = (name: string, tier: string | null) => ({
    ...metric(name),
    tier,
  });
  // Ten north stars between a driver and a guardrail, across two areas.
  const LEADING: Tree = {
    ...TREE,
    domains: [
      {
        name: "sales",
        metrics: [
          leading("d0", "driver"),
          ...["n0", "n1", "n2", "n3", "n4"].map((name) =>
            leading(name, "north_star"),
          ),
          leading("g0", "guardrail"),
        ],
      },
      {
        name: "costs",
        metrics: ["n5", "n6", "n7", "n8", "n9"].map((name) =>
          leading(name, "north_star"),
        ),
      },
    ],
  };
  const withLeads = (cache: QueryClient) => {
    cache.setQueryData(treeQuery.queryKey, LEADING);
  };
  const keyHrefs = () => hrefs("[data-home-section=key-numbers] a");

  it("shows a metric's short name on its tile and the full one on hover", async () => {
    await open((cache) => {
      cache.setQueryData(meQuery.queryKey, DEMO);
      cache.setQueryData(treeQuery.queryKey, {
        ...TREE,
        domains: [
          {
            name: "sales",
            metrics: [{ ...leading("n0", "north_star"), short_name: "Visits" }],
          },
        ],
      });
    });
    const name = document.querySelector("[data-key-number] .font-medium");
    expect(name?.textContent).toBe("Visits");
    expect(name?.getAttribute("title")).toBe("Metric n0");
  });

  it("leads the visitor's home with one tile per north star metric, in catalog order, at most 8", async () => {
    await open((cache) => {
      cache.setQueryData(meQuery.queryKey, DEMO);
      withLeads(cache);
      cache.setQueryData(metricQuery("shop.n0").queryKey, definition("n0"));
      cache.setQueryData(
        valuesQuery("shop.n0", resolveView(BLOCK, {})).queryKey,
        answer("1234", 0.125, ["1", "2", "3"]),
      );
    });
    expect(sections()).toEqual(["key-numbers", "team"]);
    expect(document.querySelector("#home-key-numbers")?.textContent).toBe(
      "Key numbers",
    );
    expect(keyHrefs()).toEqual(
      ["n0", "n1", "n2", "n3", "n4", "n5", "n6", "n7"].map(
        (name) => `/catalog/metrics/shop/${name}`,
      ),
    );
    const first = document.querySelector("[data-key-number='shop.n0']");
    expect(first?.textContent).toContain("Metric n0");
    expect(first?.textContent).toContain(formatValue("1234", "#,##0", BRAND));
    expect(
      first?.querySelector("[data-home-change]")?.getAttribute("data-verdict"),
    ).toBe("better");
    expect(first?.querySelector("[data-line]")).not.toBeNull();
    // The visitor cannot pin, so a tile has no menu.
    expect(document.querySelector("button")).toBeNull();
  });

  it("says that a metric has no values yet, instead of a tile that stays blank", async () => {
    await open((cache) => {
      cache.setQueryData(meQuery.queryKey, DEMO);
      withLeads(cache);
      cache.setQueryData(metricQuery("shop.n0").queryKey, {
        ...definition("n0"),
        values: null,
      });
    });
    const value = (name: string) =>
      document.querySelector(
        `[data-key-number='shop.${name}'] [data-home-value]`,
      );
    expect(value("n0")?.textContent).toBe("No values available yet");
    // One still on its way says nothing.
    expect(value("n1")?.textContent).toBe("");
  });

  const named =
    (...targets: string[]) =>
    (cache: QueryClient) => {
      cache.setQueryData(shellQuery.queryKey, {
        ...SHELL,
        home: {
          metrics: targets.map((target) => {
            const [dataset = "", metric = ""] = target.split(".");
            return { dataset, metric };
          }),
        },
      });
    };

  it("shows the metrics the project names for its home, in its order, over the north stars", async () => {
    await open((cache) => {
      cache.setQueryData(meQuery.queryKey, DEMO);
      withLeads(cache);
      named("shop.n7", "shop.d0", "shop.n2")(cache);
    });
    expect(keyHrefs()).toEqual(
      ["n7", "d0", "n2"].map((name) => `/catalog/metrics/shop/${name}`),
    );
  });

  it("skips a named metric the reader's catalog does not list", async () => {
    await open((cache) => {
      cache.setQueryData(meQuery.queryKey, DEMO);
      withLeads(cache);
      named("shop.n3", "other.n3", "shop.gone", "shop.n1")(cache);
    });
    expect(keyHrefs()).toEqual(
      ["n3", "n1"].map((name) => `/catalog/metrics/shop/${name}`),
    );
  });

  it("shows no north stars in place of named metrics the reader cannot see", async () => {
    await open((cache) => {
      cache.setQueryData(meQuery.queryKey, DEMO);
      withLeads(cache);
      named("shop.gone")(cache);
    });
    expect(sections()).toEqual(["team"]);
  });

  it("falls back to the north stars when the project names none", async () => {
    await open((cache) => {
      cache.setQueryData(meQuery.queryKey, DEMO);
      withLeads(cache);
    });
    expect(SHELL.home).toBeUndefined();
    expect(keyHrefs()).toHaveLength(8);
    expect(keyHrefs()[0]).toBe("/catalog/metrics/shop/n0");
  });

  // The api warms these reads before anyone asks (createHomeReads in
  // apps/api/src/services/visit-queries.ts): the same metrics, and the view
  // HOME_TILE_VIEW names, the rest of which the api fills in from the metric.
  it("reads its tiles as the api warms them: the metric's own view, against last year", async () => {
    const reads: { path: string; view: Record<string, string> }[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const request = input instanceof Request ? input : new Request(input);
      const url = new URL(request.url);
      if (url.pathname.endsWith("/values")) {
        reads.push({
          path: url.pathname,
          view: Object.fromEntries(url.searchParams),
        });
        return Promise.resolve(Response.json(answer("1", 0.1, ["1", "2"])));
      }
      const asked = /^\/api\/v1\/metrics\/shop\.(\w+)$/u.exec(url.pathname);
      return asked === null
        ? new Promise<Response>(() => undefined)
        : Promise.resolve(Response.json(definition(asked[1] ?? "")));
    });
    await open(
      (cache) => {
        cache.setQueryData(meQuery.queryKey, DEMO);
        withLeads(cache);
        named("shop.n7", "shop.gone", "shop.d0")(cache);
      },
      "/",
      "stale",
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    const warmed = keyNumbers(
      LEADING.domains.flatMap(({ metrics }) => metrics),
      [
        { dataset: "shop", metric: "n7" },
        { dataset: "shop", metric: "gone" },
        { dataset: "shop", metric: "d0" },
      ],
    );
    expect(reads).toEqual(
      warmed.map(({ dataset, name }) => ({
        path: `/api/v1/metrics/${dataset}.${name}/values`,
        view: {
          period: BLOCK.period,
          grain: BLOCK.grain,
          breakdown: BLOCK.breakdown,
          ...HOME_TILE_VIEW,
        },
      })),
    );
    expect(reads).toHaveLength(2);
  });

  it("says why a refused values read gave no number, offers no second try, and keeps the page", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const request = input instanceof Request ? input : new Request(input);
      const path = new URL(request.url).pathname;
      if (/^\/api\/v1\/metrics\/shop\.n\d+$/u.test(path))
        return Promise.resolve(
          Response.json(definition(path.split(".").at(-1) ?? "")),
        );
      return Promise.resolve(
        Response.json(
          { code: "access.denied", message: "Refused." },
          { status: 403 },
        ),
      );
    });
    await open(
      (cache) => {
        cache.setQueryData(meQuery.queryKey, DEMO);
        withLeads(cache);
      },
      "/",
      true,
    );
    const values = () =>
      [
        ...document.querySelectorAll(
          "[data-home-section=key-numbers] [data-home-value]",
        ),
      ].map((value) => value.getAttribute("data-home-value"));
    // Each figure reads its metric first, then the values that are refused.
    await act(() =>
      vi.waitFor(() => {
        expect(values()).toEqual(Array.from({ length: 8 }, () => "failed"));
      }),
    );
    expect(sections()).toEqual(["key-numbers", "team"]);
    const section = document.querySelector("[data-home-section=key-numbers]");
    expect(section?.textContent).toContain("Refused.");
    expect(section?.querySelector("button")).toBeNull();
    expect(document.querySelector("[role=alert]")).toBeNull();
  });

  it("keeps the reader on the tile when a second try is refused", async () => {
    let calls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const request = input instanceof Request ? input : new Request(input);
      if (!new URL(request.url).pathname.endsWith("/values"))
        return new Promise<Response>(() => undefined);
      calls += 1;
      return Promise.resolve(
        calls === 1
          ? Response.json(
              { error: "unavailable", message: "anfra is down." },
              { status: 503 },
            )
          : Response.json(
              { error: "access.denied", message: "Refused." },
              { status: 403 },
            ),
      );
    });
    await open(
      (cache) => {
        asPerson({ pins: [metricPin("m0", 0)] })(cache);
        cache.setQueryData(metricQuery("shop.m0").queryKey, definition("m0"));
      },
      "/",
      true,
    );
    const settle = () =>
      act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
    await settle();
    const card = document.querySelector("[data-pin=metric]");
    const again = card?.querySelector<HTMLButtonElement>(
      "[data-home-value=failed] button",
    );
    again?.focus();
    act(() => {
      again?.click();
    });
    await settle();
    expect(calls).toBe(2);
    expect(card?.textContent).toContain("Refused.");
    expect(card?.textContent).not.toContain("anfra is down.");
    expect(card?.querySelector("[data-home-value=failed] button")).toBeNull();
    expect(document.activeElement).toBe(tile("m0"));
  });

  it("keeps saying so while a second try waits for a connection", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("offline"));
    await open(
      (cache) => {
        asPerson({ pins: [metricPin("m0", 0)] })(cache);
        cache.setQueryData(metricQuery("shop.m0").queryKey, definition("m0"));
      },
      "/",
      true,
    );
    const settle = () =>
      act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
    await settle();
    const card = document.querySelector("[data-pin=metric]");
    const again = card?.querySelector<HTMLButtonElement>(
      "[data-home-value=failed] button",
    );
    expect(again?.textContent).toBe("Try again");
    onlineManager.setOnline(false);
    try {
      act(() => {
        again?.click();
      });
      await settle();
      expect(card?.textContent).toContain("This number could not be read.");
      expect(again?.textContent).toBe("Trying again");
      expect(again?.isConnected).toBe(true);
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it("reads a number again when asked to, and puts the reader back on the tile", async () => {
    let calls = 0;
    let answerSecond: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      answerSecond = resolve;
    });
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const request = input instanceof Request ? input : new Request(input);
      if (!new URL(request.url).pathname.endsWith("/values"))
        return new Promise<Response>(() => undefined);
      calls += 1;
      if (calls === 1)
        return Response.json(
          { error: "engine_query_failed", message: "The query failed." },
          { status: 400 },
        );
      await held;
      return Response.json(answer("1234", 0.125, ["1", "2"]));
    });
    await open(
      (cache) => {
        asPerson({ pins: [metricPin("m0", 0)] })(cache);
        cache.setQueryData(metricQuery("shop.m0").queryKey, definition("m0"));
      },
      "/",
      true,
    );
    const settle = () =>
      act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
    await settle();
    const card = document.querySelector("[data-pin=metric]");
    const again = card?.querySelector<HTMLButtonElement>(
      "[data-home-value=failed] button",
    );
    expect(again?.textContent).toBe("Try again");
    expect(again?.getAttribute("aria-label")).toBe("Try again: Metric m0");
    again?.focus();
    act(() => {
      again?.click();
    });
    await settle();
    // Pressed again while it reads, it asks no second time.
    expect(again?.textContent).toBe("Trying again");
    expect(card?.textContent).toContain("The query failed.");
    expect(document.activeElement).toBe(again);
    act(() => {
      again?.click();
    });
    expect(calls).toBe(2);
    answerSecond();
    await settle();
    expect(calls).toBe(2);
    expect(card?.textContent).toContain(formatValue("1234", "#,##0", BRAND));
    expect(card?.textContent).not.toContain("could not be read");
    expect(document.activeElement).toBe(tile("m0"));
  });

  describe("pacing the values reads", () => {
    const VALUES = /^\/api\/v1\/metrics\/shop\.(n\d+)\/values$/u;
    const keyValues = () =>
      [
        ...document.querySelectorAll(
          "[data-home-section=key-numbers] [data-home-value]",
        ),
      ].map((value) => value.getAttribute("data-home-value"));
    // The visitor's tiles, each with its definition read already.
    const visitor =
      (...names: string[]) =>
      (cache: QueryClient) => {
        cache.setQueryData(meQuery.queryKey, DEMO);
        withLeads(cache);
        if (names.length > 0)
          named(...names.map((name) => `shop.${name}`))(cache);
        for (const name of names.length > 0
          ? names
          : ["n0", "n1", "n2", "n3", "n4", "n5", "n6", "n7"])
          cache.setQueryData(
            metricQuery(`shop.${name}`).queryKey,
            definition(name),
          );
      };
    const busy = (retryAfter?: string) =>
      Response.json(
        { error: "demo_busy", message: "The demo is busy." },
        {
          status: 429,
          headers:
            retryAfter === undefined ? {} : { "Retry-After": retryAfter },
        },
      );
    const advance = async (ms: number) => {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    };
    afterEach(() => {
      vi.useRealTimers();
    });

    it("runs at most 2 of the 8 tiles' reads at once, top-left first", async () => {
      const started: string[] = [];
      let running = 0;
      let most = 0;
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const request = input instanceof Request ? input : new Request(input);
        const name = VALUES.exec(new URL(request.url).pathname)?.[1];
        if (name === undefined) return new Promise<Response>(() => undefined);
        started.push(name);
        running += 1;
        most = Math.max(most, running);
        await new Promise((resolve) => setTimeout(resolve, 20));
        running -= 1;
        return Response.json(answer("1", 0.1, ["1", "2"]));
      });
      await open(visitor(), "/", true);
      for (let wait = 0; wait < 40 && keyValues().includes("none"); wait += 1)
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 25));
        });
      expect(keyValues()).toEqual(Array.from({ length: 8 }, () => "ready"));
      expect(started).toEqual(["n0", "n1", "n2", "n3", "n4", "n5", "n6", "n7"]);
      expect(most).toBe(2);
    });

    it("tries a read refused with 429 again after its Retry-After, and shows the number", async () => {
      const calls: number[] = [];
      let open429: () => void = () => undefined;
      const held = new Promise<void>((resolve) => {
        open429 = resolve;
      });
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const request = input instanceof Request ? input : new Request(input);
        if (!VALUES.test(new URL(request.url).pathname))
          return new Promise<Response>(() => undefined);
        calls.push(Date.now());
        if (calls.length > 1)
          return Response.json(answer("1234", 0.125, ["1", "2"]));
        await held;
        return busy("3");
      });
      await open(visitor("n0"), "/", true);
      expect(calls).toHaveLength(1);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      open429();
      await advance(2_999);
      expect(calls).toHaveLength(1);
      expect(keyValues()).toEqual(["none"]);
      await advance(1);
      expect(calls).toHaveLength(2);
      await advance(50);
      expect(keyValues()).toEqual(["ready"]);
      expect(
        document.querySelector("[data-key-number='shop.n0']")?.textContent,
      ).toContain(formatValue("1234", "#,##0", BRAND));
    });

    it("says so after three retries that all answer 429, each after its capped Retry-After", async () => {
      let calls = 0;
      let open429: () => void = () => undefined;
      const held = new Promise<void>((resolve) => {
        open429 = resolve;
      });
      // 60 s waits the 10 s cap, none waits 2 s, 1 waits 1 s.
      const waits = ["60", undefined, "1", "1"];
      vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
        const request = input instanceof Request ? input : new Request(input);
        if (!VALUES.test(new URL(request.url).pathname))
          return new Promise<Response>(() => undefined);
        calls += 1;
        if (calls === 1) await held;
        return busy(waits[calls - 1]);
      });
      await open(visitor("n0"), "/", true);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      open429();
      await advance(9_999);
      expect(calls).toBe(1);
      await advance(1);
      expect(calls).toBe(2);
      await advance(1_999);
      expect(calls).toBe(2);
      await advance(1);
      expect(calls).toBe(3);
      await advance(1_000);
      expect(calls).toBe(4);
      await advance(50);
      expect(keyValues()).toEqual(["failed"]);
      await advance(60_000);
      expect(calls).toBe(4);
      expect(document.querySelector("[role=alert]")).toBeNull();
    });
  });

  it("shows a person with no pins the project's key numbers with Customize, and no menu on a tile", async () => {
    await open((cache) => {
      asPerson({ team: [TEAM] })(cache);
      withLeads(cache);
    });
    expect(sections()).toEqual(["key-numbers", "team-finance"]);
    expect(keyHrefs()).toHaveLength(8);
    expect(
      [
        ...document.querySelectorAll("[data-home-section=key-numbers] button"),
      ].map((button) => button.textContent),
    ).toEqual(["Customize"]);
  });

  it("shows a person whose pins hold no metric the key numbers above Pinned", async () => {
    await open((cache) => {
      asPerson({
        pins: [
          {
            kind: "page",
            target: "finance/profit",
            position: 0,
            label: "Profit",
            href: "/pages/finance/profit",
            link_target: { kind: "page", key: { path: "finance/profit" } },
            state: "ok",
          },
        ],
      })(cache);
      withLeads(cache);
    });
    expect(sections()).toEqual(["key-numbers", "pins", "team"]);
  });

  it("offers Customize to no admin viewing as someone", async () => {
    await open((cache) => {
      asPerson({ team: [TEAM] })(cache);
      withLeads(cache);
      cache.setQueryData(viewingQuery.queryKey, {
        user: { id: "other", name: "Other", email: "other@example.test" },
        expires_at: "2026-12-01T12:15:00Z",
      } as never);
    });
    expect(sections()).toContain("key-numbers");
    expect(document.body.textContent).not.toContain("Customize");
  });

  it("keeps a pinned metric's number where the stack serves no metric pages", async () => {
    await open((cache) => {
      asPerson({ pins: [{ ...metricPin("m0", 0), href: null }] })(cache);
      withLeads(cache);
    });
    const section = document.querySelector("[data-home-section=key-numbers]");
    expect(section?.querySelectorAll("[data-pin]")).toHaveLength(1);
    expect(section?.querySelector("[data-key-number]")).toBeNull();
    expect(section?.querySelector("[data-pin-hidden]")).toBeNull();
    expect(section?.textContent).toContain("Metric m0");
    expect(section?.querySelector("[data-home-value]")).not.toBeNull();
  });

  it("shows a person's pinned metrics in their place, under the same heading", async () => {
    await open((cache) => {
      asPerson({ pins: [metricPin("m0", 0)] })(cache);
      withLeads(cache);
    });
    expect(sections()).toEqual(["key-numbers", "team"]);
    expect(document.querySelector("#home-key-numbers")?.textContent).toBe(
      "Key numbers",
    );
    expect(keyHrefs()).toEqual(["/catalog/metrics/shop/m0"]);
  });

  it("leaves a visitor without them when no metric is a north star, and a person with only Customize", async () => {
    await open((cache) => {
      cache.setQueryData(meQuery.queryKey, DEMO);
      cache.setQueryData(treeQuery.queryKey, {
        ...LEADING,
        domains: LEADING.domains.map((domain) => ({
          ...domain,
          metrics: domain.metrics.map((each) => ({
            ...each,
            tier: "driver",
          })),
        })),
      });
    });
    expect(sections()).toEqual(["team"]);
    act(() => root?.unmount());
    document.body.replaceChildren();
    await open(asPerson());
    expect(sections()).toEqual(["key-numbers", "team"]);
    expect(keyHrefs()).toEqual([]);
  });
});

const visited = (
  kind: RecentItem["kind"],
  target: string,
  label: string,
  href: string,
): RecentItem => ({
  kind,
  target,
  label,
  href,
  link_target: null,
  at: "2026-12-01T10:00:00Z",
});
const RECENT: RecentItem[] = [
  visited("metric", "shop.m0", "Metric m0", "/catalog/metrics/shop/m0"),
  visited("page", "finance/profit", "Profit", "/pages/finance/profit"),
  visited("report", "board.html", "Board pack", "/reports/board.html"),
  visited("dataset", "shop", "Shop", "/catalog/datasets/shop"),
  visited("model", "fct_orders", "Fct orders", "/catalog/lineage/fct_orders"),
  visited("term", "net_sales", "Net sales", "/catalog/terms/net_sales"),
  visited("source", "shopify", "Shopify", "/catalog/data-sources/shopify"),
  visited("metric", "shop.m1", "Metric m1", "/catalog/metrics/shop/m1"),
];
const HEALTH: HealthItem[] = [
  {
    metric: "shop.m0",
    label: "Metric m0",
    href: "/catalog/metrics/shop/m0",
    link_target: { kind: "metric", key: { dataset: "shop", name: "m0" } },
    behind: true,
    tests_failing: false,
  },
  {
    metric: "shop.m1",
    label: "Metric m1",
    href: "/catalog/metrics/shop/m1",
    link_target: { kind: "metric", key: { dataset: "shop", name: "m1" } },
    behind: false,
    tests_failing: true,
  },
  {
    metric: "shop.m2",
    label: "Metric m2",
    href: "/catalog/metrics/shop/m2",
    link_target: { kind: "metric", key: { dataset: "shop", name: "m2" } },
    behind: true,
    tests_failing: true,
  },
];
/** Unmounts the home, so one test can open it again with other data. */
const closeHome = () => {
  act(() => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
};
const attentionRows = () =>
  [
    ...document.querySelectorAll(
      "[data-home-section=attention] [data-attention]",
    ),
  ].map((row) => row.getAttribute("data-attention"));

describe("Recent", () => {
  it("shows the newest 6 visits as links, between the key numbers and Yours, with no kind label", async () => {
    await open(
      asPerson({
        pins: [metricPin("m5", 0)],
        owners: [owner("shop.m3", "viewer@example.test")],
        recent: RECENT,
      }),
    );
    expect(sections()).toEqual(["key-numbers", "recent", "yours", "team"]);
    expect(hrefs("[data-home-section=recent] a")).toEqual(
      RECENT.slice(0, 6).map((item) => item.href),
    );
    const recent = document.querySelector("[data-home-section=recent]");
    expect(recent?.textContent).toBe(
      "RecentMetric m0ProfitBoard packShopFct ordersNet sales",
    );
  });

  it("is absent when the home read sends no recents", async () => {
    await open(asPerson({ recent: null, team: [TEAM] }));
    expect(sections()).toEqual(["key-numbers", "team-finance"]);
    closeHome();
    await open(asPerson({ recent: [], team: [TEAM] }));
    expect(document.querySelector("[data-home-section=recent]")).toBeNull();
  });
});

describe("data health", () => {
  it("lists each owned metric that is behind or fails its tests in Needs attention, and its state in Yours", async () => {
    await open(
      asPerson({
        owners: ["m0", "m1", "m2", "m3"].map((name) =>
          owner(`shop.${name}`, "viewer@example.test"),
        ),
        health: HEALTH,
        unread: 2,
      }),
    );
    expect(attentionRows()).toEqual([
      "data_health",
      "data_health",
      "data_health",
      "alerts",
    ]);
    const rows = [
      ...document.querySelectorAll(
        "[data-home-section=attention] [data-attention=data_health]",
      ),
    ];
    expect(
      rows.map((row) => row.querySelector("a")?.getAttribute("href")),
    ).toEqual(HEALTH.map((item) => item.href));
    expect(rows.map((row) => row.textContent)).toEqual([
      "Metric m0Behind",
      "Metric m1Tests failing",
      "Metric m2Behind, tests failing",
    ]);
    // Yours writes a state only where something is wrong; never "Fresh".
    const states = [
      ...document.querySelectorAll(
        "[data-home-section=yours] [data-home-metric]",
      ),
    ].map((row) => [
      row.getAttribute("data-home-metric"),
      row.querySelector("[data-home-state]")?.textContent ?? null,
    ]);
    expect(states).toEqual([
      ["shop.m0", "Behind"],
      ["shop.m1", "Tests failing"],
      ["shop.m2", "Behind, tests failing"],
      ["shop.m3", null],
    ]);
    expect(document.body.textContent).not.toMatch(/fresh|tests pass/iu);
  });

  it("leaves out the alerts line or the data health rows the person turned off", async () => {
    await open(
      asPerson({
        attention: ["data_health"],
        health: HEALTH.slice(0, 1),
        unread: 2,
      }),
    );
    expect(attentionRows()).toEqual(["data_health"]);
    expect(document.body.textContent).not.toContain("unread alert");
    closeHome();
    await open(asPerson({ attention: ["alerts"], health: HEALTH, unread: 2 }));
    expect(attentionRows()).toEqual(["alerts"]);
  });

  it("keeps the menu within reach when Needs attention is empty because a kind is off", async () => {
    await open(asPerson({ attention: [], health: HEALTH }));
    expect(sections()).toEqual(["key-numbers", "team"]);
    expect(document.querySelector("[data-attention-hidden]")?.textContent).toBe(
      "Alerts and data health are hidden from your home.",
    );
    expect(
      document.querySelector('button[aria-label="Needs attention options"]'),
    ).not.toBeNull();
    closeHome();
    await open(asPerson({ attention: ["data_health"] }));
    expect(document.querySelector("[data-attention-hidden]")?.textContent).toBe(
      "Alerts are hidden from your home.",
    );
    // With every kind on, an empty section draws nothing at all.
    closeHome();
    await open(asPerson());
    expect(document.querySelector("[data-attention-hidden]")).toBeNull();
    expect(
      document.querySelector('button[aria-label="Needs attention options"]'),
    ).toBeNull();
  });
});

describe("the Needs attention menu", () => {
  type Call = { method: string; path: string; body: unknown };
  let calls: Call[];
  beforeEach(() => {
    calls = [];
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const request =
        input instanceof Request ? input : new Request(String(input), init);
      if (request.method === "GET")
        return new Promise<Response>(() => undefined);
      const body = JSON.parse(await request.clone().text()) as {
        attention: AttentionKind[];
      };
      calls.push({
        method: request.method,
        path: new URL(request.url).pathname,
        body,
      });
      return Response.json({ attention: body.attention });
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // Waits for the choice's save to answer rather than a fixed time, which a
  // busy machine outruns.
  const saved = (client: QueryClient) =>
    act(() =>
      vi.waitFor(() => {
        expect(client.isMutating()).toBe(0);
      }),
    );
  const choose = async (client: QueryClient, option: string) => {
    act(() => {
      document
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Needs attention options"]',
        )
        ?.click();
    });
    const button = [
      ...document.querySelectorAll<HTMLButtonElement>("button.opt-row"),
    ].find((each) => each.textContent === option);
    expect(button, option).toBeDefined();
    act(() => {
      button?.click();
    });
    await saved(client);
    return button;
  };

  it("keeps the pressed choice enabled and focused while it saves, and ignores a second press until then", async () => {
    const { promise: held, resolve: release } = Promise.withResolvers<null>();
    let puts = 0;
    vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
      const request =
        input instanceof Request ? input : new Request(String(input), init);
      if (request.method === "GET")
        return new Promise<Response>(() => undefined);
      puts += 1;
      const body = JSON.parse(await request.clone().text()) as {
        attention: AttentionKind[];
      };
      await held;
      return Response.json({ attention: body.attention });
    });
    const client = await open(
      asPerson({
        attention: ["alerts", "data_health"],
        health: HEALTH.slice(0, 1),
        unread: 2,
      }),
    );
    act(() => {
      document
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Needs attention options"]',
        )
        ?.click();
    });
    const alerts = [
      ...document.querySelectorAll<HTMLButtonElement>("button.opt-row"),
    ].find((each) => each.textContent === "Alerts");
    if (alerts === undefined) throw new Error("expected the Alerts choice");
    alerts.focus();
    const press = async () => {
      await act(async () => {
        alerts.click();
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
    };
    await press();
    // A disabled button would drop the keyboard's focus while the choice saves.
    expect(puts).toBe(1);
    expect(alerts.disabled).toBe(false);
    expect(alerts.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(alerts);
    await press();
    expect(puts).toBe(1);
    act(() => {
      release(null);
    });
    await saved(client);
    expect(alerts.getAttribute("aria-disabled")).toBeNull();
    expect(alerts.getAttribute("aria-pressed")).toBe("false");
    expect(document.activeElement).toBe(alerts);
  });

  it("turns alerts off, keeps the other kinds stored, and drops the alerts line", async () => {
    const client = await open(
      asPerson({
        attention: ["alerts", "data_health", "no_description"],
        health: HEALTH.slice(0, 1),
        unread: 2,
      }),
    );
    expect(attentionRows()).toEqual(["data_health", "alerts"]);
    const alerts = await choose(client, "Alerts");
    expect(calls).toEqual([
      {
        method: "PUT",
        path: "/api/v1/me/home/preferences",
        body: { attention: ["data_health", "no_description"] },
      },
    ]);
    expect(client.getQueryData(ownHomeQuery.queryKey)?.attention).toEqual([
      "data_health",
      "no_description",
    ]);
    expect(attentionRows()).toEqual(["data_health"]);
    expect(alerts?.getAttribute("aria-pressed")).toBe("false");
  });

  it("turns data health back on from the quiet line", async () => {
    const client = await open(
      asPerson({ attention: ["alerts"], health: HEALTH.slice(0, 1) }),
    );
    expect(document.querySelector("[data-attention-hidden]")).not.toBeNull();
    await choose(client, "Data health");
    expect(calls.map((call) => call.body)).toEqual([
      { attention: ["alerts", "data_health"] },
    ]);
    expect(attentionRows()).toEqual(["data_health"]);
  });

  it("stays open while the first kind turned back on brings the section back", async () => {
    const client = await open(
      asPerson({ attention: [], health: HEALTH.slice(0, 1), unread: 2 }),
    );
    expect(document.querySelector("[data-attention-hidden]")).not.toBeNull();
    await choose(client, "Data health");
    expect(attentionRows()).toEqual(["data_health"]);
    const alerts = [
      ...document.querySelectorAll<HTMLButtonElement>("button.opt-row"),
    ].find((each) => each.textContent === "Alerts");
    expect(alerts?.getAttribute("aria-pressed")).toBe("false");
    act(() => {
      alerts?.click();
    });
    await saved(client);
    expect(calls.map((call) => call.body)).toEqual([
      { attention: ["data_health"] },
      { attention: ["data_health", "alerts"] },
    ]);
    expect(attentionRows()).toEqual(["data_health", "alerts"]);
  });
});

describe("when one read fails", () => {
  const fail = (
    client: QueryClient,
    queryKey: readonly unknown[],
    message: string,
  ) => {
    client
      .getQueryCache()
      .find({ queryKey })
      ?.setState({
        status: "error",
        data: undefined,
        error: new ApiError(503, "unavailable", message),
      });
  };
  const alertIn = (section: string) =>
    document.querySelector(`[data-home-section=${section}] [role=alert]`)
      ?.textContent;

  // Live reads, as in the app: a section mounting on a failed read retries it,
  // which must not send the page back to loading and round again.
  it.each([
    ["the home read", ownHomeQuery.queryKey, "/api/v1/me/home"],
    ["the pins", pinsQuery.queryKey, "/api/v1/me/pins"],
    ["the catalog tree", treeQuery.queryKey, "/api/v1/catalog/tree"],
    ["the questions", questionsForMeQuery.queryKey, "/api/v1/questions"],
    [
      "the question count",
      personalCountQuery.queryKey,
      "/api/v1/questions/summary",
    ],
    [
      "the alert count",
      inboxCountQuery().queryKey,
      "/api/v1/me/notifications/count",
    ],
  ] as const)(
    "draws the home once %s fails, and asks for it again at most once",
    async (_what, queryKey, path) => {
      const asked: string[] = [];
      vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
        asked.push(
          new URL(input instanceof Request ? input.url : String(input))
            .pathname,
        );
        return Promise.resolve(
          Response.json(
            { code: "unavailable", message: "The read failed." },
            { status: 503 },
          ),
        );
      });
      await open(
        (client) => {
          asPerson({
            owners: [owner("shop.m0", "viewer@example.test")],
            team: [TEAM],
          })(client);
          client.removeQueries({ queryKey, exact: true });
        },
        "/",
        true,
      );
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 200));
      });
      expect(asked.filter((each) => each === path).length).toBeLessThan(3);
      expect(asked.filter((each) => each !== path)).toEqual([]);
      expect(document.body.textContent).not.toContain("Loading your home");
      expect(sections()).toContain("yours");
    },
  );

  it("says so in Your team when the home read fails, leaves out Recent and data health, and keeps the rest", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(() =>
      Promise.resolve(
        Response.json(
          { code: "unavailable", message: "The home could not be read." },
          { status: 503 },
        ),
      ),
    );
    await open(
      (client) => {
        asPerson({
          owners: [owner("shop.m0", "viewer@example.test")],
          recent: RECENT,
          health: HEALTH,
          unread: 2,
          team: [TEAM],
        })(client);
        client.removeQueries({ queryKey: ownHomeQuery.queryKey });
      },
      "/",
      true,
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
    expect(sections()).toEqual(["attention", "key-numbers", "yours", "team"]);
    expect(alertIn("team")).toContain("The home could not be read.");
    expect(attentionRows()).toEqual(["alerts"]);
    expect(
      document.querySelector("[data-home-section=yours]")?.textContent,
    ).not.toMatch(/behind|tests failing/iu);
  });

  it("says so in Yours when the owners list fails, and keeps Following", async () => {
    await open((client) => {
      asPerson({ follows: ["shop.m3"] })(client);
      fail(
        client,
        metricOwnershipQuery.queryKey,
        "The owners could not be read.",
      );
    });
    expect(sections()).toEqual(["key-numbers", "yours", "following", "team"]);
    expect(alertIn("yours")).toContain("The owners could not be read.");
    expect(
      document.querySelector("[data-home-section=following] a")?.textContent,
    ).toBe("Metric m3");
  });

  it("says so in Following when the follows fail, and keeps Yours", async () => {
    await open((client) => {
      asPerson({ owners: [owner("shop.m0", "viewer@example.test")] })(client);
      fail(client, followsQuery.queryKey, "The follows could not be read.");
    });
    expect(sections()).toEqual(["key-numbers", "yours", "following", "team"]);
    expect(alertIn("following")).toContain("The follows could not be read.");
    expect(
      document
        .querySelector("[data-home-section=yours] [data-home-metric]")
        ?.getAttribute("data-home-metric"),
    ).toBe("shop.m0");
  });

  it("keeps the alerts and data health when the questions fail, and says so on a line of its own", async () => {
    await open((client) => {
      asPerson({ health: HEALTH.slice(0, 1), unread: 2 })(client);
      fail(
        client,
        questionsForMeQuery.queryKey,
        "The questions could not be read.",
      );
    });
    expect(attentionRows()).toEqual(["failed", "data_health", "alerts"]);
    expect(alertIn("attention")).toContain(
      "The questions waiting for you could not be loaded.",
    );
  });

  it("shows the error in Needs attention when both the questions and the alert count fail and nothing else needs care", async () => {
    await open((client) => {
      asPerson()(client);
      fail(
        client,
        questionsForMeQuery.queryKey,
        "The questions could not be read.",
      );
      fail(client, inboxCountQuery().queryKey, "The inbox is down.");
    });
    expect(alertIn("attention")).toContain("The questions could not be read.");
  });
});
