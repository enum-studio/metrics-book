import {
  queryOptions,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { api, ApiError, read } from "../api/client";
import { ownHomeQuery } from "../api/curation";
import { type Pin, PIN_LIMIT, pinLimitReached } from "../saved/queries";

/** One visible metric with its assigned owner and whether the reader follows it. */
export type MetricOwnership = Awaited<
  ReturnType<typeof readOwners>
>["metrics"][number];

/**
 * The route takes up to 200, but it asks Cerbos about every metric of a page
 * in one batch, and Cerbos takes 50 resources a request: a larger page answers 503.
 */
const OWNER_PAGE = 50;
/** Enough pages for any catalog the tree lists in full; the tree truncates first. */
const OWNER_PAGES = 100;

const readOwners = (cursor: string | undefined, signal: AbortSignal) =>
  read(
    api.GET("/api/v1/metrics/owners", {
      params: { query: { limit: OWNER_PAGE, cursor } },
      signal,
    }),
  );

/**
 * Who owns each visible metric, every page of it: Yours is read from this
 * list. The key sits under `metric-owners`, so a change of owner or follow
 * anywhere refreshes it.
 */
export const metricOwnershipQuery = queryOptions({
  queryKey: ["metric-owners", "all"],
  queryFn: async ({ signal }) => {
    const metrics: MetricOwnership[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < OWNER_PAGES; page += 1) {
      const answer = await readOwners(cursor, signal);
      metrics.push(...answer.metrics);
      cursor = answer.next_cursor ?? undefined;
      if (cursor === undefined) break;
    }
    return metrics;
  },
});

/** The open questions waiting for this person, as many as the home shows. */
export const HOME_QUESTIONS = 5;
export const questionsForMeQuery = queryOptions({
  queryKey: ["questions", "home", "for_me"],
  queryFn: ({ signal }) =>
    read(
      api.GET("/api/v1/questions", {
        params: {
          query: { view: "for_me", status: "open", limit: HOME_QUESTIONS },
        },
        signal,
      }),
    ),
});

/** Puts the pins in a new order at the revision they were read at. */
export function useReorderPins() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ order, revision }: { order: Pin[]; revision: string }) =>
      read(
        api.PUT("/api/v1/me/pins", {
          body: {
            order: order.map(({ kind, target }) => ({ kind, target })),
            revision,
          },
        }),
      ),
    onSettled: () => client.invalidateQueries({ queryKey: ["pins"] }),
  });
}

/**
 * Makes these metrics the person's metric pins, in this order; none leaves
 * the home to the standard key numbers. The api changes one pin at a time,
 * so a choice is added first, then what it left out is removed and the order
 * is set; the other way around where adding first would pass the limit. A
 * choice that cannot fit is refused before the first write. A failure on the
 * way keeps what was done, and the same choice saved again finishes it. Other
 * pins stay, after the metrics.
 */
export function useKeyNumberChoice() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (chosen: readonly string[]) => {
      const pins = await read(api.GET("/api/v1/me/pins"));
      const held = pins.items
        .filter((pin) => pin.kind === "metric")
        .toSorted((a, b) => a.position - b.position)
        .map((pin) => pin.target);
      const added = chosen.filter((target) => !held.includes(target));
      const removed = held.filter((target) => !chosen.includes(target));
      if (pins.items.length + added.length - removed.length > PIN_LIMIT)
        throw pinLimitReached();
      let { revision } = pins;
      const add = async () => {
        for (const target of added)
          ({ revision } = await read(
            api.POST("/api/v1/me/pins", { body: { kind: "metric", target } }),
          ));
      };
      const remove = async () => {
        for (const target of removed)
          ({ revision } = await read(
            api.DELETE("/api/v1/me/pins", {
              params: { query: { kind: "metric", target } },
            }),
          ));
      };
      const crowded = pins.items.length + added.length > PIN_LIMIT;
      if (crowded) {
        await remove();
        await add();
      } else {
        // The limit counts pins the person may no longer open, which they do
        // not see: when it refuses, make room first. A repeated add of a pin
        // that landed answers unchanged.
        const room = await add().then(
          () => false,
          (error: unknown) => {
            if (
              error instanceof ApiError &&
              error.kind === "pins.limit" &&
              removed.length > 0
            )
              return true;
            throw error;
          },
        );
        await remove();
        if (room) await add();
      }
      const now = [...held, ...added].filter((each) => chosen.includes(each));
      if (chosen.every((target, index) => target === now[index])) return;
      await read(
        api.PUT("/api/v1/me/pins", {
          body: {
            order: chosen.map((target) => ({
              kind: "metric" as const,
              target,
            })),
            revision,
          },
        }),
      );
    },
    onSettled: () =>
      Promise.all([
        client.invalidateQueries({ queryKey: ["pins"] }),
        client.invalidateQueries({ queryKey: ["saved"] }),
      ]),
  });
}

/** Moves one pin from `from` to `to`, keeping the others in their order. */
export function moved<T>(items: readonly T[], from: number, to: number): T[] {
  const next = [...items];
  const [item] = next.splice(from, 1);
  if (item !== undefined) next.splice(to, 0, item);
  return next;
}

export type QuestionsForMe = Awaited<
  ReturnType<NonNullable<typeof questionsForMeQuery.queryFn>>
>;

export type OwnHome = Awaited<
  ReturnType<NonNullable<typeof ownHomeQuery.queryFn>>
>;
export type AttentionKind = NonNullable<OwnHome["attention"]>[number];
export type RecentItem = NonNullable<OwnHome["recent"]>["items"][number];
export type HealthItem = NonNullable<OwnHome["health"]>["items"][number];

/** What Needs attention holds when the api names no choice: the defaults (H1). */
export const DEFAULT_ATTENTION: readonly AttentionKind[] = [
  "alerts",
  "data_health",
];

/**
 * Stores what Needs attention holds, then puts the stored list in the home
 * read's cache, so the section follows without reading the whole home again.
 */
export function useAttentionChoice() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (attention: AttentionKind[]) =>
      read(api.PUT("/api/v1/me/home/preferences", { body: { attention } })),
    onSuccess: ({ attention }) => {
      client.setQueryData(ownHomeQuery.queryKey, (home) =>
        home === undefined ? home : { ...home, attention },
      );
    },
  });
}

/** A metric's state on the home, written only when something is wrong (H1a). */
export function healthState(item: HealthItem): string | null {
  if (item.behind && item.tests_failing) return "Behind, tests failing";
  if (item.behind) return "Behind";
  if (item.tests_failing) return "Tests failing";
  return null;
}
