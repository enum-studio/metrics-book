import {
  QueryClient,
  QueryClientProvider,
  useQuery,
} from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError } from "../../api/client";
import { queryRetry, queryRetryDelay } from "../../api/query-retry";
import { BlockSays, Vacant } from "../../shell/states";
import { PAGE } from "../test-open";
import { pageBlocks } from "./registry";
import {
  BlockSkeleton,
  PageSkeleton,
  shapeOf,
  type SkeletonShape,
} from "./skeleton";

let host: HTMLElement;
let root: Root;
beforeEach(() => {
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => {
    root.unmount();
  });
  host.remove();
  vi.useRealTimers();
});
const show = (node: ReactNode) => {
  act(() => {
    root.render(node);
  });
};
const bones = () => host.querySelectorAll(".mb-loading").length;

const SHAPES: SkeletonShape[] = [
  "tiles",
  "tile",
  "table",
  "trend",
  "bars",
  "bridge",
  "map",
  "pivot",
  "statement",
  "card",
  "list",
  "prose",
  "block",
];

it.each(SHAPES)(
  "outlines a waiting %s in the kit's shimmer, and is the loading state the page and a screen reader know",
  (shape) => {
    const vacant = vi.fn(() => () => undefined);
    const says = vi.fn(() => () => undefined);
    show(
      <Vacant.Provider value={vacant}>
        <BlockSays.Provider value={says}>
          <BlockSkeleton what="the numbers" shape={shape} />
        </BlockSays.Provider>
      </Vacant.Provider>,
    );
    const status = host.querySelector("[role=status]");
    expect(status?.hasAttribute("data-loading")).toBe(true);
    expect(status?.getAttribute("data-skeleton")).toBe(shape);
    expect(status?.textContent).toBe("Loading the numbers");
    expect(bones()).toBeGreaterThan(0);
    // Every shape is a picture to a screen reader: only the words are read.
    for (const bone of host.querySelectorAll(".mb-loading"))
      expect(bone.closest("[aria-hidden=true]")).not.toBeNull();
    expect(vacant).toHaveBeenCalledTimes(1);
    expect(says).toHaveBeenCalledWith("waiting");
  },
);

it("has a shape for every block that a page file may name", () => {
  const own = ["custom", "app"];
  for (const name of Object.keys(pageBlocks(() => null)))
    expect(shapeOf(name) === "block", name).toBe(own.includes(name));
  expect(shapeOf("constructor")).toBe("block");
  expect(shapeOf(undefined)).toBe("block");
});

it("takes as many tiles, columns and rows as the block's inputs name, up to a screen's worth", () => {
  const draw = (shape: SkeletonShape, inputs: Record<string, unknown>) => {
    show(<BlockSkeleton what="it" shape={shape} inputs={inputs} />);
    return [
      host.querySelectorAll(".mb-kpi, .skeleton-row").length,
      host.querySelectorAll(".skeleton-row:first-child > .bone").length,
    ];
  };
  expect(draw("tiles", { metrics: [1, 2, 3], live: [1] })).toEqual([4, 0]);
  expect(draw("tiles", { metrics: Array(40).fill(1) })).toEqual([12, 0]);
  // A head and its rows; the row's name and its columns.
  expect(draw("table", { page_size: 4, columns: [1, 2, 3, 4] })).toEqual([
    5, 5,
  ]);
  expect(draw("table", { page_size: 500, columns: [] })).toEqual([11, 3]);
  expect(draw("statement", { lines: Array(6).fill(1) })).toEqual([7, 2]);
});

it("takes the height the block will have: its own, a drawing's or the box around it", () => {
  const height = (node: ReactNode) => {
    show(node);
    return host.querySelector<HTMLElement>("[data-skeleton]")?.style.blockSize;
  };
  expect(
    height(<BlockSkeleton what="it" shape="block" inputs={{ height: 480 }} />),
  ).toBe("480px");
  expect(
    height(<BlockSkeleton what="it" shape="trend" inputs={{ draw: "x" }} />),
  ).toBe("320px");
  expect(height(<BlockSkeleton what="it" shape="block" height="fill" />)).toBe(
    "100%",
  );
  // Any other block: its shape's own, in skeleton.css.
  expect(height(<BlockSkeleton what="it" shape="trend" />)).toBe("");
});

it("stands in for a whole page with its first blocks once they are known", () => {
  const drawn = () =>
    [...host.querySelectorAll("[data-skeleton]:not([data-skeleton=page])")].map(
      (each) => each.getAttribute("data-skeleton"),
    );
  show(<PageSkeleton />);
  expect(host.querySelector("[role=status]")?.textContent).toBe(
    "Loading the page",
  );
  expect(drawn()).toEqual(["heading", "tiles", "trend", "table"]);
  // One wait, however many blocks it outlines.
  expect(host.querySelectorAll("[data-loading]")).toHaveLength(1);
  show(<PageSkeleton guide />);
  expect(drawn()).toEqual(["heading", "prose"]);
  show(
    <PageSkeleton
      page={{
        ...PAGE,
        sections: [
          { blocks: [{ map: {} }, { custom: { height: 200 } }] },
          { blocks: [{ records: {} }, { table: {} }, { trend: {} }] },
        ],
      }}
    />,
  );
  expect(drawn()).toEqual(["map", "block", "list", "table"]);
});

const limited = (seconds: number) =>
  new ApiError(429, "rate_limited", "Rate limited.", undefined, seconds);

function Reader({ read }: { read: () => Promise<string> }) {
  const query = useQuery({ queryKey: ["read"], queryFn: read });
  if (query.error !== null) return <p role="alert">{query.error.message}</p>;
  return query.data === undefined ? (
    <BlockSkeleton what="the card" shape="card" waits={[query]} />
  ) : (
    <p>{query.data}</p>
  );
}
const reading = (read: () => Promise<string>) => {
  // As the app's own client retries (main.tsx).
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: queryRetry, retryDelay: queryRetryDelay },
    },
  });
  show(
    <QueryClientProvider client={client}>
      <Reader read={read} />
    </QueryClientProvider>,
  );
};
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const busy = () =>
  host.querySelector("[data-busy] [aria-hidden=true]")?.textContent;

it("says that a read waits for a limit and counts down to its next try, on the outline", async () => {
  vi.useFakeTimers();
  const read = vi
    .fn<() => Promise<string>>()
    .mockRejectedValueOnce(limited(8))
    .mockResolvedValue("Arrived");
  reading(read);
  expect(busy()).toBeUndefined();
  await pass(1);
  expect(busy()).toBe("Busy, trying again in 8 seconds.");
  expect(bones()).toBeGreaterThan(0);
  // A screen reader hears one sentence that stands, not every second.
  expect(host.querySelector("[data-busy] .sr-only")?.textContent).toBe(
    "Busy, trying again soon.",
  );
  await pass(3000);
  expect(busy()).toBe("Busy, trying again in 5 seconds.");
  await pass(4000);
  expect(busy()).toBe("Busy, trying again in 1 second.");
  await pass(1100);
  expect(read).toHaveBeenCalledTimes(2);
  expect(host.textContent).toBe("Arrived");
  expect(bones()).toBe(0);
});

it("starts each wait's countdown anew and gives way to the failure once the tries run out", async () => {
  vi.useFakeTimers();
  reading(vi.fn(() => Promise.reject(limited(5))));
  await pass(1);
  expect(busy()).toBe("Busy, trying again in 5 seconds.");
  await pass(5001);
  expect(busy()).toBe("Busy, trying again in 5 seconds.");
  await pass(11_000);
  expect(host.querySelector("[role=alert]")?.textContent).toBe("Rate limited.");
  expect(bones()).toBe(0);
  expect(busy()).toBeUndefined();
});

it("says nothing of a limit while a read only takes its time or retries a lost connection", async () => {
  vi.useFakeTimers();
  reading(
    vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new ApiError(503, "unavailable", "Down."))
      .mockReturnValue(new Promise(() => undefined)),
  );
  await pass(500);
  expect(bones()).toBeGreaterThan(0);
  expect(busy()).toBeUndefined();
});
