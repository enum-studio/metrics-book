import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { api, read } from "../api/client";
import { ownHomeQuery } from "../api/curation";
import type { ResourceKind } from "../shell/resource-kind";
import { meQuery } from "../shell/theme";
import { useViewing } from "../shell/viewing";

/**
 * Records that the person opened a resource page, for Recent on the home
 * (docs/specs/2026-11-30-catalog-filters-and-home.md, H3). Call it from the
 * page's route component with `settled` true once its main read answered.
 * It posts once each time the page shows a new target, so going back to an
 * earlier one moves it up again, and only for a person's own sign-in: never
 * while viewing as someone, never for the demo's visitor. A recorded visit
 * marks the home's read stale, so Recent shows it on the next visit home.
 * A failure is silent; Recent is a convenience, not a record.
 */
export function useRecordVisit(
  kind: ResourceKind,
  target: string | undefined,
  settled: boolean,
) {
  const me = useQuery(meQuery);
  const viewing = useViewing();
  const client = useQueryClient();
  const sent = useRef<string | null>(null);
  const own =
    me.data?.kind === "person" && viewing.isSuccess && viewing.data === null;
  useEffect(() => {
    if (!settled || !own || target === undefined || target === "") return;
    const key = `${kind}\n${target}`;
    if (sent.current === key) return;
    sent.current = key;
    read(api.POST("/api/v1/me/recents", { body: { kind, target } }))
      .then(() =>
        client.invalidateQueries({
          queryKey: ownHomeQuery.queryKey,
          refetchType: "none",
        }),
      )
      .catch(() => undefined);
  }, [kind, target, settled, own, client]);
}
