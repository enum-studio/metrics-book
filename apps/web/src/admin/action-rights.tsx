import type { UseQueryResult } from "@tanstack/react-query";
import { DataSpan, DataTable } from "../shell/data-table";
import { EmptyState, ErrorState, Loading } from "../shell/states";
import type { ActionRights } from "./access";
import { useRoles } from "./roles";

type RoleLine = ActionRights["actions"][number]["roles"][number];

const together = new Intl.ListFormat("en-GB");
const MORE_RULES = "More rules apply";
// As `mb access actions` says it.
const NEEDS_DATA = "Needs another role that may read its data";

/** A value in the api's words. Nothing limiting it is what an admin looks for. */
function Value({ text }: { text: string }) {
  return text === "No limit" ? (
    <span className="font-medium text-warning">{text}</span>
  ) : (
    text
  );
}

/** The cells of one role's line. */
function cellsOf(line: RoleLine, nameOf: (role: string) => string) {
  // The columns say it themselves where they can. The line is marked where they
  // do not and the api still says that something else decides.
  const unsaid =
    line.more_rules &&
    ![line.on, line.each_time, ...line.in_total.map(({ amount }) => amount)]
      .join(" ")
      .toLowerCase()
      .includes(MORE_RULES.toLowerCase());
  return [
    <span
      key="who"
      className="flex flex-wrap items-baseline gap-x-1.5 text-ink"
    >
      <span className="font-normal cards:font-medium">
        {line.everyone ? "Everyone signed in" : nameOf(line.role)}
      </span>{" "}
      {/* Nobody to check the rules with, so the line says more rules apply. */}
      <span className="text-meta whitespace-nowrap text-ink-secondary">
        {line.people === 0 && !line.everyone
          ? "Nobody has this role yet"
          : `${String(line.people)} ${line.people === 1 ? "person" : "people"}`}
      </span>
    </span>,
    <span key="on" className="text-ink">
      <Value text={line.on} />
      {unsaid && <span className="block text-ink-secondary">{MORE_RULES}</span>}
      {line.reads_data === false && (
        <span className="block text-ink-secondary">{NEEDS_DATA}</span>
      )}
    </span>,
    <span key="each" className="text-ink tabular-nums">
      <Value text={line.each_time} />
    </span>,
    <span key="total" className="text-ink tabular-nums">
      {line.in_total.map(({ amount, span }, index) => (
        // Two totals may read the same, and the list never reorders.
        <span key={index} className="block">
          <Value text={amount} />
          {span !== null && <span className="text-ink-secondary"> {span}</span>}
        </span>
      ))}
    </span>,
  ];
}

/** Who may do what with each action: an action, and a line for each role. */
export function ActionRightsList({
  query,
}: {
  query: UseQueryResult<ActionRights>;
}) {
  const { nameOf } = useRoles();
  if (query.isPending) return <Loading what="the actions" />;
  if (query.isError)
    return (
      <ErrorState
        error={query.error}
        retry={() => {
          void query.refetch();
        }}
      />
    );
  if (query.data.actions.length === 0)
    return (
      <EmptyState title="This project has no actions">
        An action is added to the project in git.
      </EmptyState>
    );
  return (
    <DataTable
      label="Actions"
      head={["Action", "Who", "On", "Each time", "In total"]}
      columnWidths={["w-[22%]", "w-[18%]", "w-[24%]", "w-[15%]", "w-[21%]"]}
      grouped
    >
      {query.data.actions.map((action) => (
        <DataSpan
          key={action.action}
          title={
            <span className="flex flex-col cards:flex-row cards:flex-wrap cards:items-baseline cards:gap-x-2">
              <span className="font-semibold text-ink">{action.label}</span>
              {action.services.length > 0 && (
                <span className="text-meta font-normal text-ink-secondary">
                  {together.format(action.services)}
                </span>
              )}
            </span>
          }
          lines={action.roles.map((line) => ({
            key: line.role,
            cells: cellsOf(line, nameOf),
          }))}
        />
      ))}
    </DataTable>
  );
}
