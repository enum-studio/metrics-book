import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import { useLayoutEffect, useState } from "react";
import { onReader, personOf } from "./reader";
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

/**
 * Whether an answer in this tab was read for another person since: the browser
 * has changed hands, so what was read for `person` goes, and the account is
 * asked again. Never while nobody is known.
 */
export function useChangedHands(person: string | undefined) {
  const client = useQueryClient();
  const [other, setOther] = useState<string>();
  useLayoutEffect(() => {
    if (person === undefined) return;
    return onReader((reader) => {
      if (personOf(reader) === person) return;
      setOther(person);
      void client.invalidateQueries({
        queryKey: accountQueryReference.queryKey,
      });
    });
  }, [person, client]);
  return person !== undefined && other === person;
}

/** Whom a browser views as, observed without bundling the shell's request. */
export const viewingQueryReference = queryOptions({
  queryKey: ["viewing-as"],
});
