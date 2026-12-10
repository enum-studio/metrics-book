import { useQuery } from "@tanstack/react-query";
import {
  createContext,
  useContext,
  useMemo,
  useId,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import { ChevronDown } from "lucide-react";
import {
  exportSections,
  placedSections,
  type ExportFormat,
  type PlacedSection,
} from "./export-formats";
import { EmptyState } from "../shell/states";
import { readable, sentence } from "../shell/text";
import { brandFile, brandQuery } from "../shell/brand";
import { accountQueryReference } from "../api/account-reference";
import { readingTime } from "../book/data";
import type { Theme } from "../shell/theme";
import type { Block } from "./blocks/types";
import { inputsOf, metricRefs, widthOf, type BlockProps } from "./blocks/types";
import { DashboardTiles } from "./blocks/kpi-tiles";
import type { Page } from "./data";
import type { PageFilters } from "./filters";
import { PageDefinition } from "./definition-context";
import { PreviewIdentity } from "./preview-context";
import {
  PrintMode,
  printsAsDocument,
  usePrintMode,
  usePrintState,
} from "./print-mode";
import { BlockIdContext } from "./page-read";
import { PageFailureNotices } from "./failures";
import "./dashboard.css";
import "./guide.css";
import "./print.css";

const SPAN = {
  full: "lg:col-span-6",
  half: "lg:col-span-3",
  third: "lg:col-span-2",
} as const;
const memberBlock = (block: Page["sections"][number]["blocks"][number]) =>
  "alerts" in block || "records" in block;

type SectionBlock = { name: string; inputs: unknown; index: number };

/**
 * Draws a control on each block of the live page, such as Add to Your space,
 * from its place and kind; undefined draws none, as on an export or a block
 * in a space.
 */
export const BlockControls = createContext<
  ((place: string, name: string) => ReactNode) | undefined
>(undefined);

/** Adjacent native KPI blocks share the grid while retaining their own reads and order. */
function sectionRows(section: PlacedSection, dashboard: boolean) {
  const rows: { key: string; metrics: number; blocks: SectionBlock[] }[] = [];
  for (const { block, index } of section.blocks) {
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

/** One block of a section: its component from the map, or a quiet panel for a block no issue has drawn yet. Every block is full width below 1024 px. */
function PageBlock({
  name,
  inputs,
  blocks,
  ...shared
}: Omit<BlockProps, "inputs" | "width"> & {
  name: string;
  inputs: unknown;
  blocks: Readonly<Record<string, Block>>;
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
  const { place } = shared;
  const id =
    place === undefined
      ? undefined
      : `${String(place.section)}.${String(place.block)}`;
  const controls = useContext(BlockControls);
  const control =
    controls === undefined || id === undefined ? null : controls(id, name);
  return (
    <div
      data-block={name}
      // An export that finds this block still loading names it by this id.
      data-block-id={id}
      data-width={width}
      tabIndex={-1}
      data-statement-size={
        name === "statement"
          ? inputsOf(inputs).size === "letter"
            ? "letter"
            : "a4"
          : undefined
      }
      className={`col-span-1 min-w-0 ${SPAN[width]} ${control === null ? "" : "block-host"}`}
    >
      {control}
      {Block === undefined ? (
        <p
          data-not-drawn
          className="rounded border border-dashed border-border p-3 text-ink-secondary"
        >
          The {readable(name)} block is not drawn yet.
        </p>
      ) : (
        <BlockIdContext.Provider value={id}>
          <Block {...shared} inputs={blockInputs} width={width} />
        </BlockIdContext.Provider>
      )}
    </div>
  );
}

function ReportSection({
  title,
  dashboard,
  guide,
  interactive,
  left,
  children,
}: {
  title?: string;
  /** A printed section whose blocks all read nothing is left out. */
  left?: boolean;
  dashboard: boolean;
  /** A guide reads as an article: its titles take the kit's heading style. */
  guide: boolean;
  interactive: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(true);
  const panel = useId();
  // Read, not only cached, as KpiTiles reads it: a titled section numbers
  // itself wherever it draws. An untitled one asks for nothing.
  const { data: brand } = useQuery({
    ...brandQuery,
    enabled: Boolean(title),
  });
  const numbered = brand?.components.section_titles.numbered === true;
  const collapsible = interactive && Boolean(title);
  return (
    <section
      className={dashboard ? "dashboard-section" : undefined}
      hidden={left}
      data-print-empty={left ? "" : undefined}
    >
      {title && (
        <h2
          className={
            dashboard
              ? "mb-section-title dashboard-section-title"
              : guide
                ? "mb-section-title mb-type-heading"
                : "mb-section-title"
          }
          data-numbered={String(numbered)}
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

/** The brand's own logo, or its name, at the head of a printed statement; hidden on screen. */
function PrintLogo({ theme }: { theme: Theme }) {
  const { data: brand } = useQuery(brandQuery);
  if (brand === undefined) return null;
  // Only a logo the project drew: with just a dark one, the light path names
  // the core's logo, which a partner's statement must not carry.
  const own =
    theme === "dark"
      ? brand.ownLogoDark || brand.ownLogoLight
      : brand.ownLogoLight;
  const logo = own
    ? brandFile(brand, "logo", theme === "dark" && brand.ownLogoDark)
    : undefined;
  return (
    <div data-print-logo className="print-only">
      {logo === undefined ? (
        <span className="print-brand-name">{brand.name}</span>
      ) : (
        <img src={logo} alt={brand.name} />
      )}
    </div>
  );
}

/** The page's header and sections. A page with a statement, exported as a PDF, is drawn as a printed document. */
export function PageContent(props: ComponentProps<typeof PageBody>) {
  const state = usePrintState(printsAsDocument(props.page, props.exportFormat));
  return (
    <PrintMode value={state}>
      <PageBody {...props} />
    </PrintMode>
  );
}

function PageBody({
  page,
  filters,
  theme,
  blocks,
  metricSearch,
  actions: headerActions,
  controls,
  tabs,
  exportFormat,
  only,
}: {
  page: Page;
  /**
   * Draws only these blocks, by their place in the page's file
   * (`<section>.<block>`), as Present draws one step of the page.
   */
  only?: ReadonlySet<string>;
  actions?: ReactNode;
  controls?: ReactNode;
  /** The family's tabs: the header then names the family, the lede stays the page's own. */
  tabs?: ReactNode;
  exportFormat?: ExportFormat;
  metricSearch?: BlockProps["metricSearch"];
  filters: PageFilters;
  theme: Theme;
  blocks: Readonly<Record<string, Block>>;
}) {
  const { parameter } = page;
  const print = usePrintMode();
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
  const { data: viewer } = useQuery({
    ...accountQueryReference,
    enabled: hasMemberBlocks && previewIdentity === undefined,
  });
  const hideMemberBlocks =
    hasMemberBlocks &&
    previewIdentity === undefined &&
    viewer?.kind !== "person";
  // Each block keeps its place in the page's file, which names it in the
  // page read, even where member blocks are left out.
  const sections = useMemo(
    () =>
      placedSections(page, exportFormat).flatMap((section): PlacedSection[] => {
        const blocks = section.blocks.filter(
          ({ block, index }) =>
            !(hideMemberBlocks && memberBlock(block)) &&
            (only === undefined ||
              only.has(`${String(section.index)}.${String(index)}`)),
        );
        return (hideMemberBlocks || only !== undefined) && blocks.length === 0
          ? []
          : [{ ...section, blocks }];
      }),
    [hideMemberBlocks, page, exportFormat, only],
  );
  const actions = useMemo(
    () => [
      ...new Set([
        ...sections.flatMap((section) =>
          section.blocks.flatMap(({ block }) =>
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
                  ({ block }) =>
                    inputsOf(block.records).type === target.records,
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
    section.blocks.some(({ block }) => "naming" in block),
  );
  const title = (
    <>
      {print !== null && <PrintLogo theme={theme} />}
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
      <div
        className={guide ? "guide-reading" : "contents"}
        data-print={print === null ? undefined : ""}
      >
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
          <PageFailureNotices>
            <div className="block-stack flex flex-col">
              {sections.map((section) => (
                <ReportSection
                  key={JSON.stringify([
                    page.path,
                    section.title,
                    section.index,
                  ])}
                  title={section.title}
                  left={
                    print !== null &&
                    section.blocks.length > 0 &&
                    section.blocks.every(({ index }) =>
                      print.empty.has(
                        `${String(section.index)}.${String(index)}`,
                      ),
                    )
                  }
                  dashboard={dashboard}
                  guide={guide}
                  interactive={
                    !guide &&
                    controls !== undefined &&
                    exportFormat === undefined
                  }
                >
                  {sectionRows(section, dashboard).map((row) => {
                    const rendered = row.blocks.map(
                      ({ name, inputs, index }) => (
                        <PageBlock
                          key={`${name}${String(index)}`}
                          blocks={blocks}
                          name={name}
                          inputs={inputs}
                          place={{ section: section.index, block: index }}
                          metricSearch={metricSearch}
                          areas={page.areas}
                          recordTypes={page.record_types}
                          hasNaming={hasNaming}
                          filters={filters}
                          filtered={page.filters.length > 0}
                          parameter={parameter}
                          theme={theme}
                          actions={actions}
                        />
                      ),
                    );
                    return row.metrics > 0 ? (
                      <div
                        key={row.key}
                        data-metric-count={row.metrics}
                        className="dashboard-metrics col-span-full"
                      >
                        <DashboardTiles.Provider value={true}>
                          {rendered}
                        </DashboardTiles.Provider>
                      </div>
                    ) : (
                      rendered
                    );
                  })}
                </ReportSection>
              ))}
            </div>
          </PageFailureNotices>
        )}
      </div>
    </PageDefinition.Provider>
  );
}

/**
 * One block of a page on its own, at its place on the page as the reader
 * sees it, as a block in a person's space draws it
 * (docs/specs/2026-12-10-your-space.md, Y2). Its data comes from the page
 * read in PageReadContext, which reads this block alone. A place the page no
 * longer has draws nothing.
 */
export function PinnedBlock({
  page,
  place,
  filters,
  theme,
  blocks,
}: {
  page: Page;
  place: string;
  filters: PageFilters;
  theme: Theme;
  blocks: Readonly<Record<string, Block>>;
}) {
  const [section = -1, index = -1] = place.split(".").map(Number);
  const block = page.sections[section]?.blocks[index];
  const entry =
    block === undefined ? undefined : Object.entries<unknown>(block)[0];
  if (entry === undefined) return null;
  const [name, inputs] = entry;
  return (
    <PageDefinition.Provider value={page}>
      <div className="grid grid-cols-1">
        <PageBlock
          blocks={blocks}
          name={name}
          inputs={inputs}
          place={{ section, block: index }}
          areas={page.areas}
          recordTypes={page.record_types}
          hasNaming={false}
          filters={filters}
          filtered={page.filters.length > 0}
          parameter={page.parameter}
          theme={theme}
          actions={[]}
        />
      </div>
    </PageDefinition.Provider>
  );
}
