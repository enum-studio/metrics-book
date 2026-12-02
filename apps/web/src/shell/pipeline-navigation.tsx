import { useQuery } from "@tanstack/react-query";
import {
  getRouteApi,
  Link,
  useParams,
  useSearch,
} from "@tanstack/react-router";
import { ChevronRight, Database, Send, Table2 } from "lucide-react";
import { useEffect, useRef } from "react";
import {
  dataSourceView,
  pipelineAnchor,
  usePipelineAnchor,
} from "../catalog/pipelines/anchors";
import { sourcesQuery, syncsQuery } from "../catalog/pipelines/queries";
import {
  DATA_SOURCE_VIEWS,
  DATA_SOURCE_VIEW_LABELS,
  REVERSE_ETL_VIEWS,
  REVERSE_ETL_VIEW_LABELS,
} from "../url-state";
import { readable } from "./text";
import { NAV_HEADING, NAV_ROW } from "./tree";

const ROW = `${NAV_ROW} outline-none focus-visible:ring-2 focus-visible:ring-accent aria-[current=location]:bg-nav-highlight aria-[current=location]:font-medium aria-[current=location]:text-accent`;
const ANCHOR_OPTIONS = {
  exact: true,
  includeHash: true,
  explicitUndefined: true,
} as const;

function useRevealSection(selection: string | undefined, ready: boolean) {
  const navigation = useRef<HTMLElement>(null);
  useEffect(() => {
    const nav = navigation.current;
    if (!ready || nav === null) return;
    const visibleEntry =
      nav.querySelector<HTMLElement>("a[aria-current]") ??
      nav.querySelector<HTMLElement>("summary, a");
    visibleEntry?.scrollIntoView({ block: "nearest" });
  }, [selection, ready]);
  return navigation;
}

export function DataSourcesNav({ node }: { node: string | undefined }) {
  const { data } = useQuery(sourcesQuery);
  const anchor = usePipelineAnchor();
  const search = useSearch({
    from: "/shell/tree/catalog/data-sources/$source",
    shouldThrow: false,
  });
  const view = dataSourceView(search?.view, anchor);
  const rawColumn = node?.startsWith("raw_column:") === true;
  const tableNode = rawColumn
    ? `raw_table:${node.slice("raw_column:".length, node.lastIndexOf("."))}`
    : node;
  const navigation = useRevealSection(
    anchor || (node && node + ":" + view),
    data !== undefined,
  );

  // An empty list leaves the section out; the page says there are none.
  if (data?.sources.length === 0) return null;
  return (
    <nav ref={navigation} aria-label="Data sources navigation">
      <p className={NAV_HEADING}>Sources</p>
      <ul className="space-y-0.5">
        {data?.sources.map((source, index) => {
          const activeResource = source.resources.find(
            (resource) =>
              anchor === pipelineAnchor(resource.id) ||
              node === resource.id ||
              resource.tables.some((table) => table.id === tableNode),
          );
          const sourceSelected = node === source.id;
          const open =
            sourceSelected ||
            activeResource !== undefined ||
            (index === 0 && anchor === "" && node === undefined);
          return (
            <li key={source.id}>
              <details className="group" open={open}>
                <summary
                  title={source.label ?? source.name}
                  className={`${ROW} cursor-pointer list-none marker:hidden [&::-webkit-details-marker]:hidden`}
                >
                  <ChevronRight
                    size={14}
                    aria-hidden="true"
                    className="shrink-0 group-open:rotate-90"
                  />
                  <Database size={15} aria-hidden="true" className="shrink-0" />
                  <span className="truncate font-medium">
                    {source.label ?? readable(source.name)}
                  </span>
                </summary>
                <ul className="ml-3 border-l border-border pl-2">
                  {DATA_SOURCE_VIEWS.map((tab) => (
                    <li key={tab}>
                      <Link
                        to="/catalog/data-sources/$source"
                        params={{ source: source.id }}
                        search={tab === "overview" ? {} : { view: tab }}
                        activeOptions={ANCHOR_OPTIONS}
                        aria-current={
                          sourceSelected &&
                          tab === view &&
                          activeResource === undefined
                            ? "page"
                            : undefined
                        }
                        className={ROW}
                      >
                        {DATA_SOURCE_VIEW_LABELS[tab]}
                      </Link>
                    </li>
                  ))}
                  {source.resources.map((resource) => {
                    const table = resource.tables.find(
                      (table) => table.id === tableNode,
                    );
                    return (
                      <li key={resource.id}>
                        <Link
                          to="/catalog/data-sources/$source"
                          params={{ source: source.id }}
                          search={{ view: "resources" }}
                          hash={pipelineAnchor(resource.id)}
                          activeOptions={ANCHOR_OPTIONS}
                          aria-current={
                            node === resource.id ||
                            (sourceSelected &&
                              view === "resources" &&
                              resource.id === activeResource?.id)
                              ? "page"
                              : undefined
                          }
                          title={resource.label ?? resource.name}
                          className={ROW}
                        >
                          <span className="truncate">
                            {resource.label ?? readable(resource.name)}
                          </span>
                        </Link>
                        {table !== undefined && (
                          <Link
                            to="/catalog/lineage/$node"
                            params={{ node: table.id }}
                            search={rawColumn ? { view: "columns" } : true}
                            title={table.label ?? table.name}
                            aria-current={rawColumn ? "location" : undefined}
                            className={`${ROW} ml-2`}
                          >
                            <Table2
                              size={14}
                              aria-hidden="true"
                              className="shrink-0"
                            />
                            <span className="truncate">
                              {table.label ?? readable(table.name)}
                            </span>
                          </Link>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </details>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

const syncDetail = getRouteApi("/shell/tree/catalog/reverse-etl/$sync");

export function ReverseEtlNav() {
  const { sync: current } = useParams({ strict: false });
  const { data } = useQuery(syncsQuery);
  const navigation = useRevealSection(current, data !== undefined);
  // An empty list leaves the section out; the page says there are none.
  if (data?.syncs.length === 0) return null;
  return (
    <nav ref={navigation} aria-label="Reverse ETL navigation">
      <p className={NAV_HEADING}>Syncs</p>
      <ul className="space-y-0.5">
        {data?.syncs.map((sync) => (
          <li key={sync.name}>
            {current === sync.name ? (
              <div className={ROW + " font-medium text-ink"}>
                <Send size={15} aria-hidden="true" className="shrink-0" />
                <span className="truncate" title={sync.name}>
                  {readable(sync.name)}
                </span>
              </div>
            ) : (
              <Link
                to="/catalog/reverse-etl/$sync"
                params={{ sync: sync.name }}
                title={sync.name}
                className={ROW}
              >
                <Send size={15} aria-hidden="true" className="shrink-0" />
                <span className="truncate">{readable(sync.name)}</span>
              </Link>
            )}
            {current === sync.name && <SyncViews name={sync.name} />}
          </li>
        ))}
      </ul>
    </nav>
  );
}

function SyncViews({ name }: { name: string }) {
  const { view: selected = "overview" } = syncDetail.useSearch();
  return (
    <ul className="ml-3 border-l border-border pl-2">
      {REVERSE_ETL_VIEWS.map((view) => (
        <li key={view}>
          <Link
            to="/catalog/reverse-etl/$sync"
            params={{ sync: name }}
            search={view === "overview" ? {} : { view }}
            activeOptions={{ exact: true, explicitUndefined: true }}
            aria-current={view === selected ? "page" : undefined}
            className={ROW}
          >
            {REVERSE_ETL_VIEW_LABELS[view]}
          </Link>
        </li>
      ))}
    </ul>
  );
}
