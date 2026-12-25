import { useQuery } from "@tanstack/react-query";
import { meQuery } from "../shell/theme";
import { useSectionOn } from "../shell/ui";
import { useViewing } from "../shell/viewing";

/**
 * Whether the sidebar offers this reader their own space in place of All
 * teams: a signed-in person on their own account, with the space served.
 */
export function useOwnSpace() {
  const me = useQuery(meQuery);
  const on = useSectionOn("saved");
  const viewing = useViewing();
  return me.data?.kind === "person" && on && viewing.data === null;
}
