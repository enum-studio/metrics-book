import { queryOptions, useQuery } from "@tanstack/react-query";
import type { paths } from "./schema";

export type Account =
  paths["/api/v1/me"]["get"]["responses"][200]["content"]["application/json"];

/** Shared Pages can observe the account without bundling the SPA request. */
export const accountQueryReference = queryOptions<Account>({
  queryKey: ["me"],
  staleTime: Infinity,
});

/**
 * The person on this screen as `kind:id`, to ask a download's answer against.
 * From the cache only: the shell asks for the account.
 */
export function usePersonOnScreen() {
  const { data } = useQuery({ ...accountQueryReference, enabled: false });
  return data && `${data.kind}:${data.id}`;
}

/** Whom a browser views as, observed without bundling the shell's request. */
export const viewingQueryReference = queryOptions({
  queryKey: ["viewing-as"],
});
