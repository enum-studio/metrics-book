import { queryOptions } from "@tanstack/react-query";
import type { paths } from "./schema";

export type Account =
  paths["/api/v1/me"]["get"]["responses"][200]["content"]["application/json"];

/** Shared Pages can observe the account without bundling the SPA request. */
export const accountQueryReference = queryOptions<Account>({
  queryKey: ["me"],
  staleTime: Infinity,
});

/** Whom a browser views as, observed without bundling the shell's request. */
export const viewingQueryReference = queryOptions({
  queryKey: ["viewing-as"],
});
