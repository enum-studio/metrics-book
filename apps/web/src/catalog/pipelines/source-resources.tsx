import { Link } from "@tanstack/react-router";
import { ChevronRight } from "lucide-react";
import { DataRow, DataTable } from "../../shell/data-table";
import { LINK_CARD_TARGET } from "../../shell/link-card";
import { readable } from "../../shell/text";
import { pipelineAnchor, useFocusedPipelineAnchor } from "./anchors";
import type { Sources } from "./queries";
import { count, StatusPill } from "./status";

type Source = Sources["sources"][number];
type Resource = Source["resources"][number];
type ResourceLoad = NonNullable<Source["resource_loads"]>[number];

/** Raw tables grouped under the resource that fills them. */
export function ResourceInventory({ source }: { source: Source }) {
  return (
    <div className="space-y-3">
      <p className="text-meta text-ink-muted">
        A resource is one thing dlt reads from{" "}
        {source.label ?? readable(source.name)}. It can fill several raw tables:
        dlt splits nested lists into child tables named{" "}
        <code>parent__child</code>.
      </p>
      {source.resources.map((resource) => (
        <ResourceGroup
          key={resource.id}
          resource={resource}
          load={source.resource_loads?.find(
            (entry) => entry.resource === resource.name,
          )}
          history={source.history_visible === true}
        />
      ))}
    </div>
  );
}

function ResourceGroup({
  resource,
  load,
  history,
}: {
  resource: Resource;
  load: ResourceLoad | undefined;
  history: boolean;
}) {
  const anchor = useFocusedPipelineAnchor(resource.id);
  const name = resource.label ?? readable(resource.name);
  return (
    <details
      ref={anchor}
      id={pipelineAnchor(resource.id)}
      open
      className="group min-w-0 rounded-card border border-border"
    >
      <summary className="flex min-w-0 cursor-pointer list-none flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5 marker:hidden hover:bg-surface-raised sm:px-5 [&::-webkit-details-marker]:hidden">
        <ChevronRight
          size={14}
          aria-hidden="true"
          className="shrink-0 text-ink-muted group-open:rotate-90"
        />
        <h2
          className="min-w-0 flex-1 font-semibold wrap-anywhere"
          title={resource.name}
        >
          {name}
        </h2>
        <span className="text-meta text-ink-muted">
          {resource.write_disposition
            ? `Writes by ${readable(resource.write_disposition).toLowerCase()}`
            : "Write disposition not published"}
          {history &&
            ` · ${
              load?.rows != null
                ? `${count(load.rows, "row")} in the latest load`
                : "No rows recorded in the latest load"
            }`}
        </span>
        {history && (
          <StatusPill status={load?.status} empty="No load recorded" />
        )}
      </summary>
      <div className="space-y-2 px-4 pb-3 sm:px-5">
        {resource.description && (
          <p className="wrap-anywhere text-ink-secondary">
            {resource.description}
          </p>
        )}
        {resource.tables.length > 0 ? (
          <DataTable label={`${name} raw tables`} head={["Raw table", "Open"]}>
            {resource.tables.map((table) => {
              const tableName = table.label ?? readable(table.name);
              return (
                <DataRow
                  key={table.id}
                  linked
                  cells={[
                    <span className="grid min-w-0">
                      <Link
                        to="/catalog/lineage/$node"
                        params={{ node: table.id }}
                        title={table.name}
                        className={`link wrap-anywhere ${LINK_CARD_TARGET}`}
                      >
                        {tableName}
                      </Link>
                      {table.description !== null && (
                        <span className="wrap-anywhere text-meta text-ink-secondary">
                          {table.description}
                        </span>
                      )}
                    </span>,
                    <span className="flex flex-wrap gap-x-3 text-meta">
                      <Link
                        to="/catalog/lineage/$node"
                        params={{ node: table.id }}
                        search={{ view: "columns" }}
                        aria-label={`Columns for ${tableName}`}
                        className="link"
                      >
                        Columns
                      </Link>
                      <Link
                        to="/catalog/lineage/$node"
                        params={{ node: table.id }}
                        search={{ view: "preview" }}
                        aria-label={`Preview ${tableName}`}
                        className="link"
                      >
                        Preview
                      </Link>
                      <Link
                        to="/catalog/lineage/$node"
                        params={{ node: table.id }}
                        search={{ view: "lineage" }}
                        aria-label={`Lineage for ${tableName}`}
                        className="link"
                      >
                        Lineage
                      </Link>
                    </span>,
                  ]}
                />
              );
            })}
          </DataTable>
        ) : (
          <p className="text-meta text-ink-muted">
            No raw tables are visible for this resource.
          </p>
        )}
        <Link
          to="/catalog/lineage/$node"
          params={{ node: resource.id }}
          className="link text-meta"
        >
          Resource lineage
        </Link>
      </div>
    </details>
  );
}
