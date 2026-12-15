import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { NAV_HEADING, NAV_ROW } from "../../shell/tree";
import { policyTagsQuery } from "./data";

/** The side panel beside the policy tag pages: every tag, the open one marked. */
export function PolicyTagsNav() {
  const { data } = useQuery(policyTagsQuery);
  // An empty list leaves the section out; the page says there are none.
  if (!data?.policy_tags.length) return null;
  return (
    <nav aria-label="Policy tags navigation">
      <p className={NAV_HEADING}>Policy tags</p>
      <ul className="space-y-0.5">
        {data.policy_tags.map(({ name }) => (
          <li key={name}>
            <Link
              to="/catalog/policy-tags/$name"
              params={{ name }}
              title={name}
              className={NAV_ROW}
            >
              <span className="truncate">{name}</span>
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}
