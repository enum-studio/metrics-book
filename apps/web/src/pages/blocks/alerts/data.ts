import { queryOptions } from "@tanstack/react-query";
import { api, read } from "../../../api/client";
import {
  ALERTS_PART,
  pageAlerts,
  partSource,
  readKeyed,
  type BlockRead,
} from "../../page-read";
import type { SignedInPageViewer } from "../../viewer";

/**
 * The rules' alerts: from the page read's alerts line when `source` names the
 * block's place in it, otherwise from `GET /api/v1/alerts`.
 */
export const alertsQuery = (
  rules: readonly string[],
  viewer: SignedInPageViewer,
  source?: BlockRead,
) =>
  queryOptions({
    ...readKeyed(
      ["pages", "alerts", rules, viewer],
      partSource(source, ALERTS_PART),
    ),
    retry: false,
    queryFn: async ({ client, signal }) =>
      source === undefined
        ? read(
            api.GET("/api/v1/alerts", {
              params: { query: { rules: rules.join(",") } },
              signal,
            }),
          )
        : { alerts: await pageAlerts(client, source, signal) },
  });
