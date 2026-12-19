import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { treeQuery, type Tree } from "../api/catalog";
import { api } from "../api/client";
import { ownHomeQuery } from "../api/curation";
import { shellQuery, type Shell } from "../pages/data";
import { personViewer } from "../pages/viewer";
import { meQuery } from "../shell/theme";
import type { Pin } from "./queries";
import { SaveButton } from "./save-button";
import { answer } from "./test-saved";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const STANDARD = ["a", "b", "c", "d", "e", "f", "g", "h"];
const metricPin = (name: string, position: number): Pin => ({
  kind: "metric",
  target: `shop.${name}`,
  position,
  label: name,
  href: `/catalog/metrics/shop/${name}`,
  link_target: null,
  state: "ok",
});

const gone = () =>
  answer(404, { code: "saved.target_unavailable", message: "Not available." });

/** The pins as the api keeps them, and the target it refuses. */
let pins: Pin[];
let refused: string | null;
/** Deletes of this target fail while it is set. */
let stuck: string | null;
let root: Root | undefined;

beforeEach(() => {
  pins = [];
  refused = null;
  stuck = null;
  vi.spyOn(api, "GET").mockImplementation(((path: string) =>
    path === "/api/v1/me/pins"
      ? Promise.resolve(answer(200, { items: pins, revision: "r" }))
      : path === "/api/v1/me/saved/state"
        ? Promise.resolve(
            answer(200, {
              pinned: pins.some((each) => each.target === "shop.refunds"),
              saved: false,
              folder_id: null,
            }),
          )
        : new Promise(() => undefined)) as never);
  vi.spyOn(api, "POST").mockImplementation(((
    _path: string,
    { body }: { body: { target: string } },
  ) => {
    if (body.target === refused)
      return Promise.resolve(
        answer(503, { code: "unavailable", message: "Try again soon." }),
      );
    if (pins.some((each) => each.target === body.target))
      return Promise.resolve(answer(200, { changed: false, revision: "r" }));
    if (body.target === "shop.hidden") return Promise.resolve(gone());
    pins = [...pins, metricPin(body.target.slice(5), pins.length)];
    return Promise.resolve(answer(200, { changed: true, revision: "r" }));
  }) as never);
  vi.spyOn(api, "DELETE").mockImplementation(
    (_path: string, { params }: { params: { query: { target: string } } }) => {
      const { target } = params.query;
      if (target === stuck)
        return Promise.resolve(
          answer(503, { code: "unavailable", message: "Try again soon." }),
        );
      if (!pins.some((each) => each.target === target))
        return Promise.resolve(gone());
      pins = pins.filter((each) => each.target !== target);
      return Promise.resolve(answer(200, { changed: true, revision: "r" }));
    },
  );
});
afterEach(() => {
  act(() => root?.unmount());
  document.body.replaceChildren();
  vi.restoreAllMocks();
  localStorage.clear();
});

const settle = () =>
  act(() => new Promise((resolve) => setTimeout(resolve, 50)));
async function open(
  standard: string[],
  held: Pin[] = [],
  team: string[] = [],
  /** The numbers of a team the project no longer declares, saved as picked. */
  left: string[] = [],
) {
  pins = held;
  if (left.length > 0)
    localStorage.setItem(`mb-page-rail:team:${personViewer("viewer")}`, "gone");
  const section = (role: string, names: string[], declared: boolean) => ({
    role,
    heading: null,
    revision: "1",
    items: [],
    item_count: names.length,
    declared,
    key_numbers: names.map((metric) => ({ dataset: "shop", metric })),
  });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(meQuery.queryKey, {
    kind: "person",
    id: "viewer",
    name: "Viewer",
    email: "viewer@example.test",
    may_admin: false,
    access_version: "v1",
    theme: "system",
  });
  client.setQueryData(treeQuery.queryKey, {
    domains: [
      {
        name: "sales",
        metrics: [...STANDARD, "hidden", "refunds"].map((name) => ({
          name,
          label: name,
          dataset: "shop",
          tier: null,
          summary: null,
        })),
      },
    ],
  } as unknown as Tree);
  client.setQueryData(ownHomeQuery.queryKey, {
    fallback: team.length === 0,
    sections:
      team.length === 0
        ? []
        : [
            ...(left.length > 0 ? [section("gone", left, false)] : []),
            section("finance", team, true),
          ],
    next_cursor: null,
  });
  client.setQueryData(shellQuery.queryKey, {
    groups: [],
    home: {
      metrics: standard.map((metric) => ({ dataset: "shop", metric })),
    },
  } as unknown as Shell);
  act(() => {
    root = createRoot(document.body.appendChild(document.createElement("div")));
    root.render(
      <QueryClientProvider client={client}>
        <SaveButton kind="metric" target="shop.refunds" label="Refunds" />
      </QueryClientProvider>,
    );
  });
  await settle();
}
const pressP = async () => {
  act(() => {
    window.dispatchEvent(
      new CustomEvent("mb:resource-command", { detail: { action: "pin" } }),
    );
  });
  await settle();
};
const undo = async () => {
  act(() => {
    document.querySelector<HTMLButtonElement>(".saved-undo button")?.click();
  });
  await settle();
};
const names = () => pins.map((each) => each.target.slice(5));
const notice = () =>
  document.querySelector(".saved-undo > span")?.textContent ?? "";

it("keeps the project's numbers before a person's first pin, and Undo takes all of them back", async () => {
  await open(["b", "a"]);
  await pressP();
  expect(names()).toEqual(["b", "a", "refunds"]);
  expect(notice()).toBe("Pinned Refunds to your home");
  await undo();
  expect(names()).toEqual([]);
});

it("starts a first pin from the team's numbers where its home has some", async () => {
  await open(["b", "a"], [], ["d", "c"]);
  await pressP();
  expect(names()).toEqual(["d", "c", "refunds"]);
});

it("passes over a picked team the project no longer declares", async () => {
  await open(["b", "a"], [], ["d", "c"], ["e"]);
  await pressP();
  expect(names()).toEqual(["d", "c", "refunds"]);
});

it("finishes an Undo that failed half way when it is pressed again", async () => {
  await open(["a", "b"]);
  await pressP();
  stuck = "shop.b";
  await undo();
  expect(names()).toEqual(["b", "refunds"]);
  stuck = null;
  await undo();
  expect(names()).toEqual([]);
});

it("follows the project again when unpinning leaves its numbers, and Undo brings all back", async () => {
  await open(["b", "a"]);
  await pressP();
  await pressP();
  expect(names()).toEqual([]);
  expect(notice()).toBe("Unpinned Refunds");
  await undo();
  expect(names()).toEqual(["b", "a", "refunds"]);
});

it("unpins only the one metric from a list of the person's own", async () => {
  await open(["b", "a"], [metricPin("c", 0), metricPin("refunds", 1)]);
  await pressP();
  expect(names()).toEqual(["c"]);
});

it("keeps on Undo what another tab had pinned", async () => {
  await open(["a", "b"]);
  // The list is read before the other tab pins, so the api says it was there.
  const get = vi.mocked(api.GET).getMockImplementation();
  vi.mocked(api.GET).mockImplementation(((path: string) => {
    const read = (get as unknown as (path: string) => unknown)(path);
    if (path === "/api/v1/me/pins" && pins.length === 0)
      pins = [metricPin("a", 0)];
    return read;
  }) as never);
  await pressP();
  expect(names()).toEqual(["a", "b", "refunds"]);
  await undo();
  expect(names()).toEqual(["a"]);
});

it("skips one of the project's numbers the person can no longer see", async () => {
  await open(["a", "hidden", "b"]);
  await pressP();
  expect(names()).toEqual(["a", "b", "refunds"]);
});

it("says that a ninth number shows its name only", async () => {
  await open(STANDARD);
  await pressP();
  expect(names()).toEqual([...STANDARD, "refunds"]);
  expect(notice()).toBe(
    "Pinned Refunds to your home. Home shows 8 numbers, so this one shows its name only.",
  );
});

it("adds only the new one for a person who has pinned a metric", async () => {
  await open(STANDARD, [metricPin("c", 0)]);
  await pressP();
  expect(names()).toEqual(["c", "refunds"]);
  expect(notice()).toBe("Pinned Refunds to your home");
});

it("takes back what it added when a pin on the way is refused", async () => {
  await open(["a", "b"]);
  refused = "shop.b";
  await pressP();
  expect(names()).toEqual([]);
  expect(document.querySelector(".saved-fail")?.textContent).toContain(
    "Try again soon.",
  );
});

it("says so when what it added could not be taken back", async () => {
  await open(["a", "b"]);
  refused = "shop.b";
  stuck = "shop.a";
  await pressP();
  expect(names()).toEqual(["a"]);
  expect(document.querySelector(".saved-fail")?.textContent).toContain(
    "Some of the standard numbers stayed pinned to your home.",
  );
});

it("pins nothing when the project's numbers and the new one pass the pin limit", async () => {
  await open(
    STANDARD,
    Array.from({ length: 42 }, (_, index) => ({
      ...metricPin(`page${String(index)}`, index),
      kind: "page" as const,
    })),
  );
  await pressP();
  expect(names()).toHaveLength(42);
  expect(document.querySelector(".saved-fail")?.textContent).toContain(
    "You can keep up to 50 pins.",
  );
});
