import type { QueryClient } from "@tanstack/react-query";
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { api, ApiError } from "../api/client";
import { meQuery } from "../shell/theme";
import { viewingQuery } from "../shell/viewing";
import { pageQuery } from "./data";
import { close, openAt, PAGE } from "./test-open";
import {
  declaredFilters,
  sameFilters,
  type SavedView,
  viewsQuery,
} from "./views";

afterEach(() => {
  vi.restoreAllMocks();
  close();
});

const NORDICS: SavedView = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "Nordics",
  page_path: "sales/overview",
  search_params: { period: "last_month", country: ["DK", "SE"] },
  created_at: "2026-11-20T10:00:00Z",
};

const seedViews =
  (views: SavedView[]) =>
  (client: QueryClient): void => {
    client.setQueryData(viewingQuery.queryKey, null);
    client.setQueryData(viewsQuery(PAGE.path).queryKey, { views });
  };

const refuse = (status: number, kind: string) => (client: QueryClient) => {
  client.setQueryData(viewingQuery.queryKey, null);
  void client
    .query({
      queryKey: viewsQuery(PAGE.path).queryKey,
      queryFn: () => Promise.reject(new ApiError(status, kind, "No")),
      retry: false,
    })
    .catch(() => undefined);
};

const shownRow = () => document.querySelector<HTMLElement>("[data-views]");
const row = () => {
  const found = shownRow();
  if (found === null) throw new Error("no saved views");
  return found;
};
const tab = (name: string) => {
  const found = [
    ...row().querySelectorAll<HTMLButtonElement>(".view-tab"),
  ].find((each) => each.textContent === name);
  if (found === undefined) throw new Error(`no tab ${name}`);
  return found;
};
const pressed = () =>
  [...row().querySelectorAll(".view-tab[aria-pressed='true']")].map(
    (each) => each.textContent,
  );
const saveButton = () =>
  [...(shownRow()?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find(
    (each) => each.textContent === "Save view",
  );
const settle = () =>
  act(async () => {
    // A mutation settles, then the query cache and React each take a turn.
    for (let turn = 0; turn < 5; turn += 1)
      await new Promise((resolve) => setTimeout(resolve, 0));
  });
const type = (input: HTMLInputElement, value: string) => {
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const answer = (status: number, body: unknown) =>
  (status < 400
    ? { data: body, response: new Response(null, { status }) }
    : { error: body, response: new Response(null, { status }) }) as never;
const list = (countries: string[]) =>
  encodeURIComponent(JSON.stringify(countries));

it("keeps only the page's declared filters, as text or lists of text", () => {
  expect(
    declaredFilters(
      {
        country: ["DK", 3, ""],
        period: "last_month",
        currency: "USD",
        __proto__: "x",
        compare: { nested: true },
      },
      PAGE.filters,
    ),
  ).toEqual({ country: ["DK"], period: "last_month" });
  expect(declaredFilters(null, PAGE.filters)).toEqual({});
  expect(
    sameFilters(
      { country: ["SE", "DK"], period: "last_month" },
      { period: "last_month", country: ["DK", "SE"] },
    ),
  ).toBe(true);
  expect(sameFilters({ country: "DK" }, { country: ["DK", "SE"] })).toBe(false);
});

it("shows the default tab first, then the person's views, with the matching one active", async () => {
  await openAt("/pages/sales/overview", seedViews([NORDICS]));
  expect(
    [...row().querySelectorAll(".view-tab")].map((each) => each.textContent),
  ).toEqual(["Default", "Nordics"]);
  expect(pressed()).toEqual(["Default"]);
  expect(saveButton()).toBeUndefined();
  // They stand at the end of the filters, on the same bar.
  expect(
    row().closest(".page-filters")?.querySelector("[data-filter]"),
  ).not.toBeNull();
  expect(row().querySelector("[role='group']")?.ariaLabel).toBe("Saved views");
});

it("takes no place for a reader with no saved view until a filter is changed", async () => {
  const { router } = await openAt("/pages/sales/overview", seedViews([]));
  expect(shownRow()).toBeNull();
  await act(() =>
    router.navigate({ href: "/pages/sales/overview?country=DK" }),
  );
  expect(
    [...row().querySelectorAll("button")].map((each) => each.textContent),
  ).toEqual(["Save view"]);
});

it("marks a view active whatever the order of its keys and values", async () => {
  await openAt(
    `/pages/sales/overview?country=${list(["SE", "DK"])}&period=last_month`,
    seedViews([NORDICS]),
  );
  expect(pressed()).toEqual(["Nordics"]);
});

it("keeps the step of a trend in a view, and the Default tab puts it back", async () => {
  const weekly: SavedView = {
    ...NORDICS,
    name: "Weekly",
    search_params: {
      "trend.net_sales.grain": "week",
      "trend.0.0.view": "table",
    },
  };
  const { router } = await openAt(
    "/pages/sales/overview?trend.net_sales.grain=quarter",
    seedViews([weekly]),
  );
  expect(pressed()).toEqual([]);
  expect(saveButton()).toBeDefined();
  act(() => {
    tab("Weekly").click();
  });
  await settle();
  expect(router.state.location.search).toEqual({
    "trend.net_sales.grain": "week",
  });
  expect(pressed()).toEqual(["Weekly"]);
  act(() => {
    tab("Default").click();
  });
  await settle();
  expect(router.state.location.search).toEqual({});
});

it("applies a view's declared filters on the same route and drops the rest", async () => {
  const { router } = await openAt(
    "/pages/sales/overview?country=FI&metric_search=rev",
    seedViews([
      NORDICS,
      {
        ...NORDICS,
        id: "22222222-2222-4222-8222-222222222222",
        name: "Euro",
        search_params: { currency: "USD", period: "last_year" },
      },
    ]),
  );
  act(() => {
    tab("Nordics").click();
  });
  await settle();
  expect(router.state.location.pathname).toBe("/pages/sales/overview");
  expect(router.state.location.search).toEqual({
    metric_search: "rev",
    period: "last_month",
    country: ["DK", "SE"],
  });
  expect(pressed()).toEqual(["Nordics"]);

  act(() => {
    tab("Euro").click();
  });
  await settle();
  expect(router.state.location.search).toEqual({
    metric_search: "rev",
    period: "last_year",
  });

  act(() => {
    tab("Default").click();
  });
  await settle();
  expect(router.state.location.search).toEqual({ metric_search: "rev" });
  expect(pressed()).toEqual(["Default"]);
});

it("never turns a stored page path or value into an href or a redirect", async () => {
  const { router } = await openAt(
    "/pages/sales/overview",
    seedViews([
      {
        ...NORDICS,
        name: "Planted",
        page_path: "https://evil.example/pages",
        search_params: {
          country: "javascript:alert(1)",
          redirect: "https://evil.example",
          next: "javascript:alert(1)",
          period: "https://evil.example",
        },
      },
    ]),
  );
  const links = () =>
    [...document.querySelectorAll("[href], [src], [action], [formaction]")]
      .flatMap((each) =>
        ["href", "src", "action", "formaction"].map(
          (name) => each.getAttribute(name) ?? "",
        ),
      )
      .filter(
        (value) =>
          value.includes("evil.example") || /^\s*javascript:/iu.test(value),
      );
  expect(links()).toEqual([]);
  expect(row().querySelector("a")).toBeNull();

  act(() => {
    tab("Planted").click();
  });
  await settle();
  expect(router.state.location.pathname).toBe("/pages/sales/overview");
  expect(router.state.location.search).toEqual({
    country: "javascript:alert(1)",
    period: "https://evil.example",
  });
  expect(router.state.location.href.startsWith("/pages/sales/overview?")).toBe(
    true,
  );
  expect(links()).toEqual([]);
});

it("saves the current filters under a name and makes the new tab active", async () => {
  const created: SavedView = {
    ...NORDICS,
    id: "33333333-3333-4333-8333-333333333333",
    name: "Denmark",
    search_params: { country: "DK" },
  };
  const post = vi.spyOn(api, "POST").mockResolvedValue(answer(200, created));
  await openAt("/pages/sales/overview?country=DK", seedViews([NORDICS]));
  expect(pressed()).toEqual([]);
  const button = saveButton();
  act(() => button?.click());
  const input = document.querySelector<HTMLInputElement>(".pop input");
  expect(input?.value).toBe("DK");
  expect(input?.maxLength).toBe(60);
  if (input === null) throw new Error("no name field");
  type(input, "  Denmark ");
  act(() => {
    document
      .querySelector<HTMLButtonElement>(".pop button[type='submit']")
      ?.click();
  });
  await settle();
  expect(post).toHaveBeenCalledWith("/api/v1/me/views", {
    body: {
      name: "Denmark",
      page_path: "sales/overview",
      search_params: { country: "DK" },
    },
  });
  expect(document.querySelector(".pop")).toBeNull();
  expect(pressed()).toEqual(["Denmark"]);
  expect(saveButton()).toBeUndefined();
  expect(document.activeElement?.textContent).toBe("Denmark");
});

it.each([
  [
    409,
    "views.name_exists",
    "You already have a view with this name on this page.",
    "Choose another name or delete the old view first.",
    "You already have a view with this name on this page. Choose another name or delete the old view first.",
  ],
  [
    409,
    "views.limit_reached",
    "Delete a saved view before adding another. You can keep up to 100.",
    "Delete a view you no longer use with DELETE /api/v1/me/views/{id}.",
    "You have 100 saved views on your account. Delete one to save another.",
  ],
  [
    400,
    "invalid_body",
    "Use a name of 1 to 60 characters with no control characters.",
    "Name the view in a few words, such as Nordics last quarter.",
    "Use a name of 1 to 60 characters with no control characters. Name the view in a few words, such as Nordics last quarter.",
  ],
])(
  "shows the %i %s refusal under the name field",
  async (status, code, message, suggestion, shown) => {
    vi.spyOn(api, "POST").mockResolvedValue(
      answer(status, { error: code, message, field: "name", suggestion }),
    );
    await openAt("/pages/sales/overview?country=DK", seedViews([]));
    act(() => saveButton()?.click());
    act(() => {
      document
        .querySelector<HTMLButtonElement>(".pop button[type='submit']")
        ?.click();
    });
    await settle();
    const refusal = document.querySelector(".pop [role='alert']");
    expect(refusal?.textContent).toBe(shown);
    const input = document.querySelector<HTMLInputElement>(".pop input");
    expect(input?.getAttribute("aria-invalid")).toBe("true");
    expect(input?.getAttribute("aria-describedby")).toBe(refusal?.id);
    expect(pressed()).toEqual([]);
  },
);

it("deletes a person's own view from its tab, by keyboard as well", async () => {
  const remove = vi
    .spyOn(api, "DELETE")
    .mockResolvedValue(answer(200, { removed: true }));
  const { client } = await openAt(
    `/pages/sales/overview?country=${list(["DK", "SE"])}&period=last_month`,
    seedViews([NORDICS]),
  );
  const cross = row().querySelector<HTMLButtonElement>(
    "button[aria-label='Delete the view Nordics']",
  );
  expect(cross?.tabIndex).toBe(0);
  // A button of its own beside the tab, never inside its hit area.
  expect(cross?.closest(".view-tab")).toBeNull();
  expect(cross?.previousElementSibling).toBe(tab("Nordics"));
  act(() => {
    cross?.focus();
    cross?.click();
  });
  await settle();
  expect(remove).toHaveBeenCalledWith("/api/v1/me/views/{id}", {
    params: { path: { id: NORDICS.id } },
  });
  expect(
    [...row().querySelectorAll(".view-tab")].map((each) => each.textContent),
  ).toEqual(["Save view"]);
  expect(client.getQueryData(viewsQuery(PAGE.path).queryKey)).toEqual({
    views: [],
  });
  // The last view took its row with it: Undo is what is left to press.
  expect(document.activeElement?.textContent).toBe("Undo");
  expect(document.querySelector(".views-undo")?.textContent).toBe(
    "Deleted Nordics.Undo",
  );
});

it("keeps the remove control out of the tab and 44px on touch", () => {
  const css = readFileSync(
    fileURLToPath(import.meta.url).replace(/\.test\.tsx$/u, ".css"),
    "utf8",
  );
  expect(css).not.toMatch(/\.view-del\s*\{[^}]*position:\s*absolute/u);
  expect(css).not.toMatch(/\.view-group:has\(\.view-del\)/u);
  const touch =
    /@media \(pointer: coarse\), \(width < 640px\) \{\s*\.view-del \{([^}]*)\}/u.exec(
      css,
    );
  expect(touch?.[1]).toContain("inline-size: 2.75rem");
  expect(touch?.[1]).toContain("block-size: 2.75rem");
});

it("brings a deleted view back with Undo, and drops the offer after six seconds", async () => {
  vi.spyOn(api, "DELETE").mockResolvedValue(answer(200, { removed: true }));
  const post = vi.spyOn(api, "POST").mockResolvedValue(answer(200, NORDICS));
  await openAt("/pages/sales/overview", seedViews([NORDICS]));
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const undo = () =>
    [
      ...document.querySelectorAll<HTMLButtonElement>(".views-undo button"),
    ].find((each) => each.textContent === "Undo");
  const advance = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  act(() => {
    row().querySelector<HTMLButtonElement>(".view-del")?.click();
  });
  await advance(10);
  expect(document.querySelector(".views-undo")?.textContent).toBe(
    "Deleted Nordics.Undo",
  );
  expect(document.querySelector(".views-undo")?.getAttribute("role")).toBe(
    "status",
  );
  act(() => {
    undo()?.click();
  });
  await advance(10);
  expect(post).toHaveBeenCalledWith("/api/v1/me/views", {
    body: {
      name: "Nordics",
      page_path: "sales/overview",
      search_params: NORDICS.search_params,
    },
  });
  expect(tab("Nordics")).toBeDefined();
  expect(undo()).toBeUndefined();

  act(() => {
    row().querySelector<HTMLButtonElement>(".view-del")?.click();
  });
  await advance(10);
  expect(undo()).toBeDefined();
  act(() => {
    undo()?.blur();
  });
  await advance(6000);
  expect(undo()).toBeUndefined();
  expect(shownRow()).toBeNull();
});

/** A deleted view, its notice up, on fake timers. */
async function deleted(views = [NORDICS]) {
  vi.spyOn(api, "DELETE").mockResolvedValue(answer(200, { removed: true }));
  await openAt("/pages/sales/overview", seedViews(views));
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const undo = () =>
    [
      ...document.querySelectorAll<HTMLButtonElement>(".views-undo button"),
    ].find((each) => each.textContent === "Undo");
  const advance = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  const remove = async () => {
    act(() => {
      row().querySelector<HTMLButtonElement>(".view-del")?.click();
    });
    await advance(10);
  };
  await remove();
  return { undo, advance, remove };
}

it("moves focus to the restored tab after Undo", async () => {
  const { undo, advance } = await deleted();
  vi.spyOn(api, "POST").mockResolvedValue(answer(200, NORDICS));
  act(() => {
    undo()?.click();
  });
  await advance(10);
  expect(document.activeElement).toBe(tab("Nordics"));
});

it("keeps the notice and shows the refusal when Undo is refused, even after six seconds", async () => {
  const { undo, advance } = await deleted();
  vi.spyOn(api, "POST").mockResolvedValue(
    answer(409, {
      error: "views.name_exists",
      message: "You already have a view named Nordics.",
    }),
  );
  await advance(5000);
  act(() => {
    undo()?.click();
  });
  await advance(10);
  expect(document.querySelector(".views-undo")?.textContent).toContain(
    "You already have a view named Nordics.",
  );
  await advance(10_000);
  expect(document.querySelector(".views-undo")?.textContent).toContain(
    "You already have a view named Nordics.",
  );
  expect(undo()).toBeDefined();
});

it("does not show an old Undo refusal under the next delete", async () => {
  const { undo, advance, remove } = await deleted([
    NORDICS,
    { ...NORDICS, id: "22222222-2222-4222-8222-222222222222", name: "Other" },
  ]);
  vi.spyOn(api, "POST").mockResolvedValue(
    answer(409, {
      error: "views.limit_reached",
      message: "Too many.",
    }),
  );
  act(() => {
    undo()?.click();
  });
  await advance(10);
  expect(document.querySelector(".views-undo")?.textContent).toContain(
    "100 saved views",
  );
  await remove();
  expect(document.querySelector(".views-undo")?.textContent).toBe(
    "Deleted Other.Undo",
  );
});

it("waits to drop the offer while focus is inside it", async () => {
  const { undo, advance } = await deleted();
  act(() => {
    undo()?.focus();
  });
  await advance(10_000);
  expect(undo()).toBeDefined();
  expect(document.activeElement).toBe(undo());
  act(() => {
    undo()?.blur();
  });
  await advance(6000);
  expect(undo()).toBeUndefined();
});

it("says so when a delete is refused and keeps the tab", async () => {
  vi.spyOn(api, "DELETE").mockResolvedValue(
    answer(404, { error: "not_found", message: "No such view." }),
  );
  await openAt("/pages/sales/overview", seedViews([NORDICS]));
  act(() => {
    row().querySelector<HTMLButtonElement>(".view-del")?.click();
  });
  await settle();
  expect(document.querySelector(".views-error")?.textContent).toBe(
    "No such view.",
  );
  expect(tab("Nordics")).toBeDefined();
});

it("gives a delete that fails without a message its own text", async () => {
  vi.spyOn(api, "DELETE").mockRejectedValue(new ApiError(500, "internal", ""));
  await openAt("/pages/sales/overview", seedViews([NORDICS]));
  act(() => {
    row().querySelector<HTMLButtonElement>(".view-del")?.click();
  });
  await settle();
  expect(document.querySelector(".views-error")?.textContent).toBe(
    "The view could not be deleted.",
  );
});

it("says the views could not load when the impersonation context fails", async () => {
  vi.spyOn(api, "GET").mockRejectedValue(new ApiError(500, "internal", "Boom"));
  await openAt("/pages/sales/overview", (client) => {
    // openAt seeds "not viewing"; this test needs the context to be asked, and fail.
    client.removeQueries({ queryKey: viewingQuery.queryKey });
    client.setDefaultOptions({
      queries: { enabled: false, retry: false, staleTime: Infinity },
    });
  });
  await settle();
  expect(row().querySelector("[role='status']")?.textContent).toBe(
    "Your saved views could not load.Retry",
  );
});

it("asks the api again when Retry is pressed", async () => {
  const get = vi
    .spyOn(api, "GET")
    .mockResolvedValue(answer(200, { views: [NORDICS] }));
  await openAt("/pages/sales/overview", (client) => {
    client.setQueryData(viewingQuery.queryKey, null);
    void client
      .query({
        queryKey: viewsQuery(PAGE.path).queryKey,
        queryFn: () => Promise.reject(new ApiError(500, "internal", "Boom")),
        retry: false,
      })
      .catch(() => undefined);
  });
  expect(get).not.toHaveBeenCalled();
  act(() => {
    row().querySelector<HTMLButtonElement>(".view-link")?.click();
  });
  await settle();
  expect(get).toHaveBeenCalledWith("/api/v1/me/views", expect.anything());
  expect(tab("Nordics")).toBeDefined();
  expect(row().querySelector(".views-failed")).toBeNull();
});

it("tells a view with too many filters apart from other bad bodies", async () => {
  vi.spyOn(api, "POST").mockResolvedValue(
    answer(400, {
      error: "invalid_body",
      message: "Invalid body.",
      field: "search_params",
    }),
  );
  await openAt("/pages/sales/overview?country=DK", seedViews([]));
  act(() => {
    saveButton()?.click();
  });
  act(() => {
    document
      .querySelector<HTMLFormElement>(".view-form")
      ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  await settle();
  expect(document.querySelector(".view-refusal")?.textContent).toBe(
    "This view holds too many filters to save. Remove some, then save again.",
  );
});

it("does not ask for the person's own views while viewing as someone else", async () => {
  const get = vi.spyOn(api, "GET");
  await openAt("/pages/sales/overview?country=DK", (client) => {
    client.setQueryData(viewingQuery.queryKey, {
      actor: { id: "admin", name: "Admin" },
      target: { id: "someone", name: "Someone" },
      remaining_seconds: 600,
    } as never);
    client.setQueryData(viewsQuery(PAGE.path).queryKey, { views: [NORDICS] });
  });
  expect(shownRow()).toBeNull();
  expect(get).not.toHaveBeenCalledWith("/api/v1/me/views", expect.anything());
});

it.each([
  ["a 500", new ApiError(500, "internal", "Boom")],
  ["a network failure", new TypeError("Failed to fetch")],
])(
  "says the views could not load, with Retry, after %s",
  async (_why, error) => {
    await openAt("/pages/sales/overview", (client) => {
      client.setQueryData(viewingQuery.queryKey, null);
      void client
        .query({
          queryKey: viewsQuery(PAGE.path).queryKey,
          queryFn: () => Promise.reject(error),
          retry: false,
        })
        .catch(() => undefined);
    });
    const failed = row().querySelector("[role='status']");
    expect(failed?.textContent).toBe("Your saved views could not load.Retry");
    expect(failed?.querySelector("button")?.textContent).toBe("Retry");
    expect(row().querySelector(".view-del")).toBeNull();
    expect(saveButton()).toBeUndefined();
  },
);

it.each([
  ["an anonymous demo visitor", "anonymous" as const, undefined],
  ["a 401", "person" as const, refuse(401, "unauthorized")],
  [
    "a 403 for impersonation",
    "person" as const,
    refuse(403, "views.person_required"),
  ],
])(
  "shows no views, and nothing to save or delete, for %s",
  async (_who, kind, seed) => {
    const get = vi.spyOn(api, "GET");
    await openAt("/pages/sales/overview?country=DK", (client) => {
      if (kind === "anonymous")
        client.setQueryData(meQuery.queryKey, {
          kind: "anonymous",
          id: "demo",
          name: "Demo",
          email: "",
          may_admin: false,
          theme: "light",
        } as never);
      seed?.(client);
    });
    expect(shownRow()).toBeNull();
    // A person's list is asked for even when it is refused; no one else's is.
    if (kind === "anonymous")
      expect(get).not.toHaveBeenCalledWith(
        "/api/v1/me/views",
        expect.anything(),
      );
  },
);

it.each([
  ["a guide", { kind: "guide" as const }],
  ["a page without filters", { filters: [] }],
])("shows no tabs on %s", async (_case, change) => {
  await openAt("/pages/sales/overview", (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, { ...PAGE, ...change });
  });
  expect(document.querySelector("[data-views]")).toBeNull();
});
