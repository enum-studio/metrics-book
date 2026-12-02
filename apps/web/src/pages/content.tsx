import {
  useIsFetching,
  useQuery,
  useQueryClient,
  type QueryFilters,
} from "@tanstack/react-query";
import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useId,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { ChevronDown } from "lucide-react";
import { flushSync } from "react-dom";
import { needsCatalogLinks } from "./blocks/prose";
import { treeQuery } from "../api/catalog";
import { exportSections, type ExportFormat } from "./export-formats";
import { EmptyState, Loading } from "../shell/states";
import { readable, sentence } from "../shell/text";
import { accountQueryReference } from "../api/account-reference";
import { readingTime } from "../book/data";
import type { Theme } from "../shell/theme";
import type { Block } from "./blocks/types";
import { inputsOf, metricRefs, widthOf, type BlockProps } from "./blocks/types";
import type { Page } from "./data";
import type { PageFilters } from "./filters";
import { PageDefinition } from "./definition-context";
import { PreviewIdentity } from "./preview-context";
import "./dashboard.css";
import "./guide.css";

const SPAN = {
  full: "lg:col-span-6",
  half: "lg:col-span-3",
  third: "lg:col-span-2",
} as const;
const DASHBOARD_READS: QueryFilters = {
  predicate: ({ queryKey }) =>
    queryKey[0] === "pages" &&
    (queryKey[1] === "tile" ||
      queryKey[1] === "tile-group" ||
      queryKey[1] === "trend" ||
      queryKey[1] === "custom-data"),
};
const memberBlock = (block: Page["sections"][number]["blocks"][number]) =>
  "alerts" in block || "records" in block;

type SectionBlock = { name: string; inputs: unknown; index: number };

/** Adjacent native KPI blocks share the grid while retaining their own reads and order. */
function sectionRows(section: Page["sections"][number], dashboard: boolean) {
  const rows: { key: string; metrics: number; blocks: SectionBlock[] }[] = [];
  for (const [index, block] of section.blocks.entries()) {
    for (const [name, inputs] of Object.entries<unknown>(block)) {
      const definition = inputsOf(inputs);
      const metrics =
        dashboard &&
        name === "kpi_tiles" &&
        widthOf(inputs) === "full" &&
        definition.draw === undefined
          ? metricRefs(definition.metrics).length
          : 0;
      const entry = { name, inputs, index };
      const previous = rows.at(-1);
      if (metrics > 0 && previous !== undefined && previous.metrics > 0) {
        previous.metrics += metrics;
        previous.blocks.push(entry);
      } else {
        rows.push({ key: `${name}${String(index)}`, metrics, blocks: [entry] });
      }
    }
  }
  return rows;
}

function useViewportPriority(enabled: boolean) {
  const client = useQueryClient();
  const fetching = useIsFetching(
    enabled ? DASHBOARD_READS : { predicate: () => false },
  );
  const [started, setStarted] = useState(false);
  const [background, setBackground] = useState(false);
  const firstBlock = useCallback(() => {
    setStarted(true);
  }, []);
  useEffect(() => {
    if (!enabled || !started || background || fetching > 0) return;
    // Recheck after the newly mounted blocks have subscribed to their reads.
    const timer = window.setTimeout(() => {
      if (client.isFetching(DASHBOARD_READS) === 0) setBackground(true);
    }, 0);
    return () => {
      window.clearTimeout(timer);
    };
  }, [background, client, enabled, fetching, started]);
  useEffect(() => {
    if (!enabled || background) return;
    const print = () => {
      flushSync(() => {
        setBackground(true);
      });
    };
    window.addEventListener("beforeprint", print);
    return () => {
      window.removeEventListener("beforeprint", print);
    };
  }, [background, enabled]);
  return { defer: enabled && !background, firstBlock };
}

/** One block of a section: its component from the map, or a quiet panel for a block no issue has drawn yet. Every block is full width below 1024 px. */
function PageBlock({
  name,
  inputs,
  blocks,
  priority,
  onVisible,
  ...shared
}: Omit<BlockProps, "inputs" | "width"> & {
  name: string;
  inputs: unknown;
  blocks: Readonly<Record<string, Block>>;
  priority: "eager" | "layout" | "viewport";
  onVisible: () => void;
}) {
  const Block = blocks[inputsOf(inputs).draw !== undefined ? "custom" : name];
  const blockInputs = useMemo(
    () =>
      name === "custom" || inputsOf(inputs).draw !== undefined
        ? { ...inputsOf(inputs), block: name }
        : inputsOf(inputs),
    [inputs, name],
  );
  const width = widthOf(inputs);
  const element = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const activate = useCallback(() => {
    if (element.current?.contains(document.activeElement))
      element.current.focus({ preventScroll: true });
    setVisible(true);
    onVisible();
  }, [onVisible]);
  const deferred =
    (name === "kpi_tiles" || name === "trend") &&
    priority !== "eager" &&
    !visible;
  useEffect(() => {
    if (!deferred || priority !== "viewport" || !element.current) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          observer.disconnect();
          activate();
        }
      },
      { rootMargin: "0px 0px 120px 0px" },
    );
    observer.observe(element.current);
    return () => {
      observer.disconnect();
    };
  }, [activate, deferred, priority]);
  return (
    <div
      ref={element}
      data-block={name}
      data-width={width}
      data-awaiting-viewport={deferred ? "" : undefined}
      tabIndex={-1}
      data-statement-size={
        name === "statement"
          ? inputsOf(inputs).size === "letter"
            ? "letter"
            : "a4"
          : undefined
      }
      className={`col-span-1 min-w-0 ${SPAN[width]}`}
    >
      {Block === undefined ? (
        <p
          data-not-drawn
          className="rounded border border-dashed border-border p-3 text-ink-secondary"
        >
          The {readable(name)} block is not drawn yet.
        </p>
      ) : deferred ? (
        <div className={name === "trend" ? "min-h-80" : "min-h-24"}>
          <Loading what={name === "trend" ? "the trend" : "the metrics"} />
          {priority === "viewport" && (
            <button
              type="button"
              className="button sr-only focus:not-sr-only"
              onClick={activate}
            >
              {name === "trend" ? "Load trend" : "Load metrics"}
            </button>
          )}
        </div>
      ) : (
        <Block {...shared} inputs={blockInputs} width={width} />
      )}
    </div>
  );
}

function ReportSection({
  title,
  dashboard,
  interactive,
  children,
}: {
  title?: string;
  dashboard: boolean;
  interactive: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(true);
  const panel = useId();
  const collapsible = interactive && Boolean(title);
  return (
    <section className={dashboard ? "dashboard-section" : undefined}>
      {title && (
        <h2
          className={
            dashboard
              ? "section-title dashboard-section-title"
              : "section-title mb-3"
          }
        >
          {collapsible ? (
            <button
              type="button"
              className="report-section-toggle"
              aria-expanded={open}
              aria-controls={panel}
              onClick={() => {
                setOpen(!open);
              }}
            >
              <ChevronDown size={15} aria-hidden="true" />
              {title}
            </button>
          ) : (
            title
          )}
        </h2>
      )}
      <div
        id={panel}
        className="report-section-blocks grid grid-cols-1 gap-(--density-gap) lg:grid-cols-6"
        hidden={collapsible && !open}
      >
        {children}
      </div>
    </section>
  );
}

export function PageContent({
  page,
  filters,
  theme,
  blocks,
  metricSearch,
  actions: headerActions,
  controls,
  tabs,
  exportFormat,
  prioritizeViewport = false,
}: {
  page: Page;
  actions?: ReactNode;
  controls?: ReactNode;
  /** The family's tabs: the header then names the family, the lede stays the page's own. */
  tabs?: ReactNode;
  exportFormat?: ExportFormat;
  metricSearch?: BlockProps["metricSearch"];
  filters: PageFilters;
  theme: Theme;
  blocks: Readonly<Record<string, Block>>;
  prioritizeViewport?: boolean;
}) {
  const { parameter } = page;
  const dashboard =
    page.kind === "dashboard" &&
    controls !== undefined &&
    exportFormat === undefined;
  // A guide is read top to bottom like an article: one column, no folding.
  const guide = page.kind === "guide";
  const selectedSections = useMemo(
    () => exportSections(page, exportFormat),
    [page, exportFormat],
  );
  const previewIdentity = useContext(PreviewIdentity);
  const hasMemberBlocks = selectedSections.some((section) =>
    section.blocks.some(memberBlock),
  );
  const canPrioritize =
    prioritizeViewport &&
    exportFormat === undefined &&
    previewIdentity === undefined &&
    typeof IntersectionObserver !== "undefined";
  const { data: viewer, isPending: viewerPending } = useQuery({
    ...accountQueryReference,
    enabled:
      (hasMemberBlocks || canPrioritize) && previewIdentity === undefined,
  });
  const usesProse =
    canPrioritize &&
    viewer?.kind === "anonymous" &&
    selectedSections.some((section) =>
      section.blocks.some(
        (block) =>
          "prose" in block && needsCatalogLinks(inputsOf(block.prose).text),
      ),
    );
  const { isPending: proseCatalogPending } = useQuery({
    ...treeQuery,
    enabled: usesProse,
  });
  const viewport = useViewportPriority(
    canPrioritize && viewer?.kind === "anonymous",
  );
  const priority =
    canPrioritize && (viewerPending || (usesProse && proseCatalogPending))
      ? "layout"
      : viewport.defer
        ? "viewport"
        : "eager";
  const hideMemberBlocks =
    hasMemberBlocks &&
    previewIdentity === undefined &&
    viewer?.kind !== "person";
  const sections = useMemo(
    () =>
      hideMemberBlocks
        ? selectedSections.flatMap((section) => {
            const blocks = section.blocks.filter(
              (block) => !memberBlock(block),
            );
            return blocks.length ? [{ ...section, blocks }] : [];
          })
        : selectedSections,
    [hideMemberBlocks, selectedSections],
  );
  const actions = useMemo(
    () => [
      ...new Set([
        ...sections.flatMap((section) =>
          section.blocks.flatMap((block) =>
            Object.values(block).flatMap((inputs) => {
              const value = inputsOf(inputs).actions;
              return Array.isArray(value)
                ? value.filter(
                    (entry): entry is string => typeof entry === "string",
                  )
                : [];
            }),
          ),
        ),
        ...(page.actions ?? [])
          .filter((action) => {
            const target = action.target;
            return (
              "records" in target &&
              sections.some((section) =>
                section.blocks.some(
                  (block) => inputsOf(block.records).type === target.records,
                ),
              )
            );
          })
          .map((action) => action.name),
      ]),
    ],
    [sections, page.actions],
  );
  const hasNaming = sections.some((section) =>
    section.blocks.some((block) => "naming" in block),
  );
  const title = (
    <>
      <h1 className="page-title">
        {tabs !== undefined && page.family !== null
          ? page.family.title
          : page.title}
      </h1>
      {parameter !== null && (
        <p data-parameter-title className="text-section">
          {sentence(parameter.name)}:{" "}
          <strong title={parameter.value}>{parameter.value}</strong>
        </p>
      )}
      {page.subtitle !== "" && <p className="page-note">{page.subtitle}</p>}
      {readingTime(page.reading_minutes) !== null && (
        <p data-reading-time className="mt-1 text-meta text-ink-muted">
          {readingTime(page.reading_minutes)}
        </p>
      )}
    </>
  );
  return (
    <PageDefinition.Provider value={page}>
      <div className={guide ? "guide-reading" : "contents"}>
        <span hidden data-export-filters>
          {[
            `${sentence(filters.period)}: ${filters.range.start} to ${filters.range.end}`,
            filters.comparison === null
              ? "No comparison"
              : `${sentence(filters.compare)}: ${filters.comparison.start} to ${filters.comparison.end}`,
            ...Object.entries(filters.dimensions)
              .filter(([, values]) => values.length > 0)
              .map(
                ([name, values]) => `${sentence(name)}: ${values.join(", ")}`,
              ),
            ...(filters.currency === null
              ? []
              : [`Currency: ${filters.currency}`]),
          ].join("; ")}
        </span>
        <header
          data-dashboard-heading={dashboard ? "" : undefined}
          className={
            controls === undefined
              ? "mb-(--density-gap)"
              : "mb-(--density-gap) flex min-w-0 flex-wrap items-start justify-between gap-2"
          }
        >
          <div className="min-w-0 grow basis-[min(100%,18rem)] [overflow-wrap:anywhere]">
            {title}
          </div>
          {headerActions}
        </header>
        {tabs}
        {controls}
        {selectedSections.length === 0 && (
          <EmptyState title="This page has no sections">
            Add a section to the page's file to show something here.
          </EmptyState>
        )}
        {sections.length > 0 && (
          <div className="block-stack flex flex-col">
            {sections.map((section, sectionIndex) => (
              <ReportSection
                key={JSON.stringify([page.path, section.title, sectionIndex])}
                title={section.title}
                dashboard={dashboard}
                interactive={
                  !guide && controls !== undefined && exportFormat === undefined
                }
              >
                {sectionRows(section, dashboard).map((row) => {
                  const rendered = row.blocks.map(({ name, inputs, index }) => (
                    <PageBlock
                      key={`${name}${String(index)}`}
                      blocks={blocks}
                      name={name}
                      inputs={inputs}
                      place={{ section: sectionIndex, block: index }}
                      metricSearch={metricSearch}
                      areas={page.areas}
                      recordTypes={page.record_types}
                      hasNaming={hasNaming}
                      filters={filters}
                      filtered={page.filters.length > 0}
                      parameter={parameter}
                      theme={theme}
                      actions={actions}
                      priority={priority}
                      onVisible={viewport.firstBlock}
                    />
                  ));
                  return row.metrics > 0 ? (
                    <div
                      key={row.key}
                      data-metric-count={row.metrics}
                      className="dashboard-metrics col-span-full"
                    >
                      {rendered}
                    </div>
                  ) : (
                    rendered
                  );
                })}
              </ReportSection>
            ))}
          </div>
        )}
      </div>
    </PageDefinition.Provider>
  );
}
