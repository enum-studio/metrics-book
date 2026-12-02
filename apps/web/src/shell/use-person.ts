import { useQuery } from "@tanstack/react-query";
import { meQuery } from "./theme";

/**
 * Only a signed-in person has saved items, counted reads or questions. The
 * public demo's visitors and the export renderers have no account of that
 * kind, so what belongs to a person renders nothing and fetches nothing for
 * them.
 */
export function usePerson(): boolean {
  const me = useQuery(meQuery);
  return me.data?.kind === "person";
}
