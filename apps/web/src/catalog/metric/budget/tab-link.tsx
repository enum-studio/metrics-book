import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { meQuery } from "../../../shell/theme";
import { qualifiedMetricName } from "../identity";
import { ownersQuery } from "../ownership";

type Props = { dataset: string; metric: string; current: boolean };

/** The Targets tab, for a metric the owners answer says takes a target. */
export function BudgetTab(props: Props) {
  const me = useQuery(meQuery);
  // The owners read is for a person's own sign-in; nothing is asked of anyone else.
  if (me.data === undefined || me.data.kind === "anonymous") return null;
  return <SignedInBudgetTab {...props} />;
}

function SignedInBudgetTab({ dataset, metric, current }: Props) {
  const owners = useQuery(ownersQuery(qualifiedMetricName(dataset, metric)));
  if (owners.data?.budget == null) return null;
  return (
    <Link
      to="/catalog/metrics/$dataset/$metric/budget"
      params={{ dataset, metric }}
      activeOptions={{ exact: true }}
      aria-current={current ? "page" : undefined}
      className="tab"
    >
      Targets
    </Link>
  );
}
