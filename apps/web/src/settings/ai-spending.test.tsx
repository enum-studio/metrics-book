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
      search_limit_micro_usd: 200_000,
      search_spent_micro_usd: 1_000,
    },
    month: {
      limit_micro_usd: 10_000_000,
      spent_micro_usd: 250_000,
      resets_at: RESETS,
      search_limit_micro_usd: 2_000_000,
      search_spent_micro_usd: 1_000,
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
/** What the next save answers with: nothing, or a refusal. */
let refusal: Error | undefined;

function record(change: Change) {
  sent.push(change);
  return refusal === undefined ? Promise.resolve() : Promise.reject(refusal);
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  document.body.append(container);
  sent = [];
  refusal = undefined;
  root = createRoot(container);
  draw(SPENDING);
});

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  container.remove();
  vi.unstubAllGlobals();
});

function draw(spending: Spending) {
  act(() =>
    root?.render(
      <AiSpendingView spending={spending} locale="en-GB" onSave={record} />,
    ),
  );
}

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

/** Presses a button and lets what it saves come back. */
async function press(text: string, at = 0) {
  const button = [...container.querySelectorAll("button")].filter(
    (node) => node.textContent === text,
  )[at];
  if (!button) throw new Error(`Missing button "${text}"`);
  await act(async () => {
    button.click();
    await Promise.resolve();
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
  expect(standing(line, "en-GB").tone).toBe("ok");
  expect(standing({ ...line, limit_micro_usd: 0 }, "en-GB")).toMatchObject({
    tone: "stop",
  });
  expect(
    standing({ ...line, spent_micro_usd: 1_000_000 }, "en-GB").text,
  ).toContain("Used up");
  expect(standing({ ...line, spent_micro_usd: 800_000 }, "en-GB").tone).toBe(
    "close",
  );
  expect(standing({ ...line, limit_micro_usd: null }, "en-GB").tone).toBe("ok");
});

it("says when search has used its share and questions go on", () => {
  const line = SPENDING.project.day;
  expect(standing(line, "en-GB").search).toBeUndefined();
  const shared = { ...line, search_spent_micro_usd: 200_000 };
  expect(standing(shared, "en-GB")).toMatchObject({ tone: "ok" });
  expect(standing(shared, "en-GB").search).toContain(
    "Search has used its share and matches words only until",
  );
  draw({ ...SPENDING, project: { ...SPENDING.project, day: shared } });
  expect(container.textContent).toContain("Search has used its share");
});

it("sends only the limit that changed, and none for No limit", async () => {
  fill("Daily limit", "3");
  await press("Save limits");
  act(() => {
    container
      .querySelector<HTMLInputElement>(
        'input[aria-label="No limit: Each person, a month"]',
      )
      ?.click();
  });
  await press("Save limit");
  expect(sent).toEqual([
    { project_day_micro_usd: 3_000_000 },
    { person_month_micro_usd: null },
  ]);
});

it("sends nothing for an amount it cannot read", async () => {
  fill("Monthly limit", "10,000");
  await press("Save limits");
  expect(sent).toEqual([]);
  expect(container.querySelector("[role=alert]")?.textContent).toContain(
    "Monthly limit",
  );
});

it("says in the form that was saved whether it worked", async () => {
  refusal = new ApiError(403, "forbidden", "Ask your admin.");
  fill("Daily limit", "3");
  await press("Save limits");
  const form = input("Daily limit").closest("form");
  expect(form?.querySelector("[role=alert]")?.textContent).toContain(
    "Ask your admin.",
  );
  expect(container.querySelectorAll("[role=alert]")).toHaveLength(1);
  // What was typed is still there to try again.
  expect(input("Daily limit").value).toBe("3");
  refusal = undefined;
  await press("Save limits");
  expect(form?.textContent).toContain("Saved.");
  expect(form?.querySelector("[role=alert]")).toBeNull();
});

it("clears one person's form once their limit is set", async () => {
  fill("Their email", " sam@example.com ");
  fill("Their monthly limit", "0");
  await press("Set their limit");
  expect(sent).toEqual([
    { people: [{ email: "sam@example.com", month_micro_usd: 0 }] },
  ]);
  expect(input("Their email").value).toBe("");
  expect(input("Their monthly limit").value).toBe("");
});

it("fills the form from a person's row, and puts them back", async () => {
  await press("Change limit");
  expect(input("Their email").value).toBe("alex@example.com");
  expect(input("Their monthly limit").value).toBe("5");
  expect(document.activeElement).toBe(input("Their monthly limit"));
  await press("Remove own limit");
  await press("Remove");
  expect(sent).toEqual([
    { people: [{ email: "alex@example.com", default: true }] },
  ]);
});

it("drops the last save's word when another row is picked", async () => {
  fill("Their email", "sam@example.com");
  fill("Their monthly limit", "1");
  await press("Set their limit");
  const form = () => input("Their email").closest("form");
  expect(form()?.textContent).toContain("Saved.");
  await press("Change limit");
  expect(form()?.textContent).not.toContain("Saved.");
  expect(input("Their email").value).toBe("alex@example.com");
  expect(document.activeElement).toBe(input("Their monthly limit"));
});

it("says who has used up their own month", () => {
  draw({
    ...SPENDING,
    people: SPENDING.people.map((person) => ({
      ...person,
      spent_micro_usd: 5_000_000,
    })),
  });
  expect(container.querySelector("tbody")?.textContent).toContain("used up");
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
  // A new root for each draw, because a query's observer stays with the client
  // it was made with. retryOnMount off, so a seeded error is not fetched again.
  act(() => root?.unmount());
  root = createRoot(container);
  const client = new QueryClient({
    defaultOptions: {
      queries: { enabled: false, retry: false, retryOnMount: false },
    },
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

/** A request that has not come back, so the screen stays as it is while it waits. */
const loading = (client: QueryClient) => {
  void client.query({
    queryKey: aiSpendingQuery.queryKey,
    queryFn: () => new Promise<never>(() => {}),
  });
};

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
  expect(await screen(true, loading)).toContain("Loading AI spending");
  const broken = await screen(true, failed(503));
  expect(broken).toContain("Something went wrong");
  expect(broken).toContain("Ask your admin.");
  const refused = await screen(true, failed(403));
  expect(refused).toContain("This is not available to you");
  expect(refused).toContain("Ask your admin.");
});

it("says when nobody has asked", () => {
  draw({ ...SPENDING, people: [] });
  expect(container.textContent).toContain("Nobody has asked this month");
});
