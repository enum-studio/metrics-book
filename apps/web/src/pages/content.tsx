import { valueName } from "@metrics-book/charts";
import {
  GUIDE_FIGURES,
  GUIDE_WORDS,
  onlyExplained,
  onlyGuidePeriod,
} from "@metrics-book/charts/block-view";
import { useQuery } from "@tanstack/react-query";
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useId,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import { ChevronDown } from "lucide-react";
import {
  headerDimensions,
  pageDates,
  tilesBreakDown,
} from "@metrics-book/charts/page-queries";
import {
  exportSections,
  placedSections,
  type ExportFormat,
  type PlacedSection,
} from "./export-formats";
import { BlockSays, EmptyState, Loading, type Says } from "../shell/states";
import { readable, sentence } from "../shell/text";
import { brandQuery } from "../shell/brand";
import { accountQueryReference } from "../api/account-reference";
import { readingTime } from "../book/data";
import { useSectionInView } from "../guides/scroll-spy";
import type { Theme } from "../shell/theme";
import type { Block } from "./blocks/types";
import { inputsOf, metricRefs, widthOf, type BlockProps } from "./blocks/types";
import { BlockCsv, CsvScope } from "./blocks/block-csv";
import {
  PICTURE_MARGIN,
  PictureScope,
  PictureSection,
  PictureSheet,
  picturable,
} from "./blocks/block-image";
import { BlockBoundary } from "./blocks/block-boundary";
import { FileLayout } from "./blocks/column-parts";
import { ReportRenderer } from "./blocks/deferred";
import { BreakdownToggle, SectionBreakdowns } from "./blocks/breakdown";
import { DashboardRow, TilesPerRow } from "./blocks/kpi-tiles";
import { liveRefs } from "./blocks/table/live-data";
import type { Page } from "./data";
import type { PageFilters } from "./filters";
import { filtersOfBlock } from "@metrics-book/charts/drawn-refs";
import { ShellFiltersContext } from "./blocks/shell-filters";
import { guidePeriodWords, wholeWords } from "./blocks/guide/value";
import {
  ChangesUntil,
  missesChange,
  NOTHING_COMPLETE,
  PlanUntil,
  tableWaits,
} from "./ends-apart";
import { BlockHint, Hinted, HintsDrawn, ToolsHint } from "./hint";
import { PageDefinition } from "./definition-context";
import { useEntityName } from "./entity";
import { EntityApplies, PictureEntity } from "./page-head";
import { PageTop, type TopParts } from "./layout/page-top";
import { placement } from "./layout/placement";
import { classList, classNames } from "./layout/classes";
import { SectionColumns } from "./layout/columns";
import { BlockReachScope } from "./reach";
import { useLayoutWidth } from "./layout/width";
import { TitlePart } from "./layout/title-part";
import { Presenting, PreviewIdentity } from "./preview-context";
import { Narrowed } from "./use-filters";
import {
  PrintMode,
  PdfLayout,
  periodText,
  printsAsDocument,
  usePrintMode,
} from "./print-mode";
import {
  isStatement,
  narrowedByFilter,
  useBlockReports,
  useSectionsLeft,
  type BlockReports,
} from "./empty-sections";
import { BlockIdContext, BlocksShownContext } from "./page-read";
import { BlockChoicesContext, type BlockChoices } from "./block-choices";
import { PageFailureNotices } from "./failures";
import "./block-title.css";
import "./dashboard.css";
import "./row-height.css";
import "./guide.css";
import "./print.css";
import "./fill-page.css";
import { shapeOf } from "./blocks/skeleton";

const NO_INPUTS = {};
const SPAN = {
  full: "lg:col-span-6",
  half: "lg:col-span-3",
  third: "lg:col-span-2",
  two_thirds: "lg:col-span-4",
} as const;
const memberBlock = (block: Page["sections"][number]["blocks"][number]) =>
  "alerts" in block || "records" in block;

/** A statement the top of its page leaves nothing to: its own drawing, or a fact the header does not show, stays. */
const saidAbove = (
  page: Page,
  { statement }: Page["sections"][number]["blocks"][number],
) => {
  if (statement === undefined || inputsOf(statement).draw !== undefined)
    return false;
  const { facts } = inputsOf(statement);
  const shown: unknown[] =
    page.header === undefined ? [] : headerDimensions(page.header);
  return !Array.isArray(facts) || facts.every((fact) => shown.includes(fact));
};

type SectionBlock = { name: string; inputs: unknown; index: number };

/** A guide's figures the app draws: each sits on the prose's grey panel. */
export const GUIDE_PANEL_BLOCKS: ReadonlySet<string> = new Set(GUIDE_FIGURES);
/** A guide's blocks that read as the prose itself: its text and its tables. */
export const GUIDE_PROSE_BLOCKS: ReadonlySet<string> = new Set(GUIDE_WORDS);

/**
 * How a block sits in a guide's prose: a figure on the panel, text in the
 * prose, and anything else kept out of the prose's rules (`not-content`).
 */
export function guideBlockClass(name: string) {
  if (GUIDE_PANEL_BLOCKS.has(name)) return "panel not-content";
  return GUIDE_PROSE_BLOCKS.has(name) ? "" : "not-content";
}

/** A section title's anchor: its words, lower case, joined by dashes. */
export function sectionAnchor(title: string) {
  return title
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-|-$/gu, "");
}

/**
 * The anchor of each section of a guide, by its index. A title that repeats
 * gets the first free number after it, so no two sections share an id or a key.
 */
export function sectionAnchors(
  sections: readonly { title?: string; index: number }[],
): Map<number, string> {
  const anchors = new Map<number, string>();
  const taken = new Set<string>();
  for (const { title, index } of sections) {
    if (!title) continue;
    const base = sectionAnchor(title);
    let anchor = base;
    for (let n = 2; taken.has(anchor); n += 1) anchor = `${base}-${String(n)}`;
    taken.add(anchor);
    anchors.set(index, anchor);
  }
  return anchors;
}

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
  const rows: {
    key: string;
    metrics: number;
    /** The row's one block has a class of its own, which the row's box takes. */
    classes?: string | undefined;
    blocks: SectionBlock[];
  }[] = [];
  for (const { block, index } of section.blocks) {
    for (const [name, inputs] of Object.entries<unknown>(block)) {
      const definition = inputsOf(inputs);
      const metrics =
        dashboard &&
        name === "kpi_tiles" &&
        widthOf(inputs) === "full" &&
        definition.draw === undefined
          ? metricRefs(definition.metrics).length +
            liveRefs(definition.live).length
          : 0;
      const entry = { name, inputs, index };
      // A shared row's blocks are no boxes of their own, so tiles with a class
      // have a row to themselves and the row's box carries it.
      const classes =
        metrics > 0 ? classNames(classList(definition.class)) : undefined;
      const previous = rows.at(-1);
      // A block with a heading or a hint of its own starts a row under it.
      if (
        metrics > 0 &&
        definition.title === undefined &&
        definition.hint === undefined &&
        classes === undefined &&
        previous !== undefined &&
        previous.classes === undefined &&
        previous.metrics > 0
      ) {
        previous.metrics += metrics;
        previous.blocks.push(entry);
      } else {
        rows.push({
          key: `${name}${String(index)}`,
          metrics,
          classes,
          blocks: [entry],
        });
      }
    }
  }
  return rows;
}

/** The blocks with a row of tools, which draw their (?) in it (BlockToolsHint). */
const HINT_IN_TOOLS = new Set(["trend", "table", "pivot", "profit_and_loss"]);

/**
 * The blocks that keep their own frame when a script draws them: they hand
 * the script only their marks (pages/blocks/drawn-marks.ts). Every other
 * drawn block is still the custom block's frame alone.
 */
const KEEPS_ITS_FRAME = new Set(["table"]);

/** What the (?) of a block without a title says it is about, where "this <name>" reads wrong. */
const UNTITLED: Readonly<Record<string, string>> = {
  kpi_tiles: "these numbers",
  custom: "this chart",
};

/**
 * What a block's picture says above the block: its title, or its section's,
 * and the words of the filters and the period, so the file reads alone.
 */
function PictureHeader({
  title,
  words,
  entity,
}: {
  title: string | undefined;
  words: readonly string[];
  entity: ReactNode;
}) {
  return (
    <header
      data-picture-header
      className="not-content mb-3 flex flex-col gap-1"
    >
      {title !== undefined && title !== "" && (
        <p className="font-semibold text-ink">{title}</p>
      )}
      {(words.length > 0 || entity !== undefined) && (
        <p
          data-mb-sealed=""
          className="flex flex-wrap gap-x-4 gap-y-1 text-meta text-ink-secondary"
        >
          {entity !== undefined && <span data-picture-entity>{entity}</span>}
          {/* A short phrase, such as a period, stays whole on one line. The
              gap parts them: a sign between two could end a line alone. */}
          {words.map((word) => (
            <span
              key={word}
              className={word.length <= 48 ? "whitespace-nowrap" : ""}
            >
              {word}
            </span>
          ))}
        </p>
      )}
    </header>
  );
}

/** How many pixels of the widest thing in `frame` that scrolls sideways are out of sight. */
const scrolledAway = (frame: HTMLElement) =>
  Math.max(
    0,
    ...[...frame.querySelectorAll<HTMLElement>("*")]
      .filter((each) => /auto|scroll/u.test(getComputedStyle(each).overflowX))
      .map((each) => each.scrollWidth - each.clientWidth),
  );

/**
 * The element the renderer takes for a block's picture: the block at its own
 * width in a margin, so no rule of the page or the block has a say in either.
 * On a page on screen and in every other file, what it holds alone.
 */
function PictureFrame({
  title,
  children,
}: {
  title: string | undefined;
  children: ReactNode;
}) {
  const picture = useContext(PictureSheet);
  const [frame, setFrame] = useState<HTMLDivElement | null>(null);
  const [hidden, setHidden] = useState(0);
  // A picture does not scroll, so one of a table, a pivot or a statement with
  // more columns than fit is as wide as its columns.
  useEffect(() => {
    if (frame === null || !("ResizeObserver" in window)) return;
    let last = 0;
    const observer = new ResizeObserver(() => {
      const left = scrolledAway(frame);
      // As much out of sight as before: it does not follow the frame.
      if (left === last) return;
      last = left;
      setHidden((wider) => wider + left);
    });
    observer.observe(frame);
    return () => {
      observer.disconnect();
    };
  }, [frame]);
  if (picture === undefined) return children;
  return (
    <div
      ref={setFrame}
      data-picture-frame
      className="col-span-full"
      style={{ width: picture.width + hidden + 2 * PICTURE_MARGIN }}
    >
      <PictureHeader
        title={title}
        words={picture.words}
        entity={picture.entity}
      />
      {children}
    </div>
  );
}

/** Hears what each block of the page says of itself, by its place; undefined where no section is left out. */
const Say = createContext<BlockReports["say"] | undefined>(undefined);

/**
 * Whether a block says below it to which day its changes run (`ChangesUntil`):
 * a map, whose changes stand in its cards. Every other block says it beside
 * the change or over its column, and a trend's unfinished point shows none.
 */
const saysUntil = (name: string, inputs: Readonly<Record<string, unknown>>) =>
  name === "map" && inputs.draw === undefined && inputs.compare === true;

/** One block of a section: its component from the map, or a quiet panel for a block no issue has drawn yet. Every block is full width below 1024 px. */
function PageBlock({
  name,
  inputs,
  blocks,
  rowClassed = false,
  namedAbove,
  ...shared
}: Omit<BlockProps, "inputs" | "width"> & {
  name: string;
  inputs: unknown;
  blocks: Readonly<Record<string, Block>>;
  /** The row of tiles around the block carries its class. */
  rowClassed?: boolean;
  /** The name what stands round the block already shows, which it does not repeat. */
  namedAbove?: string;
}) {
  const Block =
    blocks[
      inputsOf(inputs).draw !== undefined && !KEEPS_ITS_FRAME.has(name)
        ? "custom"
        : name
    ];
  const blockInputs = useMemo(
    () =>
      name === "custom" || inputsOf(inputs).draw !== undefined
        ? { ...inputsOf(inputs), block: name }
        : inputsOf(inputs),
    [inputs, name],
  );
  const width = widthOf(inputs);
  const classed = rowClassed
    ? undefined
    : classNames(classList(inputsOf(inputs).class));
  const { place, filters, parameter } = shared;
  // A block has one day for all its numbers, its slowest source's.
  const blockFilters = useMemo(
    () => filtersOfBlock(name, inputsOf(inputs), filters),
    [name, inputs, filters],
  );
  const asked = useMemo(
    () => [blockFilters, parameter, inputs],
    [blockFilters, parameter, inputs],
  );
  const { hint, title, draw } = inputsOf(inputs);
  // A block's title is drawn here, with its (?), whatever draws the block.
  const heading =
    typeof title === "string" && title !== namedAbove ? title : undefined;
  const about =
    typeof title === "string"
      ? title
      : (UNTITLED[name] ?? `this ${readable(name).toLowerCase()}`);
  const inTools = heading === undefined && HINT_IN_TOOLS.has(name);
  const page = useContext(PageDefinition);
  const guide = page?.kind === "guide";
  const id =
    place === undefined
      ? undefined
      : `${String(place.section)}.${String(place.block)}`;
  const say = useContext(Say);
  const says = useMemo(
    () =>
      say === undefined || id === undefined
        ? undefined
        : (word: Says) => say(id, word),
    [say, id],
  );
  const controls = useContext(BlockControls);
  const control =
    controls === undefined || id === undefined ? null : controls(id, name);
  const sectionTitle = useContext(PictureSection);
  const content =
    Block === undefined ? (
      <p
        data-not-drawn
        className="rounded border border-dashed border-border p-3 text-ink-secondary"
      >
        The {readable(name)} block is not drawn yet.
      </p>
    ) : (
      <BlockBoundary asked={asked}>
        <BlockIdContext.Provider value={id}>
          <BlockSays.Provider value={says}>
            <ReportRenderer
              what={readable(name)}
              as={{ shape: shapeOf(name), inputs: blockInputs }}
            >
              <BlockCsv
                name={typeof title === "string" ? title : readable(name)}
                inputs={blockInputs}
                picture={
                  id !== undefined && picturable(page, name, inputs)
                    ? {
                        place: id,
                        name:
                          typeof title === "string" ? title : readable(name),
                      }
                    : undefined
                }
              >
                <ToolsHint.Provider
                  value={inTools ? { about, hint } : undefined}
                >
                  <BlockReachScope inputs={inputs}>
                    <Block
                      {...shared}
                      filters={blockFilters}
                      inputs={blockInputs}
                      width={width}
                    />
                    {saysUntil(name, inputsOf(inputs)) && (
                      <ChangesUntil filters={blockFilters} />
                    )}
                    {/* A guide without a filter bar reads its own 90 days. */}
                    {(!guide || shared.filtered === true) && (
                      <PlanUntil
                        name={name}
                        inputs={inputsOf(inputs)}
                        filters={blockFilters}
                      />
                    )}
                    {/* Beside a plan the line above says it. */}
                    {blockFilters.asked === undefined &&
                      !tableWaits(name, blockFilters) &&
                      missesChange(
                        name,
                        inputsOf(inputs),
                        blockFilters,
                        filters,
                      ) && (
                        <p
                          data-nothing-complete
                          className="text-meta text-ink-muted"
                        >
                          {NOTHING_COMPLETE}
                        </p>
                      )}
                  </BlockReachScope>
                </ToolsHint.Provider>
              </BlockCsv>
            </ReportRenderer>
          </BlockSays.Provider>
        </BlockIdContext.Provider>
      </BlockBoundary>
    );
  const drawn = (
    <div
      data-block={name}
      // An export that finds this block still loading names it by this id.
      data-block-id={id}
      data-width={width}
      data-drawing={draw === undefined ? undefined : ""}
      tabIndex={-1}
      data-statement-size={
        name === "statement"
          ? inputsOf(inputs).size === "letter"
            ? "letter"
            : "a4"
          : undefined
      }
      className={`min-w-0 col-span-1 ${SPAN[width]} ${guide ? guideBlockClass(name) : ""} ${control === null ? "" : "block-host"}${classed === undefined ? "" : ` ${classed}`}`}
    >
      {control}
      {heading === undefined ? (
        <>
          {!inTools && <BlockHint about={about} hint={hint} />}
          {content}
        </>
      ) : (
        <div className="block-titled">
          <Hinted about={heading} hint={hint} className="title-hinted">
            <h3 data-block-title>{heading}</h3>
          </Hinted>
          {content}
        </div>
      )}
    </div>
  );
  // A picture is named above the block only where the block does not name itself.
  return (
    <PictureFrame title={typeof title === "string" ? undefined : sectionTitle}>
      {drawn}
    </PictureFrame>
  );
}

/** The sections whose breakdowns the reader unfolded, so they stay so until the app is reloaded. */
const unfolded = new Set<string>();

function ReportSection({
  id,
  breakdowns,
  title,
  hint,
  anchor,
  dashboard,
  guide,
  interactive,
  left,
  held,
  className,
  children,
}: {
  /** The section among every page's, to keep what the reader unfolded. */
  id: string;
  /** Some of the section's tiles unfold, so it draws the one toggle for them. */
  breakdowns: boolean;
  title?: string;
  /** What the (?) beside the title opens. */
  hint?: string;
  /** The id a guide's "On this page" links to. */
  anchor?: string;
  /** On a page with a statement, a section whose blocks all read nothing takes no room and no number. */
  left?: boolean;
  /** Reads out of sight until the sections above it have answered; it keeps its width, so its charts measure right. */
  held?: boolean;
  /** The section's own class, from the page's file. */
  className?: string | undefined;
  dashboard: boolean;
  /** A guide reads as an article: its titles take the kit's heading style. */
  guide: boolean;
  interactive: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(true);
  const [shown, setShown] = useState(() => unfolded.has(id));
  const panel = useId();
  // Read, not only cached, as KpiTiles reads it: a titled section numbers
  // itself wherever it draws. An untitled one asks for nothing.
  const { data: brand } = useQuery({
    ...brandQuery,
    enabled: Boolean(title),
  });
  const numbered = brand?.components.section_titles.numbered === true;
  const collapsible = interactive && Boolean(title);
  // A guide's section title is the prose's H2, with an anchor "On this page" links to.
  if (guide)
    return (
      <section className={className}>
        {title && (
          <Hinted about={title} hint={hint} className="section-hinted">
            <h2 id={anchor ?? sectionAnchor(title)}>{title}</h2>
          </Hinted>
        )}
        <div className="report-section-blocks grid grid-cols-1 gap-(--density-gap) lg:grid-cols-6">
          {/* A guide's blocks each draw their own toggle; its picture draws none. */}
          <SectionBreakdowns value={interactive ? undefined : false}>
            {children}
          </SectionBreakdowns>
        </div>
      </section>
    );
  // The (?) stands after the heading and its toggle: opening it folds nothing.
  const heading = title && (
    <Hinted about={title} hint={hint} className="section-hinted">
      <h2
        className={
          dashboard
            ? "mb-section-title dashboard-section-title"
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
    </Hinted>
  );
  return (
    <section
      className={
        [
          dashboard && "dashboard-section",
          held && "invisible absolute inset-x-0 h-0 overflow-hidden",
          className,
        ]
          .filter(Boolean)
          .join(" ") || undefined
      }
      hidden={left}
      data-section-empty={left ? "" : undefined}
      data-section-held={held ? "" : undefined}
    >
      {breakdowns && interactive ? (
        <div className="report-section-head">
          {heading}
          {(open || !collapsible) && (
            <BreakdownToggle
              shown={shown}
              of={title}
              toggle={() => {
                if (shown) unfolded.delete(id);
                else unfolded.add(id);
                setShown(!shown);
              }}
            />
          )}
        </div>
      ) : (
        heading
      )}
      <div
        id={panel}
        className="report-section-blocks grid grid-cols-1 gap-(--density-gap) lg:grid-cols-6"
        hidden={collapsible && !open}
      >
        {/* A block that is not on the screen says nothing for the page. */}
        <BlocksShownContext.Provider
          value={!left && !held && (!collapsible || open)}
        >
          {/* An export or a picture of the page draws every tile folded. */}
          <SectionBreakdowns value={interactive && shown}>
            {children}
          </SectionBreakdowns>
        </BlocksShownContext.Provider>
      </div>
    </section>
  );
}

/** The page's header and sections. A page with a statement, exported as a PDF, is drawn as a printed document. */
export function PageContent(props: ComponentProps<typeof PageBody>) {
  const paper = printsAsDocument(props.page, props.exportFormat);
  return (
    <PrintMode value={paper ? "paper" : null}>
      <PdfLayout value={props.exportFormat === "pdf"}>
        <FileLayout
          value={props.exportFormat === "pdf" || props.exportFormat === "pptx"}
        >
          <PageBody {...props} />
        </FileLayout>
      </PdfLayout>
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
  top,
  waiting,
  exportFormat,
  only,
  pictureWidth,
  eyebrow,
  period,
  entity,
}: {
  page: Page;
  /** The live page's switcher beside its title; without it an entity page names its key. */
  entity?: ReactNode;
  /** A guide's section above its title: "Read the numbers", "Metrics Book", "Start guide". */
  eyebrow?: string;
  /** A business guide's values' period, on its meta line beside the minutes. */
  period?: string;
  /**
   * Draws only these blocks, by their place in the page's file
   * (`<section>.<block>`), as Present draws one step of the page.
   */
  only?: ReadonlySet<string>;
  /** The width of the one block of a picture, as its reader has it. */
  pictureWidth?: number;
  actions?: ReactNode;
  controls?: ReactNode;
  /** The family's tabs: the header then names the family, the lede stays the page's own. */
  tabs?: ReactNode;
  /**
   * A dashboard's parts on screen, drawn where its layout's rows put them, in
   * place of `actions`, `controls` and `tabs`.
   */
  top?: TopParts | undefined;
  /** Drawn in place of the sections while a filter the page needs is open. */
  waiting?: ReactNode;
  exportFormat?: ExportFormat;
  metricSearch?: BlockProps["metricSearch"];
  filters: PageFilters;
  theme: Theme;
  blocks: Readonly<Record<string, Block>>;
}) {
  const { parameter } = page;
  const print = usePrintMode();
  const names = page.value_names ?? {};
  const dimensionOf = (filter: string) =>
    page.filter_definitions?.find(({ name }) => name === filter)?.dimension ??
    filter;
  const dashboard =
    page.kind === "dashboard" &&
    top !== undefined &&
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
  // On screen the title already names the entity, the bar its dates and the
  // header its facts, so a statement would say it all again.
  const said =
    dashboard &&
    print === null &&
    previewIdentity === undefined &&
    parameter !== null;
  const sections = useMemo(
    () =>
      placedSections(page, exportFormat).flatMap((section): PlacedSection[] => {
        const blocks = section.blocks.filter(
          ({ block, index }) =>
            !(hideMemberBlocks && memberBlock(block)) &&
            !(said && saidAbove(page, block)) &&
            (only === undefined ||
              only.has(`${String(section.index)}.${String(index)}`)),
        );
        const left = said && blocks.length < section.blocks.length;
        return (hideMemberBlocks || left || only !== undefined) &&
          blocks.length === 0
          ? []
          : [{ ...section, blocks }];
      }),
    [hideMemberBlocks, page, exportFormat, only, said],
  );
  // A page with a statement is one entity's report, and many of its sections
  // fit only some entities: the empty ones are left out. Present draws a step
  // for each section, and a guide is read whole.
  const reports = useBlockReports(
    waiting === undefined &&
      (print !== null ||
        (exportFormat === undefined &&
          only === undefined &&
          !guide &&
          isStatement(page))),
  );
  const left = useSectionsLeft({
    sections,
    reports,
    narrowed: narrowedByFilter(page, filters),
    asked: JSON.stringify([parameter?.value, filters]),
    paper: print !== null,
  });
  const leftTitles = sections.flatMap(({ index, title: name }) =>
    left.empty.has(index) && name ? [name] : [],
  );
  // What a block's script may run: what the page offers this person, and never
  // an action on an app's operation, which a table's row alone presses, with a
  // key the person sees beside it.
  const actions = useMemo(() => {
    const runnable = new Set(
      (page.actions ?? [])
        .filter((action) => !("app" in action.target))
        .map((action) => action.name),
    );
    return [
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
    ].filter((name) => runnable.has(name));
  }, [sections, page.actions]);
  const hasNaming = sections.some((section) =>
    section.blocks.some(({ block }) => "naming" in block),
  );
  // A guide's meta line: what it is open for, its minutes and, on a business
  // guide, the period.
  const known = useEntityName(parameter, page.value_names ?? {});
  const meta = [
    known ?? parameter?.value,
    readingTime(page.reading_minutes),
    period,
  ].filter((part) => part !== null && part !== undefined && part !== "");
  const anchors = sectionAnchors(sections);
  // A file has no window to scroll and cannot unfold a list.
  const contents =
    guide && exportFormat === undefined && print === null
      ? sections.flatMap(({ title: heading, index }) =>
          heading
            ? [
                {
                  title: heading,
                  anchor: anchors.get(index) ?? sectionAnchor(heading),
                },
              ]
            : [],
        )
      : [];
  // Where the layout puts the parts, at the window's width. The block fills the
  // window on the live page alone: an export, Present and a preview have no
  // window to fill, draw it at its own height, and take the desktop's rows.
  const width = useLayoutWidth();
  const live =
    exportFormat === undefined &&
    print === null &&
    previewIdentity === undefined;
  const placed = placement(page.layout_definition, live ? width : "desktop");
  const fill = dashboard && placed.fills;
  // On screen the (?) beside the title opens with the subtitle. Paper, a slide
  // and a picture have nothing to open, so there it keeps its line.
  const folded = dashboard && print === null && previewIdentity === undefined;
  const shownBlocks = sections.flatMap(({ blocks }) =>
    blocks.map(({ block }) => block),
  );
  const dates =
    pageDates(shownBlocks, waiting || guide || !parameter ? undefined : page) ??
    // A guide's figures read their own period, as the caption under each says.
    (onlyGuidePeriod(shownBlocks, page.filters.length > 0)
      ? [guidePeriodWords(page.days)]
      : undefined);
  // The page's period and comparison, then its dimension filters and currency,
  // in the words of its filter chips. A block's picture says them above it.
  // Dates as the filter bar writes them: "1 Jan – 20 Dec 2026".
  // Only a file says them, so only a file asks for the brand's date words.
  const { data: brand } = useQuery({
    ...brandQuery,
    enabled: exportFormat !== undefined,
  });
  const dateWords = (start: string, end: string) =>
    periodText(start, end, brand?.locale ?? "en-GB", "short");
  const narrowed = [
    ...Object.entries(filters.dimensions)
      .filter(([, values]) => values.length > 0)
      .map(
        ([name, values]) =>
          `${sentence(name)}: ${values.map((value) => valueName(value, dimensionOf(name), names)).join(", ")}`,
      ),
  ];
  // A bridge and drivers read the whole metric, so a file of them alone names
  // no market or partner its numbers do not keep to.
  const whole = onlyExplained(shownBlocks);
  const filterWords = [
    ...(dates ?? [
      `${sentence(filters.period)}: ${dateWords(filters.range.start, filters.range.end)}`,
      // A file has no chip to ask why Month to date is last month.
      ...(filters.steppedBack === undefined
        ? []
        : [filters.steppedBack.replace(/\.$/u, "")]),
      filters.comparison === null
        ? filters.soFar === true
          ? NOTHING_COMPLETE
          : "No comparison"
        : `${sentence(filters.compare)}: ${dateWords(filters.comparison.start, filters.comparison.end)}`,
    ]),
    ...(whole ? wholeWords(filters, parameter) : narrowed),
    ...(filters.currency === null ? [] : [`Currency: ${filters.currency}`]),
  ];
  // What a narrow screen says of the period, where the chips drop their dates.
  const nothingYet = filters.soFar === true && filters.compare !== "none";
  const underTitle =
    filters.steppedBack === undefined || dates !== undefined
      ? nothingYet
        ? NOTHING_COMPLETE
        : undefined
      : `${filters.steppedBack}${nothingYet ? ` ${NOTHING_COMPLETE}.` : ""}`;
  const shellFilters = useContext(ShellFiltersContext);
  const periodChip = (page.filter_definitions ?? shellFilters ?? []).some(
    ({ name, kind }) => kind === "period" && page.filters.includes(name),
  );
  const picture =
    pictureWidth === undefined
      ? undefined
      : {
          words: filterWords,
          width: pictureWidth,
          // An entity page's picture says which entity, as its title does.
          entity:
            parameter === null || whole ? undefined : (
              <PictureEntity page={page} filters={filters} />
            ),
        };
  // What the layout says of the title, on the page on screen.
  const headTitle = dashboard && live ? placed.settings.title : undefined;
  // The layout's columns are the screen's: a file, Present and paper take the
  // sections in the page's own order.
  const presenting = useContext(Presenting);
  const columns =
    live && !presenting && placed.columns.length > 1 ? placed.columns : [];
  // One column is no box of its own: the sections' box is it.
  const single =
    live && placed.columns.length === 1 ? placed.columns[0] : undefined;
  const columnOf = (section: PlacedSection) => {
    const named = page.sections[section.index]?.in;
    return (columns.find(({ name }) => name === named) ?? columns[0])?.name;
  };
  // A page with sub pages names their family in its header.
  const tabbed =
    top === undefined ? tabs !== undefined : top.tabs !== undefined;
  const title = guide ? (
    <>
      {eyebrow !== undefined && (
        <p data-guide-eyebrow className="guide-eyebrow">
          {eyebrow}
        </p>
      )}
      <Hinted about={page.title} hint={page.hint}>
        <h1 className="page-title">{page.title}</h1>
      </Hinted>
      {page.subtitle !== "" && (
        <p className="page-note guide-lede">{page.subtitle}</p>
      )}
      {meta.length > 0 && (
        <p data-reading-time className="guide-meta">
          {meta.join(" · ")}
        </p>
      )}
      <OnThisPage entries={contents} folded />
    </>
  ) : (
    <TitlePart
      page={page}
      filters={filters}
      theme={theme}
      entity={entity}
      tabbed={tabbed}
      folded={folded}
      subtitleLine={headTitle?.subtitle === "line"}
      exportFormat={exportFormat}
      waiting={Boolean(waiting)}
    />
  );
  const drawSection = (section: PlacedSection) => (
    <PictureSection.Provider
      key={JSON.stringify([page.path, section.title, section.index])}
      value={section.title}
    >
      <ReportSection
        id={`${page.path} ${String(section.index)}`}
        breakdowns={section.blocks.some(({ block }) =>
          tilesBreakDown(inputsOf(block.kpi_tiles)),
        )}
        title={section.title}
        hint={section.hint}
        className={classNames(page.sections[section.index]?.class)}
        anchor={anchors.get(section.index)}
        left={left.empty.has(section.index)}
        held={left.held.has(section.index)}
        dashboard={dashboard}
        guide={guide}
        interactive={
          !guide &&
          (top !== undefined || controls !== undefined) &&
          exportFormat === undefined
        }
      >
        <TilesPerRow.Provider
          value={
            page.sections[section.index]?.tiles?.per_row ?? placed.tilesPerRow
          }
        >
          {sectionRows(section, dashboard).map((row) => {
            const rendered = row.blocks.map(({ name, inputs, index }) => (
              <PageBlock
                key={`${name}${String(index)}`}
                blocks={blocks}
                name={name}
                inputs={inputs}
                place={{
                  section: section.index,
                  block: index,
                }}
                metricSearch={metricSearch}
                areas={page.areas}
                recordTypes={page.record_types}
                hasNaming={hasNaming}
                filters={filters}
                filtered={page.filters.length > 0}
                parameter={parameter}
                theme={theme}
                actions={actions}
                rowClassed={row.classes !== undefined}
              />
            ));
            // A grid of one block's tiles is that block's
            // picture; tiles of several blocks are no one block.
            const [alone, ...others] = row.blocks;
            const gridPicture =
              alone !== undefined &&
              others.length === 0 &&
              picturable(page, alone.name, alone.inputs)
                ? {
                    place: `${String(section.index)}.${String(alone.index)}`,
                    name: section.title ?? "Numbers",
                  }
                : undefined;
            return row.metrics > 0 ? (
              // Tiles that share a grid share one download.
              <BlockCsv
                key={row.key}
                name={section.title ?? "Numbers"}
                inputs={NO_INPUTS}
                picture={gridPicture}
                className="col-span-full -mb-2"
              >
                <DashboardRow metrics={row.metrics} className={row.classes}>
                  {rendered}
                </DashboardRow>
              </BlockCsv>
            ) : (
              rendered
            );
          })}
        </TilesPerRow.Provider>
      </ReportSection>
    </PictureSection.Provider>
  );
  return (
    <CsvScope>
      <PageDefinition.Provider value={page}>
        <PictureSheet.Provider value={picture}>
          <Narrowed.Provider value={filters.input.filters.length > 0}>
            <HintsDrawn.Provider
              value={
                exportFormat === undefined &&
                print === null &&
                only === undefined
              }
            >
              <div
                className={guide ? "guide-reading" : "contents"}
                data-pdf={exportFormat === "pdf" ? "" : undefined}
                data-picture={picture === undefined ? undefined : ""}
                data-print={print === null ? undefined : ""}
              >
                {guide && <OnThisPage entries={contents} folded={false} />}
                <div
                  className={
                    guide ? "guide-main" : fill ? "fill-page" : "contents"
                  }
                >
                  <span hidden data-export-filters data-mb-sealed="">
                    {filterWords.join("; ")}
                  </span>
                  {dashboard ? (
                    <PageTop
                      placed={placed}
                      parts={top}
                      title={title}
                      // An entity's header carries its facts on a line of
                      // their own, so its tabs stand under it, unless the
                      // facts stand inline.
                      apart={
                        parameter !== null &&
                        placed.settings.title.facts !== "inline"
                      }
                      live={live}
                      note={
                        // The period chip says it with its dates, which it
                        // leaves out below 1280 px (.filter-dates). A page
                        // without one says it here at every width.
                        live &&
                        underTitle !== undefined && (
                          <p
                            data-nothing-yet
                            // No project class may restyle why the dates are these.
                            data-mb-sealed=""
                            className={`order-last col-span-full m-0 basis-full text-meta text-ink-muted${periodChip ? " xl:hidden" : ""}`}
                          >
                            {underTitle}
                          </p>
                        )
                      }
                    />
                  ) : (
                    // Only a dashboard's rows move; a guide keeps its own order.
                    <>
                      <header
                        className={
                          controls === undefined
                            ? "mb-(--density-gap)"
                            : guide
                              ? "mb-(--density-gap) flex min-w-0 flex-wrap items-start justify-between gap-2"
                              : "page-head"
                        }
                      >
                        <div
                          className={
                            guide
                              ? "min-w-0 grow basis-[min(100%,18rem)] [overflow-wrap:anywhere]"
                              : "page-head-title"
                          }
                          data-mb-part="title"
                        >
                          {title}
                        </div>
                        {headerActions}
                      </header>
                      {tabs}
                      {controls}
                    </>
                  )}
                  {waiting}
                  {waiting === undefined && selectedSections.length === 0 && (
                    <EmptyState title="This page has no sections">
                      Add a section to the page's file to show something here.
                    </EmptyState>
                  )}
                  {waiting === undefined && sections.length > 0 && (
                    <EntityApplies
                      page={page}
                      filters={filters}
                      exported={
                        exportFormat === "pdf" || exportFormat === "pptx"
                      }
                    >
                      <PageFailureNotices>
                        <div
                          data-mb-part="sections"
                          data-mb-column={single?.name}
                          className={[
                            guide
                              ? "block-stack prose flex flex-col"
                              : `block-stack flex flex-col ${reports === null ? "" : "relative"}`,
                            classNames(single?.class),
                            live && classNames(placed.settings.sections.class),
                          ]
                            .filter(Boolean)
                            .join(" ")}
                        >
                          <Say.Provider value={reports?.say}>
                            {columns.length === 0 ? (
                              sections.map(drawSection)
                            ) : (
                              <SectionColumns
                                columns={columns}
                                stack={placed.stack}
                                beside={width === "desktop"}
                              >
                                {(column) =>
                                  sections
                                    .filter(
                                      (section) =>
                                        columnOf(section) === column.name,
                                    )
                                    .map(drawSection)
                                }
                              </SectionColumns>
                            )}
                            {/* One line in one place: that sections are still read, then which had nothing. The PDF names none. */}
                            {left.reading &&
                            (left.held.size > 0 || leftTitles.length > 0) ? (
                              <Loading what="the rest of the report" />
                            ) : (
                              leftTitles.length > 0 &&
                              print === null && (
                                <p
                                  data-sections-empty
                                  className="border-t border-border pt-4 text-ink-secondary"
                                >
                                  <strong className="font-semibold">
                                    Nothing in this period:
                                  </strong>{" "}
                                  {leftTitles.join(", ")}
                                </p>
                              )
                            )}
                          </Say.Provider>
                        </div>
                      </PageFailureNotices>
                    </EntityApplies>
                  )}
                </div>
              </div>
            </HintsDrawn.Provider>
          </Narrowed.Provider>
        </PictureSheet.Provider>
      </PageDefinition.Provider>
    </CsvScope>
  );
}

/**
 * "On this page": a guide's section titles, as the docs list them. From
 * 64rem of the Guides sheet it stands right of the text, the section in view
 * lit; below, a folded bar under the lede.
 */
function OnThisPage({
  entries,
  folded,
}: {
  entries: readonly { title: string; anchor: string }[];
  folded: boolean;
}) {
  const shown = entries.length < 2 ? [] : entries;
  const lit = useSectionInView(
    folded ? [] : shown.map((entry) => entry.anchor),
  );
  if (shown.length === 0) return null;
  const list = (
    <ul>
      {shown.map((entry) => (
        <li key={entry.anchor}>
          <a
            href={`#${entry.anchor}`}
            aria-current={lit === entry.anchor ? "location" : undefined}
          >
            {entry.title}
          </a>
        </li>
      ))}
    </ul>
  );
  return folded ? (
    <details data-on-this-page="folded" className="guide-toc-folded">
      <summary>On this page</summary>
      {list}
    </details>
  ) : (
    <nav
      data-on-this-page="side"
      aria-label="On this page"
      className="guide-toc"
    >
      <p className="guide-toc-title">On this page</p>
      {list}
    </nav>
  );
}

const NO_CHOICES: BlockChoices = { chosen: {} };

/**
 * One block of a page on its own, at its place on the page as the reader
 * sees it, as a block in a person's space draws it
 * (docs/specs/2026-12-10-your-space.md, Y2). Its data comes from the page
 * read in PageReadContext, which reads this block alone. A place the page no
 * longer has draws nothing.
 *
 * `choices` is the step or split its block is drawn at: never the address's, which names
 * another page's charts.
 */
export function PinnedBlock({
  page,
  place,
  filters,
  theme,
  blocks,
  choices = NO_CHOICES,
  namedAbove,
}: {
  page: Page;
  place: string;
  filters: PageFilters;
  theme: Theme;
  blocks: Readonly<Record<string, Block>>;
  choices?: BlockChoices;
  /** The name its card already shows, so the block's title is not drawn twice. */
  namedAbove?: string;
}) {
  const [section = -1, index = -1] = place.split(".").map(Number);
  const block = page.sections[section]?.blocks[index];
  const entry =
    block === undefined ? undefined : Object.entries<unknown>(block)[0];
  if (entry === undefined) return null;
  const [name, inputs] = entry;
  return (
    // A block shown away from its page, in a space or a map's place, offers
    // no picture: the export names a block of the page on screen.
    <PictureScope.Provider value={undefined}>
      <PageDefinition.Provider value={page}>
        <BlockChoicesContext.Provider value={choices}>
          <div className="grid grid-cols-1">
            <PageBlock
              blocks={blocks}
              name={name}
              inputs={inputs}
              namedAbove={namedAbove}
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
        </BlockChoicesContext.Provider>
      </PageDefinition.Provider>
    </PictureScope.Provider>
  );
}
