import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError } from "../api/client";
import { meQuery } from "../shell/theme";
import AiSpending, {
  AiSpendingView,
  microUsd,
  money,
  standing,
  typedAmount,
  type Change,
  type Spending,
} from "./ai-spending";
import { aiSpendingQuery } from "./ai-spending-data";
import { settingsGroups } from "./navigation";

const RESETS = "2026-12-24T00:00:00.000Z";
const SPENDING: Spending = {
  project: {
    day: {
      limit_micro_usd: 1_000_000,
      spent_micro_usd: 250_000,
      resets_at: RESETS,
    },
    month: {
      limit_micro_usd: 10_000_000,
      spent_micro_usd: 250_000,
      resets_at: RESETS,
    },
  },
  person_month: { limit_micro_usd: 2_000_000 },
  people: [
    {
      email: "alex@example.com",
      own_limit: true,
      limit_micro_usd: 5_000_000,
      spent_micro_usd: 250_000,
      questions: 3,
      marked_right: 2,
    },
  ],
};

const container = document.createElement("div");
let root: ReturnType<typeof createRoot> | undefined;
let sent: Change[] = [];

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  document.body.append(container);
  sent = [];
  root = createRoot(container);
  act(() =>
    root?.render(
      <AiSpendingView
        spending={SPENDING}
        locale="en-GB"
        onSave={(change) => sent.push(change)}
      />,
    ),
  );
});

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  container.remove();
  vi.unstubAllGlobals();
});

function input(label: string) {
  const id = [...container.querySelectorAll("label")].find(
    (node) => node.textContent === label,
  )?.htmlFor;
  const found = [...container.querySelectorAll("input")].find(
    (node) => node.id === id,
  );
  if (!found) throw new Error(`Missing field "${label}"`);
  return found;
}

function fill(label: string, value: string) {
  const target = input(label);
  act(() => {
    // The native setter simulates browser input without updating React's tracker.
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )?.set?.call(target, value);
    target.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function press(text: string, at = 0) {
  const button = [...container.querySelectorAll("button")].filter(
    (node) => node.textContent === text,
  )[at];
  if (!button) throw new Error(`Missing button "${text}"`);
  act(() => {
    button.click();
  });
}

it("reads a typed amount as micro-dollars and refuses what is no amount", () => {
  expect(microUsd("0")).toBe(0);
  expect(microUsd("2.5")).toBe(2_500_000);
  expect(microUsd("2,50")).toBe(2_500_000);
  expect(microUsd("10000")).toBe(10_000_000_000);
  // Ten thousand written with a comma is not ten.
  for (const typed of ["10,000", "10001", "-1", "", "1e3", "US$2"])
    expect(microUsd(typed)).toBeUndefined();
  expect(typedAmount(2_500_000)).toBe("2.5");
  expect(typedAmount(1)).toBe("0.000001");
  expect(money(2_400, "en-GB")).toContain("under");
});

it("says when a limit of 0 or a used one stops questions", () => {
  const line = SPENDING.project.day;
  expect(standing(line, "en-GB").warn).toBe(false);
  expect(standing({ ...line, limit_micro_usd: 0 }, "en-GB").text).toContain(
    "off",
  );
  expect(
    standing({ ...line, spent_micro_usd: 1_000_000 }, "en-GB").text,
  ).toContain("Used up");
  expect(standing({ ...line, spent_micro_usd: 800_000 }, "en-GB").warn).toBe(
    true,
  );
  expect(standing({ ...line, limit_micro_usd: null }, "en-GB").warn).toBe(
    false,
  );
});

it("sends only the limit that changed, and none for No limit", () => {
  fill("Daily limit", "3");
  press("Save limits", 0);
  act(() => {
    container
      .querySelector<HTMLInputElement>(
        'input[aria-label="No limit: Each person, a month"]',
      )
      ?.click();
  });
  press("Save limits", 1);
  expect(sent).toEqual([
    { project_day_micro_usd: 3_000_000 },
    { person_month_micro_usd: null },
  ]);
});

it("sends nothing for an amount it cannot read", () => {
  fill("Monthly limit", "10,000");
  press("Save limits", 0);
  expect(sent).toEqual([]);
  expect(container.querySelector("[role=alert]")?.textContent).toContain(
    "Monthly limit",
  );
});

it("sets one person's own limit and puts them back", () => {
  fill("Their email", " sam@example.com ");
  fill("Their monthly limit", "0");
  press("Set their limit");
  press("Remove own limit");
  press("Remove");
  expect(sent).toEqual([
    { people: [{ email: "sam@example.com", month_micro_usd: 0 }] },
    { people: [{ email: "alex@example.com", default: true }] },
  ]);
});

it("is in the menu only for an admin of a project with Ask AI on", () => {
  const paths = (mayAdmin: boolean, demo: boolean, ask: boolean) =>
    settingsGroups(mayAdmin, demo, false, ask).flatMap((group) =>
      group.pages.map((page) => page.to),
    );
  expect(paths(true, false, true)).toContain("/admin/ai-spending");
  expect(paths(true, false, false)).not.toContain("/admin/ai-spending");
  expect(paths(false, false, true)).not.toContain("/admin/ai-spending");
  expect(paths(true, true, true)).not.toContain("/admin/ai-spending");
});

/** The whole screen as it first draws, from answers already in the cache. */
async function screen(
  askInSearch: boolean,
  fill?: (client: QueryClient) => void,
) {
  const client = new QueryClient({
    defaultOptions: { queries: { enabled: false, retry: false } },
  });
  client.setQueryData(meQuery.queryKey, {
    kind: "person",
    id: "ada",
    email: "ada@example.com",
    name: "Ada",
    theme: "system",
    may_admin: true,
    access_version: "v1",
    ...(askInSearch && { ask_in_search: true as const }),
  });
  fill?.(client);
  const router = createRouter({
    routeTree: createRootRoute({ component: AiSpending }),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await act(async () => {
    root?.render(
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    await router.load();
  });
  return container.textContent;
}

const failed = (status: number) => (client: QueryClient) => {
  client
    .getQueryCache()
    .build(client, { queryKey: aiSpendingQuery.queryKey })
    .setState({
      status: "error",
      error: new ApiError(status, "refused", "Ask your admin."),
      errorUpdatedAt: Date.now(),
    });
};

it("says Ask AI is off instead of asking for limits", async () => {
  expect(await screen(false)).toContain("Ask AI is not turned on");
});

it("has a loading, an error and a refusal state", async () => {
  expect(await screen(true)).toContain("Loading AI spending");
  expect(await screen(true, failed(503))).toContain("Ask your admin.");
  expect(await screen(true, failed(403))).toContain("Ask your admin.");
});

it("says when nobody has asked", () => {
  act(() =>
    root?.render(
      <AiSpendingView
        spending={{ ...SPENDING, people: [] }}
        locale="en-GB"
        onSave={(change) => sent.push(change)}
      />,
    ),
  );
  expect(container.textContent).toContain("Nobody has asked this month.");
});
