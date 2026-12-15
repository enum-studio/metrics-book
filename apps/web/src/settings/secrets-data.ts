import { queryOptions } from "@tanstack/react-query";
import { api, read } from "../api/client";

/*
 * The Secrets page's two reads (secrets screen spec, S7 and S8). Names and
 * hints live in memory while the page is open: gcTime 0 drops them when it
 * closes, and the "secrets" key is never kept in the tab's storage
 * (api/kept-answers.ts). Focus, a reconnect or a timer reads nothing again, and
 * a refusal is not retried: each read writes to the audit log. One thing does
 * read them again: a new version of the answers (watchVersion in
 * api/answer-cache.ts), so a person who lost access loses the names and hints
 * too. Never add "secrets" to the keys it leaves alone.
 */
const IN_MEMORY_ONLY = {
  gcTime: 0,
  retry: false,
  refetchOnWindowFocus: false,
  refetchOnReconnect: false,
  refetchInterval: false,
} as const;

/** The counts, when each container reported, and the rows the person may list. */
export const secretsQuery = queryOptions({
  queryKey: ["secrets", "list"],
  queryFn: () =>
    read(api.GET("/api/v1/admin/secrets", { baseUrl: location.origin })),
  ...IN_MEMORY_ONLY,
});

/** The last four characters by name, for the secrets the person may see them of. */
export const secretHintsQuery = queryOptions({
  queryKey: ["secrets", "hints"],
  queryFn: () =>
    read(api.GET("/api/v1/admin/secrets/hints", { baseUrl: location.origin })),
  ...IN_MEMORY_ONLY,
});
