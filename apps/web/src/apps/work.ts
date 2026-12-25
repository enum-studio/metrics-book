/*
 * What waits for the person in the project's apps
 * (docs/specs/2026-12-23-apps-and-their-contracts.md, D9): one answer, which the
 * inbox lists and the navigation counts. The sidebar loads this file on every
 * screen, so it draws nothing.
 */
import { queryOptions, useQuery } from "@tanstack/react-query";
import { api, read } from "../api/client";
import type { operations } from "../api/schema";
import type { NavCount } from "../shell/nav-contract/types";
import { usePerson } from "../shell/use-person";
import { useViewing } from "../shell/viewing";

export type OwnWork =
  operations["list_own_work"]["responses"][200]["content"]["application/json"];

/** An app sets and ends work while the page stands open, so it is asked again. */
export const WORK_EVERY_MS = 60_000;

export const workQuery = queryOptions({
  queryKey: ["own-work"],
  queryFn: () => read(api.GET("/api/v1/me/work")),
  staleTime: 30_000,
  refetchInterval: WORK_EVERY_MS,
});

/**
 * The person's work, or undefined where there is none to read: not `wanted`, a
 * reader who is not a signed-in person, or a view as someone else, until it is
 * known that this is no such view.
 */
export function useOwnWork(wanted: boolean) {
  const person = usePerson();
  const viewing = useViewing();
  const reads = wanted && person && viewing.data === null;
  // Only ever turned off here: whether a query runs at all is the client's say.
  const query = useQuery({ ...workQuery, ...(!reads && { enabled: false }) });
  return reads ? query : undefined;
}

/**
 * The count of each app entry the navigation shows, by the entry's id:
 * `app:<app>` counts every screen the person holds, `app:<app>/<screen>` one.
 * An entry nothing waits behind has none.
 */
export function workCounts(
  ids: readonly string[],
  counts: OwnWork["counts"],
): Record<string, NavCount> {
  return Object.fromEntries(
    ids.flatMap((id): [string, NavCount][] => {
      const waiting = counts
        .filter(
          ({ app, screen }) =>
            id === `app:${app}` || id === `app:${app}/${screen}`,
        )
        .reduce((sum, { count }) => sum + count, 0);
      if (waiting === 0) return [];
      return [
        [
          id,
          {
            value: waiting,
            short: waiting > 99 ? "99+" : String(waiting),
            full: String(waiting),
            says: "waiting for you",
          },
        ],
      ];
    }),
  );
}
