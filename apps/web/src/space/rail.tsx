import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { LayoutGrid } from "lucide-react";
import { meQuery } from "../shell/theme";
import { NAV_ROW } from "../shell/tree";
import { useSectionOn } from "../shell/ui";
import { useViewing } from "../shell/viewing";
import { SPACE_TITLE } from "./title";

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

/**
 * The sidebar's Your space link, in place of the groups for all teams. Its
 * sections show in the sidebar once the space is open (SavedNav).
 */
export function SpaceGroup({ compact }: { compact: boolean }) {
  return (
    <nav
      aria-label={SPACE_TITLE}
      className={compact ? "mb-1.5 border-b border-border pb-3" : "mb-2"}
    >
      <ul className="flex flex-col">
        <li className="flex items-center">
          <Link
            to="/saved"
            title={compact ? SPACE_TITLE : undefined}
            className={`${NAV_ROW} flex-1 ${compact ? "justify-center" : "nav-item"}`}
            activeOptions={{ exact: true, includeSearch: false }}
            activeProps={{ "aria-current": "page" }}
          >
            <LayoutGrid
              size={16}
              strokeWidth={1.75}
              aria-hidden="true"
              className="shrink-0"
            />
            <span className={compact ? "sr-only" : "min-w-0 flex-1 truncate"}>
              {SPACE_TITLE}
            </span>
          </Link>
        </li>
      </ul>
    </nav>
  );
}
