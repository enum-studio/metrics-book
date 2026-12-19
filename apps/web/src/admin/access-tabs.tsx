import { useState } from "react";
import { Link } from "@tanstack/react-router";
import type { AccessSearch } from "./url-state";

/** A free-text search can identify a person. A new tab starts with an empty field. */
export function useAccessFilter(tab: AccessSearch["tab"]) {
  const [filter, setFilter] = useState({ tab, text: "" });
  if (filter.tab !== tab) setFilter({ tab, text: "" });
  const search = (text: string) => {
    setFilter({ tab, text });
  };
  return [filter.text, search] as const;
}

/** The Access page's tabs, shared with the demo so both read the same. */
export function AccessTabs({
  tab,
  counts,
}: {
  tab: AccessSearch["tab"];
  /** Undefined until they are read. */
  counts: { people: number; rules: number } | undefined;
}) {
  const tabs = [
    { tab: undefined, label: "People", count: counts?.people },
    { tab: "rules", label: "Sign-in rules", count: counts?.rules },
  ] as const;
  return (
    <nav aria-label="Access tabs" className="tabs">
      {tabs.map((each) => (
        <Link
          key={each.label}
          from="/admin/access"
          to="."
          search={each.tab === undefined ? {} : { tab: each.tab }}
          resetScroll={false}
          // Else the router marks People as current on every tab.
          activeOptions={{ exact: true }}
          activeProps={{}}
          aria-current={tab === each.tab ? "page" : undefined}
          className="tab"
        >
          {each.label}
          {each.count !== undefined && (
            <span className="tab-count">{each.count}</span>
          )}
        </Link>
      ))}
    </nav>
  );
}
