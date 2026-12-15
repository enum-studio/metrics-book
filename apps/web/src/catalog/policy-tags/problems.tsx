import { useState } from "react";
import { Hint } from "../../shell/hint";
import { DataGroup, DataRow, DataTable } from "../../shell/data-table";
import { PolicyTagChip } from "../../shell/policy-tags";
import { CarrierLink, ParentLink } from "./carrier-link";
import { type Problem, PROBLEMS } from "./data";

/** Rows one kind of problem opens with; the rest are a click away. */
const FIRST = 10;

/** What the catalog flagged, by kind, each with the fix it came with. */
export function Problems({
  problems,
  declared,
}: {
  problems: readonly Problem[];
  /** The tags that have a page; none where every row is about this page's own. */
  declared?: ReadonlySet<string>;
}) {
  const [all, setAll] = useState<ReadonlySet<Problem["code"]>>(new Set());
  const groups = Map.groupBy(problems, ({ code }) => code);
  return (
    <DataTable
      label="Problems"
      columnWidths={
        declared === undefined
          ? ["w-1/4", "w-1/5", ""]
          : ["w-1/5", "w-1/6", "w-1/6", ""]
      }
      grouped
      head={[
        "Where",
        "In",
        ...(declared === undefined ? [] : ["Tag"]),
        "How to fix",
      ]}
    >
      {(Object.keys(PROBLEMS) as Problem["code"][]).map((code) => {
        const rows = groups.get(code) ?? [];
        if (rows.length === 0) return null;
        const { label, meaning } = PROBLEMS[code];
        const shown = all.has(code) ? rows : rows.slice(0, FIRST);
        return (
          <DataGroup
            key={code}
            label={label}
            heading={
              <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1">
                {label}
                <Hint about={label}>{meaning}</Hint>
                {shown.length < rows.length && (
                  <button
                    type="button"
                    className="link font-normal"
                    onClick={() => {
                      setAll(new Set([...all, code]));
                    }}
                  >
                    Show all {rows.length.toLocaleString("en")}
                  </button>
                )}
              </span>
            }
          >
            {shown.map((problem) => (
              <DataRow
                key={`${problem.id ?? problem.kind}:${problem.parent.id}.${problem.name}:${problem.tags.join()}`}
                cells={[
                  <CarrierLink key="where" carrier={problem} />,
                  <ParentLink
                    key="in"
                    parent={problem.parent}
                    dataset={
                      problem.parent.kind === "model"
                        ? problem.datasets[0]
                        : undefined
                    }
                  />,
                  ...(declared === undefined
                    ? []
                    : [
                        <span
                          key="tags"
                          className="inline-flex flex-wrap gap-1"
                        >
                          {problem.tags.map((tag) =>
                            declared.has(tag) ? (
                              <PolicyTagChip key={tag} name={tag} />
                            ) : (
                              <span key={tag} className="badge">
                                {tag}
                              </span>
                            ),
                          )}
                        </span>,
                      ]),
                  <span key="fix" className="[overflow-wrap:anywhere]">
                    {problem.suggestion}
                  </span>,
                ]}
              />
            ))}
          </DataGroup>
        );
      })}
    </DataTable>
  );
}
