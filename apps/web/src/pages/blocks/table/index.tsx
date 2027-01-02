import { PictureChoice } from "../block-image";
import { csvWithNotes } from "../csv";
import { FittedTable } from "../column-parts";
import { DownloadCsv, DownloadText } from "../download-csv";
import { NoValue } from "../no-value";
import { Select } from "../../../shell/page";
import { useQueries, useQuery } from "@tanstack/react-query";
import { TriangleAlert } from "lucide-react";
import { Link, useRouter } from "@tanstack/react-router";
import {
  Fragment,
  useCallback,
  useContext,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  formatResultCell,
  formatStatus,
  formatValue,
  isDecimal,
  valueDescription,
  valueMatches,
  valueTone,
} from "@metrics-book/charts";
import {
  figureMetric,
  numberKind,
  orderTableRows,
  partNames,
  qualifiedField,
  tableDatesText,
  tableLabel,
  TableJoinError,
  tableRecordKey,
  tableSortColumn,
  tableSortName,
  tableText as text,
  tableTotalLabel,
  tableWaiting,
  tableWithout,
  pivotHeading as label,
  type PartRefusal,
  type TableColumn,
} from "@metrics-book/charts/page-queries";
import {
  firstParts,
  openRowsOf,
  partsKey,
  partsText,
  rowIsOpen,
  tableBreakdown,
  tablePartsNotes,
  type PartsGap,
  type PartsNote,
} from "@metrics-book/charts/table-breakdown";
import { brandQuery } from "../../../shell/brand";
import { MASKED_VALUE, maskedValueTitle } from "../../../shell/policy-tags";
import { LiveSideContext } from "../live-side";
import { LIVE_KEYS } from "./live-data";
import {
  DataNote,
  DataParts,
  DataRow,
  DataTable,
  type Column,
} from "../../../shell/data-table";
import { Explained } from "../../../shell/explained";
import { LINK_CARD_TARGET } from "../../../shell/link-card";
import { Loading, useSays } from "../../../shell/states";
import { StatusChip } from "../../../shell/status-chip";
import { readable, shownName } from "../../../shell/text";
import { RowsNumber } from "../../../rows/number";
import {
  pageTarget,
  type RowsFilter,
  type RowsTarget,
} from "../../../rows/open";
import { directionOfTags, figureAbout } from "../data";
import { ChosenRead } from "../chosen-read";
import { accountQueryReference } from "../../../api/account-reference";
import { otherPageSearch, pagesSearch } from "../../../url-state";
import { linkedPage } from "../../entity";
import { BlockToolsHint } from "../../hint";
import {
  BlockReach,
  reachLine,
  ReachMark,
  useReach,
  useReachClaim,
} from "../../reach";
import { gridValue } from "../../../charts/compact-value";
import { Figure, RowPage, type RowTarget } from "../figure";
import { LargeBlock, LargeViewButton, useLargeView } from "../large-view";
import { BlockEmpty, BlockFailure } from "../state";
import { inputsOf, type BlockProps } from "../types";
import { useBlockAddress } from "../../block-address";
import {
  BlockChoicesContext,
  useBlockViews,
  useChosenRead,
  usePicturedViews,
  useTableSplit,
} from "../../block-choices";
import { plansWait, withTableSplit } from "../../filters";
import { changeUntil } from "../../ends-apart";
import { against, Change } from "./change";
import { dateWords } from "../../../shell/dates";
import { ActionDrawer } from "../records/action-drawer";
import { fillFormats, rowFill } from "./row-fill";
import {
  ACTION_WORDS,
  type BlockAction,
  StartButton,
  useStartActions,
} from "../records/start-actions";
import { PhoneActions } from "../block-menu";
import { useLayoutWidth } from "../../layout/width";
import { useSendWatch } from "./send-watch";
import {
  type Action,
  recordsQuery,
  recordText,
  usePageDefinition,
} from "../records/data";
import {
  ANONYMOUS_TABLE_ROWS,
  columnsOf,
  partFilters,
  partsFailure,
  maskedColumns,
  tableBreakdownQuery,
  tableCsv,
  tableQuery,
  type TableRow,
  rowFilters,
} from "./data";
import { countColumns, NO_COUNTS, withZeroCounts } from "./counts";
import { isStatement } from "../../empty-sections";
import { usePageLabelOf } from "../../value-label";
import { usePageNameOf, usePageValueNames } from "../../value-names";
import {
  choiceRefusal,
  CHOOSING_LISTENS,
  drawingScript,
  namesListening,
  offersChoice,
  offeredValue,
  scriptWithheld,
  type Offered,
} from "../drawn-marks";
import { DrawnTable } from "./drawn";
import {
  RowFilterButton,
  rowFilterValue,
  useDimensionFilter,
  useRowFilter,
} from "./row-filter";
import {
  found,
  rowsNumbers,
  useRowMenu,
  useRowMenuDrawn,
  type RowsOffers,
} from "./row-menu";
import { describeChange } from "../custom/metric-figures";
import { useMeanings } from "../../meanings";
import { PreviewIdentity } from "../../preview-context";
import { partSource, useBlockRead } from "../../page-read";
import {
  isEmptyValue,
  isZero,
  usePdfLayout,
  usePrintMode,
} from "../../print-mode";
import {
  usePageDrawnMetrics,
  usePageMetricDescriptors,
  usePageMetrics,
  usePageViewer,
  type SignedInPageViewer,
} from "../../viewer";
import { drawnRefsOf } from "@metrics-book/charts/drawn-refs";
import { figuresOfDrawn } from "../custom/metric-figures";
import { BlockSkeleton } from "../skeleton";

/** A metric value the number formats can draw: a number, or decimal text. */
const numeric = (value: unknown): value is number | `${number}` =>
  (typeof value === "number" && Number.isFinite(value)) ||
  (typeof value === "string" && isDecimal(value));
/** A withheld column's title, in the words of a masked value that shows nothing. */
const withheldTitle = (error: PartRefusal | undefined) =>
  error?.value === undefined
    ? (error?.message ?? "")
    : maskedValueTitle([{ tag: String(error.value), mask: "deny" }]);
/** A line under an open row: one of its parts, or what to know of them. */
type PartLine =
  | { part: TableRow; id: string; name: string; label?: ReactNode }
  | {
      note: string;
      kind: PartsNote["kind"] | "gap" | "more" | "state";
      /** The columns the note names, where it names some. */
      columns?: readonly string[] | null;
    };
/**
 * The longest address the open rows may make, in characters as it is sent. The
 * api refuses one over 2,048, its own origin included.
 */
const OPEN_ADDRESS = 1800;
/** The longest text a cell holds on one line where the block is narrow, in characters. */
const SHORT_TEXT = 40;
/** The choices a drawing holds that does not listen. */
const NOTHING = {};
/** A drawing that runs and is not shown: it may still say that it listens. */
const UNSEEN = "invisible h-0 overflow-hidden";
/**
 * A table at the split its reader chose. The page's own read holds the split
 * that stood when it started; one chosen later is read by the table alone.
 */
export default function Table(given: BlockProps) {
  // Each column has its own mark; a drawn table's stands in its row of controls.
  useReachClaim();
  const split = useTableSplit(given.inputs, given.place);
  const read = useChosenRead(split.at, text(split.inputs.rows), (asked) =>
    text(withTableSplit(given.inputs, asked).rows),
  );
  // Here, above every state the table can stand in, so none drops a send.
  const sends = useSendWatch();
  const pictured = usePicturedViews("table") !== undefined;
  const definition = usePageDefinition();
  const starts = useStartActions({
    names: pictured ? undefined : given.inputs.actions,
    actions: definition?.actions,
    scope: JSON.stringify([definition?.path, given.parameter?.value]),
  });
  return (
    <ChosenRead {...read}>
      <SplitTable
        {...given}
        inputs={split.inputs}
        splits={split.splits}
        choose={split.choose}
        onSent={sends.watch}
        starts={starts.starts}
      />
      {sends.watched}
      {starts.panel}
    </ChosenRead>
  );
}

/** On a phone what stands over the rows is one line, however many actions there are. */
const PHONE_ROW = "flex w-full min-w-0 items-center justify-end gap-2";

function SplitTable({
  splits,
  choose,
  onSent,
  starts,
  ...asked
}: BlockProps &
  Pick<ReturnType<typeof useTableSplit>, "splits" | "choose"> & {
    onSent: (sendId: string) => void;
    /** What starts from nothing, at the right over the rows. */
    starts: readonly BlockAction[];
  }) {
  const { parameter, place } = asked;
  // A script that listens (mb.onData) keeps the table's controls and notes
  // around its drawing. One that does not gets what a drawing had before them:
  // its answer as it was read, and nothing said around it but the download, the
  // page's own hint and the large view. Only its frame says which it is, and not back again.
  const script = drawingScript(asked.inputs);
  const [heard, setHeard] = useState<{ script: string; listens: boolean }>();
  const onListening = useCallback(
    (listens: boolean) => {
      if (script === undefined) return;
      setHeard((before) =>
        before?.script === script && (before.listens || !listens)
          ? before
          : { script, listens },
      );
    },
    [script],
  );
  const silent = heard?.script === script && heard?.listens === false;
  const listens = heard?.script === script && heard?.listens === true;
  // What the script is started with is a guess from its text, put right where
  // it turns out to listen after all, or not to.
  const named = script !== undefined && namesListening(script);
  const told = listens || (named && !silent);
  const plain = script !== undefined && !told;
  /** Whether the table's own controls and notes stand here. */
  const around = script === undefined || listens;
  const page = usePageDefinition();
  const viewer = usePageViewer(true);
  const descriptors = usePageMetricDescriptors(viewer);
  const metrics = usePageMetrics(viewer);
  const drawnMetrics = usePageDrawnMetrics();
  const meanings = useMeanings(viewer, true);
  const privateViewer =
    viewer == null || viewer === "anonymous" ? null : viewer;
  // A page drawn as a printed document: the table prints as a table, whole and in order.
  const print = usePrintMode();
  const preview = useContext(PreviewIdentity);
  // `screen: collapsed` keeps the table behind a button on screen only.
  const [viewing, setViewing] = useState(false);
  const panel = useId();
  const staticGrouped = preview !== undefined && splits.length > 0;
  const pdf = usePdfLayout();
  const person = useQuery({ ...accountQueryReference, enabled: false });
  const brand = useQuery(brandQuery);
  const { useRowOpen, useAppPress, useLiveColumns } =
    useContext(LiveSideContext);
  const rowOpen = useRowOpen(asked.inputs["open"]);
  const appPress = useAppPress(page?.actions ?? []);
  const recordKey = tableRecordKey(
    asked.inputs,
    page?.record_types,
    privateViewer === null,
  );
  const read = useBlockRead();
  const askedQuery = tableQuery(
    asked.inputs,
    asked.filters,
    parameter,
    recordKey,
    viewer ?? undefined,
    descriptors,
    partSource(read ?? undefined, partNames.table),
  );
  const live = useQuery(
    viewer == null || read === null
      ? { ...askedQuery, enabled: false }
      : askedQuery,
  );
  // While another filter or split is read, one that listens keeps the last answer whole,
  // with the inputs and filters it was read under, marked as the old one: only
  // for the same reader, page and entity, and only one that has rows.
  const reader = JSON.stringify([viewer, page?.path, place, parameter]);
  const lastRead = useRef<{
    reader: string;
    inputs: BlockProps["inputs"];
    filters: BlockProps["filters"];
    query: typeof askedQuery;
    data: NonNullable<typeof live.data>;
  }>(undefined);
  if (live.data !== undefined)
    lastRead.current = {
      reader,
      inputs: asked.inputs,
      filters: asked.filters,
      query: askedQuery,
      data: live.data,
    };
  const stale =
    told &&
    live.data === undefined &&
    live.error === null &&
    lastRead.current?.reader === reader &&
    lastRead.current.data.rows.length > 0
      ? lastRead.current
      : undefined;
  const { inputs, filters } = stale ?? asked;
  const query = stale?.query ?? askedQuery;
  const answer =
    stale === undefined
      ? live
      : { ...live, data: stale.data, isPlaceholderData: true };
  const declared = columnsOf(inputs, filters.comparison !== null).filter(
    (column) => privateViewer !== null || column.kind !== "record",
  );
  const [search, setSearch] = useBlockAddress();
  const router = useRouter();
  // Each table keeps its search, sort and page under its own place on the
  // page, so two tables with the same rows never share them.
  const prefix =
    place === undefined
      ? `table.${String(inputs.rows)}.`
      : `table.${String(place.section)}.${String(place.block)}.`;
  // A picture has no address: it draws the table as its reader had it.
  const pictured = usePicturedViews("table");
  const state =
    pictured === undefined
      ? inputsOf(search)
      : Object.fromEntries(
          Object.entries(pictured).map(([view, value]) => [
            `${prefix}${view}`,
            value,
          ]),
        );
  const term = text(state[`${prefix}search`]);
  const segment = text(state[`${prefix}segment`]);
  const shownLabel = tableLabel(inputs);
  const nameOf = usePageNameOf();
  const labelOf = usePageLabelOf();
  const reach = useReach();
  const valueNames = usePageValueNames();
  const filterRow = useRowFilter(inputs.filter, filters);
  const narrowRow = useDimensionFilter(inputs.rows, filters);
  const fieldOf = (name: string) => qualifiedField(inputs.rows, name);
  // The first column shows the label when there is one, and sorts by it; a
  // declared sort on the rows key still orders by the key.
  const sortName = (column: (typeof declared)[number], index: number) =>
    index === 0 && shownLabel !== undefined
      ? shownLabel
      : tableSortName(column);
  // A column's heading: the page's own words when it gives them (the page's
  // answer puts a metric's short name there too), else a metric's label as a
  // tile reads it, else the name in words. Display only: sorting, CSV and the
  // catalog keep the name.
  const until = brand.data && changeUntil(filters, brand.data.locale);
  const versus = `${against(filters.compare)}${until === undefined ? "" : `, ${until}`}`;
  const heading = (
    column: (typeof declared)[number],
    index: number,
  ): string => {
    if (column.change !== undefined)
      return `${heading(column.change.of, index)} ${versus}`;
    if (column.label !== undefined) return column.label;
    if (column.kind !== "metric") {
      // The dimension's own label, as the governed model gives it, then the
      // field's name in words.
      const shown = sortName(column, index);
      return meanings.label(fieldOf(shown)) ?? label(shown);
    }
    const metric = figureMetric(column.name);
    const governed = descriptors?.[`${column.dataset ?? ""}.${metric}`]?.label;
    return shownName({ label: governed ?? null }, metric);
  };
  // Explain the change threshold or the metric behind a display label.
  const about = (column: TableColumn) => {
    if (column.change?.min !== undefined)
      return `A percentage shows where the comparison period has at least ${column.change.min.toLocaleString()}.`;
    if (column.kind !== "metric" || column.label === undefined)
      return undefined;
    const metric = figureMetric(column.name);
    return figureAbout(
      descriptors?.[`${column.dataset ?? ""}.${metric}`]?.label ??
        readable(metric),
      column,
      nameOf,
    );
  };
  // The box says the full name itself, so it adds only what limits the figure.
  const limit = (column: TableColumn) =>
    column.kind === "metric" && column.where !== undefined
      ? about(column)
      : undefined;
  // The box gives the governed name, never the page's own heading, and the
  // first column explains the field it shows.
  const meaningOf = (column: TableColumn, index: number) => {
    const shown =
      index === 0 && shownLabel !== undefined ? shownLabel : column.name;
    return column.kind === "metric"
      ? meanings.metric(
          column.dataset,
          figureMetric(column.name),
          readable(figureMetric(column.name)),
        )
      : column.kind === "dimension"
        ? meanings.dimension(fieldOf(shown), label(shown))
        : undefined;
  };
  // A column withheld from this reader has no value to sort by.
  const withheld = (column: TableColumn | undefined) => {
    const metric = column?.change?.of ?? column;
    return answer.data?.withheld?.find(
      ({ dataset, name }) =>
        name === metric?.name &&
        (metric.dataset ?? answer.data.dataset) === dataset,
    )?.error;
  };
  const orderable = declared.filter((column) => withheld(column) === undefined);
  const sortable = declared.flatMap((column, index) =>
    withheld(column) !== undefined ? [] : [sortName(column, index)],
  );
  const requested = text(state[`${prefix}sort`]);
  const requestedSort =
    sortable.includes(requested) || requested === inputs.rows ? requested : "";
  const firstMetric = orderable.find((column) => column.kind === "metric");
  const declaredSort =
    typeof inputs.sort === "string" &&
    (sortable.includes(inputs.sort) || inputs.sort === inputs.rows)
      ? inputs.sort
      : "";
  const sort =
    requestedSort ||
    declaredSort ||
    // Printed with no sort of its own, a table keeps its rows in their own
    // order, the dates first to last, not the biggest metric first.
    (print === null && firstMetric !== undefined
      ? tableSortName(firstMetric)
      : undefined) ||
    text(inputs.rows);
  const sortColumn = tableSortColumn(declared, sort);
  const sortsMetric =
    sortColumn?.kind === "metric" || sortColumn?.kind === "change";
  const descending =
    (requested === "" || requestedSort !== "") &&
    state[`${prefix}direction`] !== undefined
      ? state[`${prefix}direction`] === "desc"
      : requestedSort !== ""
        ? false
        : declaredSort !== ""
          ? inputs.direction === undefined
            ? sortsMetric
            : inputs.direction === "desc"
          : print === null;
  const pageNumber = Math.max(0, Number(state[`${prefix}page`] ?? 0));
  type Values = Readonly<Record<string, string | string[] | undefined>>;
  const searchWith = (previous: object, values: Values) =>
    pagesSearch({
      ...previous,
      ...Object.fromEntries(
        Object.entries(values).map(([key, value]) => [
          `${prefix}${key}`,
          // An emptied search or sort leaves the address.
          value === "" ? undefined : value,
        ]),
      ),
    });
  const set = (values: Values) => {
    setSearch((previous) => searchWith(previous, values));
  };
  // A table keeps its height while another split loads, so the page under the
  // reader does not jump.
  const box = useRef<HTMLDivElement>(null);
  const [held, setHeld] = useState<number>();
  const pickSplit = (rows: string) => {
    if (rows === asked.inputs.rows || choose === undefined) return;
    setHeld(box.current?.offsetHeight);
    setBlankToggled(false);
    // A search and a page are of these rows, and so is a sort by the column
    // that names them; one by a number carries over.
    choose(rows, [
      `${prefix}search`,
      `${prefix}segment`,
      `${prefix}page`,
      `${prefix}open`,
      `${prefix}openall`,
      `${prefix}closed`,
      ...(sortColumn === undefined || sortColumn.kind === "dimension"
        ? [`${prefix}sort`, `${prefix}direction`]
        : []),
    ]);
  };
  const buttons =
    splits.length > 1 && choose !== undefined ? (
      <div className="min-w-0 max-w-full">
        <div
          role="group"
          aria-label="Show by"
          data-table-splits
          className="mb-segmented flex-wrap"
        >
          {splits.map(({ rows, button }) => {
            const name = button ?? label(rows);
            return (
              <button
                key={rows}
                type="button"
                aria-pressed={rows === asked.inputs.rows}
                onClick={() => {
                  pickSplit(rows);
                }}
              >
                <Explained meaning={meanings.dimension(rows, name)}>
                  {name}
                </Explained>
              </button>
            );
          })}
        </div>
      </div>
    ) : null;
  const phone = useLayoutWidth() === "phone";
  const startButtons = starts.map((action) => (
    <StartButton key={action.name} action={action} />
  ));
  /** The table's place while it has no rows to show, its buttons in reach. */
  const without = (state: ReactNode, height?: number, reach = around) => (
    <LargeBlock {...frame}>
      {(whole) =>
        (buttons === null || !reach) && (whole || starts.length === 0) ? (
          <>
            {state}
            {liveColumns.left}
          </>
        ) : (
          <div className="space-y-3" style={{ minHeight: height }}>
            <div
              data-table-toolbar={!whole || undefined}
              className="flex flex-wrap items-center gap-3"
            >
              {reach && buttons}
              {!whole && starts.length > 0 && (
                <div
                  className={
                    phone
                      ? PHONE_ROW
                      : "ml-auto flex min-w-0 flex-wrap justify-end gap-2"
                  }
                >
                  {phone ? <PhoneActions actions={starts} /> : startButtons}
                </div>
              )}
            </div>
            {state}
            {liveColumns.left}
          </div>
        )
      }
    </LargeBlock>
  );
  const large = useLargeView();
  const [away, setAway] = useState<readonly number[]>([]);
  const [action, setAction] = useState<{
    definition: Action;
    key: string;
    viewer: SignedInPageViewer;
    appVersion?: string;
    /** What the panel's fields start with from the row, taken at the press. */
    filled: Readonly<Record<string, string>>;
    filledFormats: Readonly<Record<string, string>>;
  } | null>(null);
  const segments = inputsOf(inputs.segments);
  const mine = (row: TableRow) => {
    const value = text(row[text(segments.mine)]);
    return (
      value !== "" &&
      (value === person.data?.name || value === person.data?.email)
    );
  };
  const choices = [
    { value: "", title: "All", matches: () => true },
    ...Object.entries(segments).flatMap(([dimension, values]) =>
      Array.isArray(values)
        ? values.map((value: unknown) => ({
            value: `${dimension}:${text(value)}`,
            title: nameOf(text(value), fieldOf(dimension)),
            matches: (row: TableRow) =>
              text(row[dimension]) !== "" &&
              text(row[dimension]) === text(value),
          }))
        : [],
    ),
    ...(privateViewer !== null && typeof segments.mine === "string"
      ? [{ value: "mine", title: "Mine", matches: mine }]
      : []),
  ];
  const chosenSegment = choices.find(({ value }) => value === segment);
  // What of the address the table follows; a sort it does not have is no choice.
  const followsSort = requested === "" || requestedSort !== "";
  useBlockViews("table", {
    sort: requestedSort || undefined,
    direction:
      followsSort && state[`${prefix}direction`] !== undefined
        ? descending
          ? "desc"
          : "asc"
        : undefined,
    page: pageNumber >= 1 ? String(Math.floor(pageNumber)) : undefined,
    segment: chosenSegment === undefined ? undefined : segment || undefined,
    search: (inputs.search === true && term) || undefined,
  });
  const readRows = answer.data?.rows ?? [];
  // A statement's table reads a missing count beside another count as 0. A
  // script that does not listen gets its answer as it was read.
  const counts =
    page !== undefined && isStatement(page) && !plain
      ? countColumns(
          declared,
          answer.data?.tags,
          (column) => withheld(column) !== undefined,
        )
      : NO_COUNTS;
  const rows =
    counts.filled.length === 0
      ? readRows
      : readRows.map((row) => withZeroCounts(row, counts));
  // A date column reads as a date, and the row field's as months where its groups
  // are months (see `dateWords`); the rows keep the stored value.
  const dateColumns = new Map<string, ReturnType<typeof dateWords>>();
  const datesOf = (name: string) => {
    if (!dateColumns.has(name))
      dateColumns.set(
        name,
        answer.data?.types[name] === "date"
          ? dateWords(
              rows.map((row) => row[name]),
              {
                groups: name === answer.data.key,
              },
            )
          : null,
      );
    return dateColumns.get(name) ?? null;
  };
  const key = answer.data?.key ?? text(inputs.rows);
  // Open rows stand in the address by their key, or in an export's filters. One
  // without a key to write opens too, on this screen alone.
  const breakdown = tableBreakdown(inputs);
  const { openRows } = useContext(BlockChoicesContext);
  const foldId = useId();
  const [blankToggled, setBlankToggled] = useState(false);
  const opened = openRowsOf(prefix, openRows ?? state);
  const allOpen = opened.all;
  // The rows a reader toggled: opened one by one, or closed after "Open all".
  const toggled = allOpen ? "closed" : "open";
  const isOpen = (row: TableRow) => {
    const name = text(row[key]);
    return name === "" ? blankToggled !== allOpen : rowIsOpen(opened, name);
  };
  const partsQuery = tableBreakdownQuery(
    query,
    answer.data,
    inputs,
    filters,
    parameter,
    viewer ?? undefined,
  );
  const folded = useQuery(
    breakdown === undefined || answer.isPlaceholderData || !rows.some(isOpen)
      ? { ...partsQuery, enabled: false }
      : partsQuery,
  );
  const rowMenu = useRowMenu({
    on: useRowMenuDrawn(inputs.menu) && pictured === undefined,
    dataset: answer.data?.behind?.dataset,
    // Whether a script draws the parts of a row nobody can tell, so the sheet
    // splits a drawn table by its own breakdown.
    own: script === undefined ? undefined : breakdown?.by,
    grouped: [
      text(inputs.rows),
      breakdown?.by,
      parameter?.dimension,
      ...(answer.data?.behind?.groups ?? []),
    ],
    filters,
    sheet: { parameter, theme: asked.theme },
  });
  // The columns that hold a value in some row. A zero is a value, except on
  // paper where its column asks to be left out, and a column withheld from this
  // reader stays marked, as it shows.
  const valued = declared.filter(
    (column, index) =>
      index === 0 ||
      column.kind === "record" ||
      withheld(column) !== undefined ||
      readRows.some(
        (row) =>
          !isEmptyValue(row[column.name]) &&
          !(
            print !== null &&
            column.hideWhenAllZero === true &&
            isZero(row[column.name])
          ),
      ),
  );
  // A printed table leaves out the other columns.
  const printed = print === null ? declared : valued;
  // The table has nothing to show: no rows, or rows with no value beside their
  // key. A withheld column may have had rows, and a script that does not listen
  // has its own words for none. Paper leaves such a table out. The screen names
  // its section as empty "in this period", so there it stays where it leaves the
  // period alone, or where the split it opens on may have rows.
  const datesText = tableDatesText(inputs);
  const fields = Object.values(answer.data?.behind?.dates ?? {});
  /** Whether the page's period leaves the rows alone: none of its datasets has a date, or the table says so. */
  const undated =
    datesText !== undefined ||
    (fields.length > 0 && fields.every((date) => date === null));
  const nothing =
    !plain &&
    answer.data !== undefined &&
    (readRows.length === 0
      ? answer.data.withheld === undefined
      : declared.length > 1 &&
        valued.length === 1 &&
        // A plan that waits for a complete day leaves its rows standing.
        !(filters.planned ?? []).some((metric) =>
          plansWait(filters, metric),
        )) &&
    (print !== null ||
      (!undated && (splits.length < 2 || inputs.rows === splits[0]?.rows)));
  const matches = (row: TableRow, column: string) =>
    valueMatches(
      term,
      text(row[column]),
      nameOf(text(row[column]), fieldOf(column)),
    );
  const searched = rows.filter(
    (row) =>
      declared.some(
        (column) => column.kind === "dimension" && matches(row, column.name),
      ) ||
      (shownLabel !== undefined && matches(row, shownLabel)),
  );
  const selected = searched.filter(
    (row) => chosenSegment?.matches(row) ?? true,
  );
  // Sorted by its first column's field, a table follows the project's order of
  // that field's values.
  const order =
    sort === inputs.rows || sort === shownLabel
      ? valueNames[fieldOf(sort)]?.order
      : undefined;
  const ordered = (list: TableRow[], value: (row: TableRow) => unknown) =>
    orderTableRows(list, value, {
      key,
      descending,
      order,
    });
  const sorted = ordered(selected, (row) => row[sortColumn?.name ?? sort]);
  const size = typeof inputs.page_size === "number" ? inputs.page_size : 50;
  const last = Math.max(0, Math.ceil(sorted.length / size) - 1);
  const current = Math.min(pageNumber, last);
  const rowCount =
    selected.length === 1 ? "1 row" : `${String(selected.length)} rows`;
  const pageCount = `Page ${String(current + 1)} of ${String(last + 1)} · ${rowCount}`;
  const offset = current * size;
  const pageRows = sorted.slice(offset, offset + size);
  // A drawing reads every row, so it reads every row's records.
  const keys = (
    plain
      ? rows
      : sort.startsWith("record:") || print !== null || script !== undefined
        ? selected
        : pageRows
  ).map((row) => text(row[key]));
  const recordColumns = declared.filter((column) => column.kind === "record");
  const reads = [
    ...new Set(recordColumns.map((column) => text(column.type))),
  ].flatMap((type) =>
    Array.from({ length: Math.ceil(keys.length / 200) }, (_, index) => ({
      type,
      keys: keys.slice(index * 200, (index + 1) * 200),
    })),
  );
  const records = useQueries({
    queries:
      privateViewer === null
        ? []
        : reads.map((read) =>
            recordsQuery(read.type, read.keys, privateViewer),
          ),
  });
  const recordValues = new Map<string, unknown>();
  for (const column of recordColumns) {
    const list = records.flatMap((answer, index) =>
      reads[index]?.type === column.type ? (answer.data?.records ?? []) : [],
    );
    for (const rowKey of keys) {
      const joined = list
        .filter((record) => record.key === rowKey)
        .sort((left, right) => right.updated_at.localeCompare(left.updated_at));
      recordValues.set(
        `${column.name}:${rowKey}`,
        column.show === "count"
          ? joined.length
          : joined[0]
            ? recordText(joined[0].fields)
            : "",
      );
    }
  }
  const byRecord = plain
    ? rows
    : sort.startsWith("record:")
      ? ordered(selected, (row) =>
          recordValues.get(`${sort}:${text(row[key])}`),
        )
      : sorted;
  const shown =
    print !== null
      ? byRecord
      : sort.startsWith("record:")
        ? byRecord.slice(offset, offset + size)
        : pageRows;
  const liveColumns = useLiveColumns({
    live: inputs["live"],
    rows: script === undefined ? shown : byRecord.slice(0, LIVE_KEYS),
    drawing: script !== undefined,
    // The part's `by`, which is `rows`: the table may read its rows by another
    // key, and that one was never checked for what may leave.
    keyName: text(inputs.rows),
    masked:
      answer.data?.masked?.includes(text(inputs.rows)) === true ||
      withheld(declared[0]) !== undefined,
    file: print !== null || pdf || preview !== undefined,
    unseen: inputs.screen === "collapsed" && !viewing,
    headings: declared.map(heading),
  });
  const actions =
    privateViewer === null || pictured !== undefined
      ? []
      : (page?.actions?.filter(
          (entry) =>
            // One that starts from nothing has no row to start on.
            entry.starts_from !== "nothing" &&
            Array.isArray(inputs.actions) &&
            inputs.actions.includes(entry.name) &&
            // An app gets a key from a live table alone, and from who may press.
            (!("app" in entry.target) ||
              (print === null &&
                !pdf &&
                preview === undefined &&
                splits.length === 0 &&
                appPress(entry) !== null)),
        ) ?? []);
  const error =
    answer.error ??
    brand.error ??
    records.find((record) => record.error)?.error ??
    (viewer === null ? person.error : null);
  // The last answer, kept while another filter is read, says nothing of the next.
  useSays(
    stale !== undefined
      ? "waiting"
      : nothing && error === null
        ? "empty"
        : undefined,
  );
  const section =
    place === undefined ? undefined : page?.sections[place.section]?.title;
  const frame = {
    large,
    title: section ?? page?.title ?? label(text(inputs.rows)),
  };
  // A drawing reads its rows' file as a link: written once for an answer,
  // not again on every render of the table.
  const answered = answer.data;
  // One string, so that an answer's CSV is written again only when it changes.
  const unsaid = liveColumns.missing.join("\n");
  const drawnCsv = useMemo(
    () =>
      script === undefined || answered === undefined
        ? undefined
        : typeof answered.csv === "string"
          ? answered.csv
          : `data:text/csv;charset=utf-8,${encodeURIComponent(csvWithNotes(tableCsv(answered, undefined, filters.whole?.end), unsaid === "" ? [] : unsaid.split("\n")))}`,
    [script, answered, unsaid, filters.whole?.end],
  );
  if (error instanceof TableJoinError)
    return without(
      <p
        role="alert"
        data-refusal
        data-mb-sealed=""
        className="text-ink-secondary"
      >
        {error.message}
      </p>,
    );
  if (error) return without(<BlockFailure error={error} />);
  if (!answer.data || !brand.data)
    return without(
      <BlockSkeleton what="the table" shape="table" inputs={inputs} />,
      held,
    );
  const narrower = undated
    ? "Narrow a filter"
    : "Narrow the period or a filter";
  const loadingRecords = records.some((record) => record.isLoading);
  // A script that does not listen has its own words for no rows, reads its
  // records with its rows and may not see a number missing.
  if (plain && loadingRecords)
    return without(
      <BlockSkeleton what="row records" shape="table" inputs={inputs} />,
    );
  const refusal =
    script !== undefined &&
    !listens &&
    answer.data.withheld !== undefined &&
    (plain ? (
      // An export fails on it, as on any drawing that failed.
      <div data-custom-settled="failed">
        <BlockFailure error={scriptWithheld()} />
      </div>
    ) : (
      <BlockSkeleton what="the drawing" shape="table" inputs={inputs} />
    ));
  // One that names mb.onData runs on unseen, as it may still say it listens.
  if (!named && refusal !== false) return without(refusal);
  if (!rows.length && !plain) {
    if (print !== null && nothing) return null;
    const empty = <BlockEmpty filtered dated={!undated} />;
    // Its script has no rows to say it listens with.
    return print === null ? without(empty, undefined, true) : empty;
  }
  // A note or a long text wraps; everything else keeps one line.
  const long = (column: TableColumn) =>
    column.kind === "record"
      ? column.show !== "count"
      : rows.some((row) => text(row[column.name]).length > SHORT_TEXT);
  // Where the block is narrow its last columns go first, the one it is sorted
  // by after them, and the one that names the row never.
  const sortedAt = declared.findIndex(
    (column, index) => sortName(column, index) === sort,
  );
  const columnCount = declared.length + liveColumns.head.length;
  const give = [...declared, ...liveColumns.head]
    .flatMap((_, index) => (index === 0 || index === sortedAt ? [] : [index]))
    .reverse()
    .concat(sortedAt > 0 ? [sortedAt] : []);
  // Bars start on one line and so do the amounts beside them, so every bar in
  // a column is the same width and the total's amount keeps that room free.
  // On a phone's card a bar asks for its least width and grows from there, so
  // the heading beside it wraps only once the bar has given way.
  const barWidth =
    "h-2 w-20 min-w-6 shrink sm:@max-[56rem]/data-table:w-10 max-sm:[.data-table_&]:w-6 max-sm:[.data-table_&]:max-w-20 max-sm:[.data-table_&]:grow";
  const csv =
    typeof inputs.csv === "boolean" ? inputs.csv : (page?.csv ?? true);
  /** A column's number as one that opens its rows: a row's, or the Total's. */
  const readBy = answer.data.behind;
  const behind = (
    column: TableColumn,
    index: number,
    groups: readonly RowsFilter[] | null,
  ): RowsTarget | null => {
    if (readBy === undefined || groups === null) return null;
    const dataset = column.dataset ?? readBy.dataset;
    const date = readBy.dates[dataset] ?? null;
    return pageTarget(
      {
        dataset,
        metric: figureMetric(column.name),
        where: column.where,
      },
      {
        label: heading(column, index),
        filters,
        parameter,
        range: date === null ? null : filters.range,
        date,
        groups,
      },
    );
  };
  /**
   * The entry of an app a row opens by the value of its `rows`, which `mb
   * check` holds to the entry's entity: none in a drawing or a file, and none
   * for a masked, withheld or empty one.
   */
  const rowApp = (row: TableRow) => {
    const rowsName = text(inputs.rows);
    if (
      rowOpen === null ||
      splits.length > 0 ||
      script !== undefined ||
      print !== null ||
      pdf ||
      preview !== undefined ||
      answer.data.masked?.includes(rowsName) === true ||
      answer.data.masked?.includes(key) === true ||
      withheld(declared[0]) !== undefined
    )
      return null;
    const href = rowOpen(rowFilterValue(row[rowsName]));
    return href === null ? null : { href };
  };
  /** What a row opens, a page or an app: none for a masked or missing key. */
  const rowPage = (row: TableRow): RowTarget | null =>
    typeof inputs.link !== "string"
      ? rowApp(row)
      : answer.data.masked?.includes(key) === true
        ? null
        : linkedPage(inputs.link, text(row[key]));
  /** A row's actions, each a button or the reason there is none. */
  const rowActions = (row: TableRow) => {
    const said = new Map<string, string>();
    const buttons = actions.flatMap((entry) => {
      let pressed = text(row[key]);
      let appVersion: string | undefined;
      // What goes to an app or a connection leaves: never a key this reader
      // may not see.
      const { target } = entry;
      if (!("records" in target)) {
        const rowsName = text(inputs.rows);
        const press = "app" in target ? appPress(entry) : undefined;
        if (press === null) return [];
        const service = (
          "app" in target
            ? [target.app]
            : "connections" in target
              ? target.connections
              : [target.connection]
        )
          .map((name) => entry.services?.[name] ?? label(name))
          .join(" and ");
        const masked =
          answer.data.masked?.includes(rowsName) === true ||
          answer.data.masked?.includes(key) === true ||
          withheld(declared[0]) !== undefined;
        if (masked || ("app" in target && target.key_held === true)) {
          said.set(
            masked ? "Key masked for you" : "Key may not be sent",
            `The key of this row may not be sent to ${service} for you.`,
          );
          return [];
        }
        if (press !== undefined) {
          // The value of `rows`, which `mb check` holds to the operation's
          // entity: the table may read its rows by another key.
          pressed = rowFilterValue(row[rowsName]);
          if (pressed === "") return [];
          if ("why" in press) {
            said.set(press.why, `${press.why}, so nothing is sent to it.`);
            return [];
          }
          appVersion = press.version;
        }
      }
      return [
        <button
          className="mb-button"
          key={entry.name}
          onClick={() => {
            if (privateViewer !== null)
              setAction({
                definition: entry,
                key: pressed,
                viewer: privateViewer,
                ...(appVersion !== undefined && { appVersion }),
                filled:
                  "app" in entry.target || "handler" in entry.target
                    ? rowFill({
                        fill: inputs["fill"],
                        action: entry,
                        columns: declared,
                        row,
                        hidden: (column) =>
                          answer.data.masked?.includes(column.name) === true ||
                          withheld(column) !== undefined,
                      })
                    : {},
                filledFormats: fillFormats({
                  fill: inputs["fill"],
                  action: entry,
                  columns: declared,
                  formats: answer.data.formats,
                }),
              });
          }}
        >
          <span className={ACTION_WORDS} title={entry.label}>
            {entry.label}
          </span>
        </button>,
      ];
    });
    return (
      <div className="flex flex-wrap items-center gap-2">
        {buttons}
        {[...said].map(([why, title]) => (
          <span
            key={why}
            className="text-meta text-ink-secondary"
            title={title}
          >
            {why}
          </span>
        ))}
      </div>
    );
  };
  const opens = (
    row: TableRow,
    column: TableColumn,
    index: number,
    shown: ReactNode,
    groups = rowFilters(row, answer.data, column.dataset),
  ) => (
    <RowsNumber
      target={
        // A row that opens its own page keeps that link over its numbers.
        column.kind === "metric" && rowPage(row) === null
          ? behind(column, index, groups)
          : null
      }
    >
      {shown}
    </RowsNumber>
  );
  // A script writes its numbers whole, so what stands around its drawing does.
  const isShort = (column: TableColumn) =>
    script === undefined && answer.data.short?.includes(column.name) === true;
  const changed = (column: TableColumn, value: unknown) => {
    if (column.change === undefined) return "";
    const { of, as } = column.change;
    return (
      <Change
        change={typeof value === "number" ? value : null}
        as={as}
        format={answer.data.formats[of.name] ?? null}
        direction={directionOfTags(answer.data.tags?.[of.name])}
        brand={brand.data}
        short={isShort(column)}
      />
    );
  };
  const cell = (
    row: TableRow,
    column: (typeof declared)[number],
    index: number,
    /** The rows behind a part's numbers; a row finds its own. */
    groups?: RowsFilter[] | null,
  ) => {
    if (index === 0 && shownLabel !== undefined) {
      // The label reads in the first column; a row without one keeps its key.
      const name = text(row[shownLabel]);
      // A row that opens a page has a link around it, which holds the keyboard
      // and a held finger; any other row's name is a button of its own.
      const alone = rowPage(row) === null && pressing(row) === undefined;
      return name === ""
        ? labelOf(text(row[column.name]), fieldOf(column.name), { alone })
        : labelOf(name, fieldOf(shownLabel), { alone });
    }
    const refused = withheld(column);
    if (refused !== undefined) {
      const title = withheldTitle(refused);
      return (
        <span className={column.bar ? "block" : "block text-right"}>
          <span
            className={MASKED_VALUE}
            title={title}
            data-masked-value={refused.value}
            data-mb-sealed=""
          >
            <span className="sr-only">{title}</span>
            <span aria-hidden="true" className="inline-block w-6" />
          </span>
        </span>
      );
    }
    if (column.change !== undefined) return changed(column, row[column.name]);
    const value =
      column.kind === "record"
        ? recordValues.get(`${column.name}:${text(row[key])}`)
        : row[column.name];
    // A text or date metric, such as a status or a latest order date, reads as
    // text: only a number takes the metric's number format.
    const asText =
      column.kind === "metric" && value !== null && value !== undefined
        ? !numeric(value)
        : false;
    const number = numeric(value) ? value : null;
    const format = answer.data.formats[column.name] ?? null;
    // A date's words or a value's name stand whole: only a stored value is cut
    // to its day.
    const words =
      typeof value === "string" || typeof value === "boolean"
        ? (datesOf(column.name)?.(String(value)) ??
          (column.kind === "dimension"
            ? nameOf(String(value), fieldOf(column.name))
            : null))
        : null;
    const formatted =
      column.kind === "metric" && !asText
        ? formatValue(number, format, brand.data)
        : words !== null && words !== String(value)
          ? words
          : text(
              formatResultCell(words ?? value, {
                semantic_type: answer.data.types[column.name] ?? undefined,
              }),
            );
    // What stands in the cell: a large number is short, its bar's name is not.
    const drawn =
      column.kind === "metric" && number !== null ? (
        <Figure
          full={formatted}
          short={
            isShort(column)
              ? gridValue(Number(number), format, brand.data)
              : null
          }
        />
      ) : (
        formatted
      );
    // A state has its mark in every column. In the first one, a value the project
    // described has its meaning on hover and tap as well.
    if (
      column.kind === "dimension" &&
      !column.bar &&
      (typeof value === "string" || typeof value === "boolean") &&
      (valueTone(String(value), fieldOf(column.name), valueNames) !==
        undefined ||
        (index === 0 &&
          valueDescription(String(value), fieldOf(column.name), valueNames) !==
            undefined))
    )
      return labelOf(String(value), fieldOf(column.name), {
        // Inside a link or a button the words are no button of their own.
        alone:
          rowPage(row) === null &&
          pressing(row) === undefined &&
          columnPage(row, column) === null,
      });
    if (column.bar && !asText) {
      const maximum = Math.max(
        0,
        ...rows
          .map((each) => Number(each[column.name]))
          .filter(Number.isFinite),
      );
      const percent = Math.max(
        0,
        maximum === 0
          ? 0
          : Math.min(100, ((Number(value) || 0) / maximum) * 100),
      );
      return (
        <div
          data-bar-amount
          className="flex min-w-0 items-center gap-2 tabular-nums"
        >
          {/* The bar gives way first, so a narrow card never pushes the
              amount over its heading. */}
          <svg
            data-bar
            role="img"
            aria-label={`${heading(column, index)}: ${formatted}`}
            className={barWidth}
          >
            <rect width="100%" height="100%" className="fill-(--mb-border)" />
            <rect
              width={`${String(percent)}%`}
              height="100%"
              className="fill-(--mb-accent)"
            />
          </svg>
          <span className="shrink-0 whitespace-nowrap">
            <StatusChip status={formatStatus(number, format)}>
              {number === null ? (
                <NoValue />
              ) : (
                opens(row, column, index, drawn, groups)
              )}
            </StatusChip>
          </span>
        </div>
      );
    }
    if (Object.hasOwn(segments, column.name))
      return text(value) === "" ? (
        ""
      ) : (
        <span className="badge">
          {nameOf(text(value), fieldOf(column.name))}
        </span>
      );
    return column.kind === "metric" && !asText ? (
      <span className="block text-right tabular-nums">
        <StatusChip status={formatStatus(number, format)}>
          {number === null ? (
            <NoValue />
          ) : (
            opens(row, column, index, drawn, groups)
          )}
        </StatusChip>
      </span>
    ) : index === 0 && formatted === "" ? (
      // A row is read by its first cell, and a phone's card has it as its title.
      "No value"
    ) : (
      formatted
    );
  };
  // A total comes from its own query, over every row the filters select or,
  // with `totals: rows`, over the rows the table read, whatever the search.
  // Only a metric column has one; a text or date metric's is empty.
  const { totalsOf, totalsMissing } = answer.data;
  const totals =
    answer.data.totals && withZeroCounts(answer.data.totals, counts);
  const dates =
    datesText === undefined ? undefined : (
      <p
        className="text-meta text-ink-secondary max-sm:order-last max-sm:w-full"
        data-table-dates
        data-mb-sealed=""
      >
        {datesText}
      </p>
    );
  const missingTotalNote = totalsMissing !== undefined && (
    <p className="text-meta text-ink-secondary" data-table-total-missing>
      {totalsMissing}
    </p>
  );
  const cappedNote = answer.data.capped && (
    <p className="text-meta text-ink-secondary" data-table-capped>
      The public demo shows {ANONYMOUS_TABLE_ROWS.toLocaleString()} of these
      rows, and counts and search cover only those. {narrower} to see the rest.
    </p>
  );
  const total = (column: TableColumn, index: number) => {
    if (index === 0) return tableTotalLabel(totalsOf);
    if (column.change !== undefined)
      return totals === undefined || withheld(column) !== undefined
        ? ""
        : changed(column, totals[column.name]);
    const value = column.kind === "metric" ? totals?.[column.name] : null;
    // A drawing's Total row says a metric has no total with a dash, as its
    // rows do: an empty cell under a drawn heading reads as a fault.
    if (!numeric(value))
      return drawing !== null && column.kind === "metric" ? "–" : "";
    const format = answer.data.formats[column.name] ?? null;
    const narrow = readBy?.narrow;
    const formatted = (
      <RowsNumber
        target={behind(column, index, narrow === undefined ? [] : [narrow])}
      >
        <Figure
          full={formatValue(value, format, brand.data)}
          short={
            isShort(column)
              ? gridValue(Number(value), format, brand.data)
              : null
          }
        />
      </RowsNumber>
    );
    return column.bar ? (
      <div
        data-bar-amount
        className="flex min-w-0 items-center gap-2 tabular-nums"
      >
        <span aria-hidden="true" className={barWidth} />
        <span className="shrink-0 whitespace-nowrap">{formatted}</span>
      </div>
    ) : (
      <span className="block text-right tabular-nums">{formatted}</span>
    );
  };
  /** The page a column's value opens in this row: none on paper, and none for a masked or missing key. */
  const columnPage = (row: TableRow, { opens }: TableColumn) =>
    opens === undefined ||
    print !== null ||
    answer.data.masked?.includes(opens.key) === true
      ? null
      : linkedPage(opens.link, text(row[opens.key]));
  /**
   * What a press on a row's name does where the table narrows the page by it.
   * A row that opens a page keeps its link, a drawing and a file offer no
   * button, and a row without a value of its own, or whose value came masked,
   * is no choice.
   */
  const pressing = (row: TableRow) => {
    const rowsName = text(inputs.rows);
    if (
      typeof inputs.filter !== "string" ||
      typeof inputs.link === "string" ||
      script !== undefined ||
      print !== null ||
      pdf ||
      preview !== undefined ||
      answer.data.masked?.includes(rowsName) === true ||
      withheld(declared[0]) !== undefined
    )
      return undefined;
    return filterRow(rowFilterValue(row[rowsName]));
  };
  /** A cell whose column opens a page is a link to it; one with no text would be a link nobody can see. */
  const linkedCell = (row: TableRow, column: TableColumn, index: number) => {
    const path = columnPage(row, column);
    const shownCell = cell(row, column, index);
    return path === null || text(row[column.name]) === ""
      ? shownCell
      : rowLink(path, shownCell);
  };
  /** A row's cell, its name in the first column pressable where the table filters. */
  const rowCell = (row: TableRow, column: TableColumn, index: number) => {
    const shownCell = linkedCell(row, column, index);
    const filtering = index === 0 ? pressing(row) : undefined;
    return filtering === undefined ? (
      shownCell
    ) : (
      <RowFilterButton filter={filtering}>{shownCell}</RowFilterButton>
    );
  };
  const rowLink = (path: RowTarget, value: ReactNode, card = false) => {
    const look = card ? `link ${LINK_CARD_TARGET}` : "link";
    // An app's address is followed as written, so its key stays one segment.
    return typeof path === "string" ? (
      <Link
        className={look}
        to="/pages/$"
        params={{ _splat: path }}
        search={(previous) => otherPageSearch(previous)}
      >
        {value}
      </Link>
    ) : (
      <a className={look} href={path.href}>
        {value}
      </a>
    );
  };
  // What a row is called where its parts or its menu are named after it: the
  // words of its first cell, a month or a date as that writes it.
  const rowName = (row: TableRow) => {
    const name = shownLabel === undefined ? "" : text(row[shownLabel]);
    const field = name === "" ? text(inputs.rows) : (shownLabel ?? "");
    return valueName(field, name === "" ? (row[field] ?? row[key]) : name);
  };
  const valueName = (field: string, value: unknown) => {
    const stored = text(value);
    if (stored === "") return "No value";
    const words = datesOf(field)?.(stored) ?? nameOf(stored, fieldOf(field));
    return words === stored
      ? text(
          formatResultCell(value, {
            semantic_type: answer.data.types[field] ?? undefined,
          }),
        )
      : words;
  };
  /** The same where the row's own value is not one row's: with every other that finds it. */
  const called = (row: TableRow, filters: readonly RowsFilter[]) =>
    [
      rowName(row),
      ...filters.flatMap(({ field }) =>
        [text(inputs.rows), key, shownLabel].includes(field)
          ? []
          : [valueName(field, row[field])],
      ),
    ].join(", ");
  const partWords =
    breakdown === undefined ? "" : label(breakdown.by).toLowerCase();
  const toggle = (row: TableRow) => {
    const name = text(row[key]);
    if (name === "") {
      setBlankToggled(!blankToggled);
      return;
    }
    const next = opened.named.filter((each) => each !== name);
    if (!opened.named.includes(name)) next.push(name);
    // Past what an address holds, the row toggled first goes back.
    const { pathname } = router.state.location;
    const tooLong = () =>
      encodeURI(pathname).length +
        router.options.stringifySearch(searchWith(search, { [toggled]: next }))
          .length >
      OPEN_ADDRESS;
    while (next.length > 1 && tooLong()) next.shift();
    set({ [toggled]: next.length === 0 ? undefined : next });
  };
  const numbersOf = rowsNumbers({
    answer: answer.data,
    columns: declared,
    nameOf: (column) => heading(column, declared.indexOf(column)),
    shown: (column) => withheld(column) === undefined,
    reach: (column) =>
      reach(
        column.dataset ?? answer.data.behind?.dataset,
        figureMetric(column.name),
      ),
    behind: (column, groups) =>
      behind(column, declared.indexOf(column), groups),
    descriptors: metrics,
    called,
    undated: inputs.period === false || inputs.dates === "all",
  });
  /** What a row's menu offers, for the number in a column or its first with rows (row-menu.tsx). */
  const offers: RowsOffers = (row) => (at) => {
    const rowsName = text(inputs.rows);
    // A hash names no row to this reader, and nothing it leads to is its own.
    if (
      [rowsName, key, shownLabel].some(
        (name) => name !== undefined && answer.data.masked?.includes(name),
      ) ||
      withheld(declared[0]) !== undefined
    )
      return null;
    const narrow = typeof inputs.filter === "string" ? filterRow : narrowRow;
    return {
      name: rowName(row),
      title: called(row, found(row, answer.data) ?? []),
      open: rowPage(row),
      parts:
        breakdown === undefined || script !== undefined
          ? undefined
          : {
              words: partWords,
              open: isOpen(row),
              toggle: () => {
                toggle(row);
              },
            },
      splits: rowMenu.splits.map((field) => ({
        field,
        words: (meanings.label(field) ?? label(field)).toLowerCase(),
      })),
      filter: narrow(rowFilterValue(row[rowsName])),
      ...numbersOf(row, at),
    };
  };
  const rowMenus = rowMenu.for(offers);
  const headed = (name: string) => {
    const index = declared.findIndex((each) => each.name === name);
    const column = declared[index];
    return column === undefined ? "" : heading(column, index);
  };
  const noteText = (row: TableRow, { kind, columns }: PartsNote): string => {
    const names = columns?.map(headed).join(", ");
    return partsText.note(kind, partWords, rowName(row), names);
  };
  const gapText = (row: TableRow, { column, sum }: PartsGap): string => {
    const whole = row[column];
    const format = answer.data.formats[column] ?? null;
    const [made, not] = [sum, whole].map((value) =>
      numeric(value) ? formatValue(value, format, brand.data) : "",
    );
    // A format can round both to the same text, so the numbers are then whole.
    return made === not
      ? partsText.gap(String(sum), headed(column), text(whole))
      : partsText.gap(made ?? "", headed(column), not ?? "");
  };
  const refused =
    folded.error === null
      ? undefined
      : partsFailure(folded.error, partWords, viewer === "anonymous");
  // What stands in the place of every open row's parts, announced once.
  const partsState =
    breakdown === undefined || !rows.some(isOpen)
      ? null
      : folded.error !== null
        ? (refused ?? "These parts are not available right now.")
        : folded.data === undefined
          ? `Loading the parts by ${partWords}`
          : folded.data.cut
            ? partsText.cut(partWords, undated)
            : null;
  // One read serves the table, so with every row open its state stands once.
  const stated = allOpen ? shown.find(isOpen) : undefined;
  /** A row's parts as they are shown, with 0 for a missing count as in the rows. */
  const countedParts = (
    parts: ReadonlyMap<string, readonly TableRow[]>,
    row: TableRow,
  ) =>
    (parts.get(partsKey(row, key)) ?? []).map((part) =>
      withZeroCounts(part, counts),
    );
  /**
   * An open row's parts, in the order the table's rows have, and what to know
   * of them: the lines drawn under it, on the screen and on paper. Undefined
   * while its parts are not there to draw.
   */
  const partLines = (row: TableRow): PartLine[] | undefined => {
    if (breakdown === undefined || !isOpen(row)) return undefined;
    if (partsState !== null)
      return stated !== undefined && stated !== row
        ? undefined
        : [{ note: partsState, kind: "state" }];
    if (folded.data === undefined || folded.data.cut) return undefined;
    const { gaps, type } = folded.data;
    const own = countedParts(folded.data.parts, row);
    // The last parts beside a newer row: no difference of the two is real.
    const missed = folded.isPlaceholderData
      ? []
      : (gaps.get(partsKey(row, key)) ?? []);
    const { by } = breakdown;
    if (own.length === 0 && missed.length === 0)
      return [
        {
          note: folded.isPlaceholderData
            ? `Loading the parts by ${partWords}`
            : partsText.none(partWords, undated),
          kind: "state",
        },
      ];
    const bySort = sortsMetric ? sortColumn.name : by;
    const { shown: drawn, more } = firstParts(
      orderTableRows(own, (part) => part[bySort], {
        key: by,
        descending,
      }),
    );
    return [
      ...drawn.map((part): PartLine => {
        const value = part[by];
        const name = text(
          formatResultCell(
            typeof value === "string" || typeof value === "boolean"
              ? nameOf(String(value), by)
              : value,
            { semantic_type: type ?? undefined },
          ),
        );
        return {
          part,
          id: JSON.stringify(value ?? null),
          name: name === "" ? "No value" : name,
          // A state's mark, and the meaning of a value the project described.
          ...(name !== "" &&
            (typeof value === "string" || typeof value === "boolean") &&
            (valueTone(String(value), by, valueNames) !== undefined ||
              valueDescription(String(value), by, valueNames) !==
                undefined) && {
              label: labelOf(String(value), by, { alone: true }),
            }),
        };
      }),
      ...(more > 0
        ? [
            {
              note: partsText.more(more),
              kind: "more" as const,
            },
          ]
        : []),
      ...tablePartsNotes(
        // A column withheld from this reader has no parts to speak of, nor
        // has a plan that waits for a complete day.
        tableWithout(
          inputs,
          [
            ...(answer.data.withheld ?? []),
            ...tableWaiting(inputs, filters, answer.data.behind?.dataset ?? ""),
          ],
          answer.data.behind?.dataset ?? "",
        ),
        breakdown,
        row,
        own,
        (name) => answer.data.tags?.[name] ?? [],
      ).map((note) => ({ ...note, note: noteText(row, note) })),
      ...missed.map((gap) => ({
        note: gapText(row, gap),
        kind: "gap" as const,
      })),
    ];
  };
  /** A part's number in one column; its name stands in the first. */
  const partCell = (
    row: TableRow,
    { part, name, label }: Extract<PartLine, { part: TableRow }>,
    column: TableColumn,
    index: number,
  ) =>
    index === 0 || breakdown === undefined
      ? (label ?? name)
      : cell(
          part,
          column,
          index,
          // A row with several values is found by no one filter.
          breakdown.kind === "one"
            ? partFilters(
                part,
                breakdown.by,
                folded.data?.cut === false ? folded.data.type : null,
                rowFilters(row, answer.data, column.dataset),
              )
            : null,
        );
  /** What to know of an open row's parts, under the row or beside a drawing. */
  const partsWarning = ({
    note,
    kind,
  }: Extract<PartLine, { note: string }>) => (
    <p
      key={note}
      data-parts-note={kind}
      className={
        kind === "gap"
          ? "flex items-center gap-1.5 text-meta font-semibold text-ink"
          : "text-meta text-ink-secondary"
      }
    >
      {kind === "gap" && <TriangleAlert size={14} aria-hidden="true" />}
      {note}
    </p>
  );
  const partsOf = (row: TableRow): ReactNode =>
    partLines(row)?.map((line) =>
      "part" in line ? (
        <DataRow
          key={line.id}
          className="data-part"
          cells={[
            ...declared.map((column, index) =>
              partCell(row, line, column, index),
            ),
            ...liveColumns.blank,
          ]}
        />
      ) : (
        <DataNote key={line.note}>
          {line.kind === "state" ? (
            <div className="text-meta text-ink-secondary">
              {folded.error !== null && refused === undefined ? (
                <span className="flex flex-wrap items-center gap-2">
                  {line.note}
                  <button
                    type="button"
                    className="mb-button"
                    onClick={() => void folded.refetch()}
                  >
                    Try again
                  </button>
                </span>
              ) : (
                <span
                  data-mb-sealed={folded.error !== null ? "" : undefined}
                  data-refusal={folded.error !== null || undefined}
                  data-loading={folded.isPending || undefined}
                >
                  {line.note}
                </span>
              )}
            </div>
          ) : line.kind === "more" ? (
            <p className="text-meta text-ink-secondary" data-parts-more>
              {line.note}
            </p>
          ) : (
            partsWarning(line)
          )}
        </DataNote>
      ),
    );
  // With a row open the file holds the parts too, written from what the page
  // read. A file's own link to a CSV stays the server's.
  const readParts =
    folded.data === undefined || folded.data.cut ? undefined : folded.data;
  const openedCsv =
    breakdown === undefined || preview !== undefined || !rows.some(isOpen)
      ? undefined
      : {
          ...breakdown,
          groups: answer.data.behind?.groups ?? [],
          partsOf: (row: TableRow) =>
            isOpen(row) && readParts !== undefined
              ? (readParts.parts.get(partsKey(row, key)) ?? [])
              : undefined,
        };
  // A drawing has every row, not only the table's first page.
  const listed = script === undefined ? shown : byRecord;
  // Nobody opens a row on paper, so a file says which parts it leaves out.
  const said =
    breakdown === undefined || (preview === undefined && print === null && !pdf)
      ? undefined
      : partsText.left(partWords, {
          closed: listed.filter((row) => !isOpen(row)).length,
          shown: listed.length,
          missing: allOpen
            ? 0
            : opened.named.filter(
                (name) => !listed.some((row) => text(row[key]) === name),
              ).length,
        });
  // The screen reads the page again after a publish; a file cannot, so it says so.
  const leftOut =
    [
      preview !== undefined && readParts?.moved === true && listed.some(isOpen)
        ? partsText.moved()
        : undefined,
      said,
    ]
      .filter((line) => line !== undefined)
      .join(" ") || undefined;
  // A number withheld from this reader leaves its column out of a drawing,
  // which says so beside it, as the table blanks the column.
  const hidden =
    script === undefined
      ? []
      : declared.filter((column) => withheld(column) !== undefined);
  const hiddenNote = hidden.length > 0 && (
    <p
      className="text-meta text-ink-secondary"
      data-drawn-withheld
      data-mb-sealed=""
    >
      Left out of the drawing, as you may not see{" "}
      {hidden.length === 1 ? "it" : "them"}:{" "}
      {hidden.map((column, index) => (
        <Fragment key={column.name}>
          {index > 0 && ", "}
          <span title={withheldTitle(withheld(column))}>
            {heading(column, declared.indexOf(column))}
          </span>
        </Fragment>
      ))}
    </p>
  );
  // An open row's parts that are loading, refused or cut stand beside the
  // drawing, as they stand under the row in the table.
  const partsNote = partsState !== null && (
    <p className="text-meta text-ink-secondary" data-parts-state>
      {partsState}
      {folded.error !== null && (
        <>
          {" "}
          <button
            type="button"
            className="mb-button"
            onClick={() => void folded.refetch()}
          >
            Try again
          </button>
        </>
      )}
    </p>
  );
  // What the table says under an open row stands beside the drawing. A
  // difference is a row's own and names it; that parts overlap or could not be
  // checked is one line for all the rows it holds of.
  const drawnWarnings = (() => {
    if (!listens) return [];
    const own: Extract<PartLine, { note: string }>[] = [];
    const shared = new Map<
      PartsNote["kind"],
      { note: string; rows: number; columns: Set<string> }
    >();
    for (const row of listed)
      for (const line of partLines(row) ?? []) {
        if ("part" in line || line.kind === "state" || line.kind === "more")
          continue;
        if (line.kind === "gap") {
          own.push({ ...line, note: `${rowName(row)}: ${line.note}` });
          continue;
        }
        const { note } = line;
        const held = shared.get(line.kind) ?? {
          note,
          rows: 0,
          columns: new Set(),
        };
        held.rows += 1;
        for (const name of line.columns ?? []) held.columns.add(name);
        shared.set(line.kind, held);
      }
    return [
      ...[...shared].map(([kind, { note, rows, columns }]) => ({
        kind,
        note:
          rows === 1
            ? note
            : partsText.note(
                kind,
                partWords,
                "their row",
                columns.size === 0
                  ? undefined
                  : [...columns].map(headed).join(", "),
              ),
      })),
      ...own,
    ].map(partsWarning);
  })();
  // Rows opened while their parts are read again have none yet: they are
  // left out of `parts` until the read is in, never drawn as having none.
  const partsPending =
    breakdown !== undefined &&
    rows.some(isOpen) &&
    folded.error === null &&
    (folded.data === undefined || folded.isPlaceholderData);
  const drawing =
    script === undefined
      ? null
      : (() => {
          // What the reader may choose here, as the table's own controls offer it.
          const offered: Record<string, Offered> = {};
          const chosen: Record<string, unknown> = {
            sort,
            direction: descending ? "desc" : "asc",
          };
          if (splits.length > 1 && choose !== undefined) {
            offered.split = {
              options: splits.map(({ rows, button }) => ({
                value: rows,
                label: button ?? label(rows),
              })),
            };
            chosen.split = asked.inputs.rows;
          } else if (choices.length > 1) {
            offered.segment = {
              options: choices.map((entry) => ({
                value: entry.value,
                label: entry.title,
              })),
            };
            chosen.segment = segment;
          }
          // `sortable: false` leaves the sorting to the script's own order.
          if (inputs.sortable !== false) {
            offered.sort = {
              options: declared.flatMap((column, index) =>
                withheld(column) !== undefined
                  ? []
                  : [
                      {
                        value: sortName(column, index),
                        label: heading(column, index),
                      },
                    ],
              ),
            };
            offered.direction = {
              options: [
                { value: "asc", label: "Ascending" },
                { value: "desc", label: "Descending" },
              ],
            };
          }
          if (breakdown !== undefined) {
            offered.open = { by: breakdown.by };
            offered.openAll = {
              options: [
                { value: "true", label: "Open all" },
                { value: "false", label: "Close all" },
              ],
            };
            chosen.open = byRecord.filter(isOpen).map((row) => text(row[key]));
            chosen.openAll = allOpen ? "true" : "false";
          }
          if (inputs.search === true) chosen.search = term;
          // The rows shown are the last split's while another one is read, and
          // the key of one would open a row of the new split.
          const leaving = inputs.rows !== asked.inputs.rows;
          const pick = (name: string, value: unknown): string | undefined => {
            if (!listens) return CHOOSING_LISTENS;
            if (!offersChoice(offered, name))
              return choiceRefusal(offered, name);
            const given = offered[name];
            if (name === "open") {
              if (leaving)
                return "These rows are of another split. Open a row once the new ones are drawn.";
              const asked =
                typeof value === "string" ||
                typeof value === "number" ||
                typeof value === "boolean"
                  ? text(value)
                  : undefined;
              const row =
                asked === undefined
                  ? undefined
                  : byRecord.find((each) => text(each[key]) === asked);
              if (row === undefined)
                return "Open a row by the key of one of the rows drawn.";
              toggle(row);
              return undefined;
            }
            const asked = typeof value === "boolean" ? String(value) : value;
            if (!offeredValue(given, asked))
              return `${JSON.stringify(value)} is not one of the values ${name} takes.`;
            const at = String(asked);
            if (name === "split") pickSplit(at);
            else if (name === "segment") set({ segment: at, page: undefined });
            else if (name === "sort") set({ sort: at, page: undefined });
            else if (name === "direction") set({ direction: at });
            else if (name === "openAll") {
              setBlankToggled(false);
              set({
                open: undefined,
                closed: undefined,
                openall: at === "true" ? "1" : undefined,
              });
            }
            return undefined;
          };
          // What each column is, worked out here once for the table and its
          // drawing alike: its name in full, and for a metric its format and
          // what kind of number it is (numberKind), so a script never guesses
          // from a name whether figures add up.
          const describedColumn = (column: TableColumn, index: number) => {
            const meaning = meaningOf(column, index);
            if (column.kind === "metric") {
              const described =
                descriptors?.[
                  `${column.dataset ?? ""}.${figureMetric(column.name)}`
                ];
              const tags = described?.tags ?? answer.data.tags?.[column.name];
              return {
                full_name:
                  meaning?.name ??
                  described?.label ??
                  readable(figureMetric(column.name)),
                format:
                  answer.data.formats[column.name] ?? described?.format ?? null,
                tags: tags ?? [],
                ...numberKind(tags ?? []),
              };
            }
            return {
              full_name: meaning?.name ?? heading(column, index),
              ...(column.kind === "dimension" && {
                field: fieldOf(
                  index === 0 && shownLabel !== undefined
                    ? shownLabel
                    : column.name,
                ),
              }),
            };
          };
          const away = new Set(hidden.map((column) => column.name));
          const kept = (values: Readonly<Record<string, unknown>>) =>
            Object.fromEntries(
              Object.entries(values).filter(([name]) => !away.has(name)),
            );
          const parts =
            breakdown === undefined || readParts === undefined
              ? undefined
              : Object.fromEntries(
                  byRecord
                    .filter(
                      (row) =>
                        isOpen(row) &&
                        (!folded.isPlaceholderData ||
                          readParts.parts.has(partsKey(row, key))),
                    )
                    .map((row) => [
                      text(row[key]),
                      countedParts(readParts.parts, row).map(kept),
                    ]),
                );
          const data = {
            ...answer.data,
            // How the table itself writes, and no part of what a script reads.
            short: undefined,
            // A withheld column's format, type and tags stay behind as its
            // values do; its name and heading stand in `withheld`.
            formats: kept(answer.data.formats),
            types: kept(answer.data.types),
            ...(answer.data.tags !== undefined && {
              tags: kept(answer.data.tags),
            }),
            rows: byRecord.map((row, at) => ({
              ...kept(row),
              ...liveColumns.values(row, at),
              ...Object.fromEntries(
                recordColumns.map((column) => [
                  column.name,
                  recordValues.get(`${column.name}:${text(row[key])}`) ?? "",
                ]),
              ),
            })),
            totals: totals === undefined ? undefined : kept(totals),
            columns: [
              ...declared.flatMap((column, index) =>
                away.has(column.name)
                  ? []
                  : [
                      {
                        ...column,
                        heading: heading(column, index),
                        ...describedColumn(column, index),
                      },
                    ],
              ),
              ...liveColumns.columns,
            ],
            withheld: hidden.map((column) => ({
              name: column.name,
              heading: heading(column, declared.indexOf(column)),
            })),
            // Which column plays which part, by the page's roles, so a drawing
            // reads the range, the group and the row's own value by role.
            roles: Object.fromEntries(
              declared.flatMap((column) =>
                column.role === undefined || away.has(column.name)
                  ? []
                  : [[column.role, column.name]],
              ),
            ),
            // Columns whose values came masked: named, never the mask.
            // A masked label reaches the drawing as hashes, and so do masked
            // fields of the open rows' parts: all are named.
            masked: maskedColumns(
              [
                ...(answer.data.masked ?? []),
                ...(parts === undefined || readParts === undefined
                  ? []
                  : readParts.masked),
              ],
              {
                declared,
                away,
                label: shownLabel,
                by: breakdown?.by,
                headingOf: heading,
                partWords,
              },
            ),
            // Each row's change on the comparison, worked out as the change
            // column shows it, so a drawing never judges a cell by itself.
            changes: byRecord.map((row) =>
              Object.fromEntries(
                declared.flatMap((column) => {
                  const value = row[column.name];
                  if (
                    column.change === undefined ||
                    typeof value !== "number" ||
                    away.has(column.change.of.name)
                  )
                    return [];
                  const of = column.change.of.name;
                  return [
                    [
                      of,
                      describeChange(
                        {
                          format: answer.data.formats[of] ?? null,
                          direction: directionOfTags(answer.data.tags?.[of]),
                        },
                        value,
                        column.change.as,
                        brand.data,
                      ),
                    ],
                  ];
                }),
              ),
            ),
            // A script reads a link: the stored result's, or else the rows
            // written out here, as for a joined table or one with a total.
            csv: drawnCsv,
            ...(parts !== undefined && { parts, partsBy: breakdown?.by }),
          };
          // What the page read says of the metrics of the columns drawn: a
          // withheld column is not among them.
          const told = figuresOfDrawn(drawnMetrics, [
            ...declared.flatMap((column) =>
              column.kind === "metric" &&
              !away.has(column.name) &&
              column.dataset !== undefined
                ? [
                    {
                      dataset: column.dataset,
                      metric: figureMetric(column.name),
                    },
                  ]
                : [],
            ),
            // The metrics the page file lists for the rows that are figures
            // (the server chose them with this same function).
            ...drawnRefsOf("table", { metrics: inputs["metrics"] }),
          ]);
          return (
            <DrawnTable
              {...asked}
              inputs={inputs}
              filters={filters}
              script={script}
              data={data}
              chosen={plain ? NOTHING : chosen}
              choices={plain ? NOTHING : offered}
              choose={pick}
              menus={byRecord.some(rowMenus.has)}
              menu={(asked, ...place) => {
                // The frame's word for a row counts only where this block gave
                // it that row, and not while another split's rows are read. A
                // key two rows share says neither of them.
                const [row, ...others] = leaving
                  ? []
                  : byRecord.filter((each) => text(each[key]) === asked);
                return (
                  row !== undefined &&
                  others.length === 0 &&
                  rowMenus.open(row, ...place)
                );
              }}
              onListening={onListening}
              figures={{
                formats: {
                  ...told.formats,
                  ...Object.fromEntries(
                    declared.flatMap((column) =>
                      column.kind === "metric" && !away.has(column.name)
                        ? [
                            [
                              column.name,
                              answer.data.formats[column.name] ??
                                descriptors?.[
                                  `${column.dataset ?? ""}.${figureMetric(column.name)}`
                                ]?.format ??
                                null,
                            ],
                          ]
                        : [],
                    ),
                  ),
                },
                meanings: {
                  ...told.meanings,
                  ...Object.fromEntries(
                    declared.flatMap((column, index) => {
                      const meaning = meaningOf(column, index);
                      return meaning === undefined || away.has(column.name)
                        ? []
                        : [[column.name, meaning]];
                    }),
                  ),
                },
                // What each metric is, from the page read, for mb.metric.
                metrics: told.metrics,
              }}
              pending={
                answer.isPlaceholderData || partsPending || loadingRecords
              }
            />
          );
        })();
  if (print !== null || pdf) {
    // A statement leaves out a table with no values. An ordinary PDF keeps
    // the same columns, rows and record reads as its interactive table.
    if (
      drawing === null &&
      print !== null &&
      declared.length > 1 &&
      printed.length === 1
    )
      return null;
    // A date reads on one line: a break at its hyphens would split it.
    const kept = (column: TableColumn) =>
      column.bar
        ? "print-nowrap"
        : column.kind === "metric" ||
            column.kind === "change" ||
            column.show === "count"
          ? "print-num"
          : column.kind === "dimension" &&
              shown.length > 0 &&
              shown.every((row) =>
                /^\d{4}-\d{2}(?:-\d{2})?(?:[ T][\d:.]+Z?)?$/u.test(
                  text(row[column.name]),
                ),
              )
            ? "print-nowrap"
            : undefined;
    const table = (
      <FittedTable>
        <table
          className={
            staticGrouped
              ? "print-table print:break-inside-avoid"
              : "print-table"
          }
          aria-label={drawing === null ? "Rows" : "Total"}
        >
          <thead>
            <tr>
              {printed.map((column) => (
                <th key={column.name} scope="col" className={kept(column)}>
                  {heading(column, declared.indexOf(column))}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {(drawing === null ? shown : []).map((row) => {
              const path = print === null ? rowPage(row) : null;
              return (
                <Fragment key={text(row[key])}>
                  <tr>
                    {printed.map((column, index) => {
                      const value = cell(row, column, declared.indexOf(column));
                      return (
                        <td key={column.name} className={kept(column)}>
                          {index === 0 && path !== null
                            ? rowLink(path, value)
                            : value}
                        </td>
                      );
                    })}
                  </tr>
                  {partLines(row)?.map((line) =>
                    "part" in line ? (
                      <tr key={line.id} className="data-part">
                        {printed.map((column) => (
                          <td key={column.name} className={kept(column)}>
                            {partCell(
                              row,
                              line,
                              column,
                              declared.indexOf(column),
                            )}
                          </td>
                        ))}
                      </tr>
                    ) : (
                      <tr key={line.note} className="data-note">
                        <td
                          colSpan={printed.length}
                          data-parts-note={line.kind}
                          data-loading={
                            (line.kind === "state" && folded.isPending) ||
                            undefined
                          }
                        >
                          {line.note}
                        </td>
                      </tr>
                    ),
                  )}
                </Fragment>
              );
            })}
            {totals !== undefined && (
              <tr data-table-total className="font-semibold">
                {printed.map((column) => (
                  <td key={column.name} className={kept(column)}>
                    {total(column, declared.indexOf(column))}
                  </td>
                ))}
              </tr>
            )}
            {drawing === null && leftOut !== undefined && (
              <tr className="data-note">
                <td colSpan={printed.length} data-parts-left>
                  {leftOut}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </FittedTable>
    );
    // A drawing stands where the rows would, over the same Total row.
    if (drawing !== null)
      return (
        <>
          {listens && missingTotalNote}
          {listens && cappedNote}
          {listens && dates}
          {listens && hiddenNote}
          {refusal}
          {/* The same place whether it listens or not, or it starts again. */}
          <div className={refusal === false ? undefined : UNSEEN}>
            {drawing}
          </div>
          {listens && totals !== undefined && table}
          {listens && partsState !== null && (
            <p
              className="text-meta text-ink-secondary"
              data-parts-state
              data-loading={folded.isPending || undefined}
            >
              {partsState}
            </p>
          )}
          {drawnWarnings}
          {listens && leftOut !== undefined && (
            <p className="text-meta text-ink-secondary" data-parts-left>
              {leftOut}
            </p>
          )}
          {liveColumns.under}
        </>
      );
    return (
      <>
        {print === null && missingTotalNote}
        {print === null && cappedNote}
        {dates}
        {table}
        {liveColumns.under}
        {print !== null && missingTotalNote}
        {print === null && loadingRecords && <Loading what="row records" />}
        {print === null && (
          <p className="text-meta text-ink-muted tabular-nums">
            {last === 0
              ? rowCount
              : `Rows ${String(offset + 1)}–${String(offset + shown.length)} of ${String(selected.length)}`}
          </p>
        )}
      </>
    );
  }
  // A column that left for lack of room is named where the reader may not see
  // it whole, so its mark does not leave with it.
  const gone = declared.filter((_, index) => away.includes(index));
  const headings = (which: typeof declared) =>
    which.map((column) => heading(column, declared.indexOf(column))).join(", ");
  const unseen = gone.filter((column) => withheld(column) !== undefined);
  const masked = gone.filter(
    (column) =>
      withheld(column) === undefined &&
      answer.data.masked?.includes(column.name) === true,
  );
  const restricted = [
    ...(unseen.length === 0 ? [] : [`not visible to you: ${headings(unseen)}`]),
    ...(masked.length === 0 ? [] : [`masked: ${headings(masked)}`]),
  ];
  const columns = away.length > 0 && (
    <>
      {` · ${String(columnCount - away.length)} of ${String(columnCount)} columns`}
      {restricted.length > 0 && (
        <span data-mb-sealed="">{` · ${restricted.join(" · ")}`}</span>
      )}
    </>
  );
  const totalRow = (
    <DataRow
      className="table-total"
      cells={[...declared.map(total), ...liveColumns.blank]}
      actions={actions.length ? "" : undefined}
    />
  );
  const head = [
    ...declared.map((column, index): Column => {
      const name = sortName(column, index);
      const meaning =
        withheld(column) === undefined ? meaningOf(column, index) : undefined;
      // A drawn table's one mark names its metrics; it has no headings.
      const unfollowed =
        drawing === null &&
        column.kind === "metric" &&
        withheld(column) === undefined
          ? reach(
              column.dataset ?? answer.data.dataset,
              figureMetric(column.name),
            )
          : [];
      const mark = (side: "before" | "after") => (
        <ReachMark
          name={heading(column, index)}
          entries={unfollowed}
          side={side}
          // A card repeats the heading, out of a screen reader's way.
          repeated={side === "after"}
        />
      );
      const sortOn = () => {
        set({
          sort: name,
          direction: sort === name && !descending ? "desc" : "asc",
          page: undefined,
        });
      };
      return {
        label: heading(column, index),
        said:
          unfollowed.length === 0
            ? undefined
            : reachLine(heading(column, index), unfollowed),
        card:
          meaning === undefined && unfollowed.length === 0 ? undefined : (
            <>
              <Explained alone meaning={meaning} note={limit(column)}>
                {heading(column, index)}
              </Explained>
              {mark("after")}
            </>
          ),
        className: column.bar
          ? "whitespace-nowrap"
          : column.kind === "metric" ||
              column.kind === "change" ||
              column.show === "count"
            ? "mb-table-num"
            : index > 0 && long(column)
              ? "data-long"
              : undefined,
        sort:
          sort === name ? (descending ? "descending" : "ascending") : undefined,
        heading: (
          <>
            {mark("before")}
            {withheld(column) !== undefined ? (
              <span title={withheldTitle(withheld(column))}>
                {heading(column, index)}
              </span>
            ) : meaning === undefined ? (
              <button
                className="data-sort-plain"
                // A change column stands beside its own metric: it reads
                // only the comparison, and says the whole name to a screen
                // reader and on hover.
                aria-label={
                  column.change === undefined
                    ? undefined
                    : heading(column, index)
                }
                title={
                  column.change !== undefined
                    ? [heading(column, index), about(column)]
                        .filter((line) => line !== undefined)
                        .join(". ")
                    : about(column)
                }
                onClick={sortOn}
              >
                {column.change === undefined ? heading(column, index) : versus}
              </button>
            ) : (
              // The name and the sort are two controls side by side: a press
              // on the name opens what it means (a card with the metric's page),
              // a press on the arrow or the room beside the name sorts.
              <span className="data-head">
                <Explained alone meaning={meaning} note={limit(column)}>
                  {column.change === undefined
                    ? heading(column, index)
                    : versus}
                </Explained>
                <button
                  className="data-sort"
                  aria-label={`Sort by ${heading(column, index)}`}
                  onClick={sortOn}
                />
              </span>
            )}
          </>
        ),
      };
    }),
    ...liveColumns.head,
    ...(actions.length ? ["Actions"] : []),
  ];
  // A drawing's Total row names its columns and sorts nothing: the table
  // sorts in the one Sort by control, or not at all (`sortable: false`).
  const totalHead = head.map((column): Column =>
    typeof column === "string" || drawing === null
      ? column
      : {
          ...column,
          heading: column.card ?? column.label,
          sort: undefined,
        },
  );
  // A drawing has no headings to sort by, so its table sorts here at any width.
  const sortBy = (
    <label
      // A table with a band is cards below 1024, not only on a phone.
      className={`flex min-w-0 items-center gap-2 whitespace-nowrap ${drawing !== null ? "" : liveColumns.head.length > 0 ? "lg:hidden" : "sm:hidden"}`}
    >
      Sort by
      <Select
        className="min-w-0 flex-1"
        aria-label="Sort rows"
        value={sort}
        onChange={(event) => {
          set({ sort: event.target.value, page: undefined });
        }}
      >
        <option value="">Default order</option>
        {declared.map(
          (column, index) =>
            withheld(column) === undefined && (
              <option key={column.name} value={sortName(column, index)}>
                {heading(column, index)}
              </option>
            ),
        )}
      </Select>
      <button
        className="mb-button"
        onClick={() => {
          set({ direction: descending ? "asc" : "desc" });
        }}
      >
        {descending ? "Descending" : "Ascending"}
      </button>
    </label>
  );
  // Until the frame has said whether its script listens, one that names
  // mb.onData keeps the room its controls will take, so the drawing stays put.
  const awaited =
    told && !listens && preview === undefined && refusal === false;
  /** The table's own controls and notes, where they stand beside a drawing. */
  const beside = (className: string, held: ReactNode) =>
    drawing === null ? (
      held
    ) : listens || awaited ? (
      <div className={listens ? className : `invisible ${className}`}>
        {held}
      </div>
    ) : null;
  // A picture has nothing to press, and a drawing alone never had controls in one.
  const bare = drawing !== null && !listens && preview !== undefined;
  const download =
    refusal !== false ? null : !csv ? (
      <DownloadCsv />
    ) : answer.data.csv === null ||
      openedCsv !== undefined ||
      stale !== undefined ? (
      <DownloadText
        name={`${label(text(inputs.rows))}.csv`}
        text={() =>
          csvWithNotes(
            tableCsv(answer.data, openedCsv, filters.whole?.end),
            liveColumns.missing,
          )
        }
        waits={
          stale !== undefined ||
          (openedCsv !== undefined &&
            (folded.isPending || folded.isPlaceholderData))
        }
      />
    ) : (
      <DownloadCsv
        csv={answer.data.csv}
        name={`${label(text(inputs.rows))}.csv`}
        // A picture's hidden link stays the server's.
        notes={preview === undefined ? liveColumns.missing : []}
      />
    );
  const view = (whole: boolean) => {
    // A phone has room for one row of these, with the first action in it.
    const row = phone && !whole && starts.length > 0;
    return (
      <div className="space-y-3" ref={whole ? undefined : box}>
        {/* Slide notes read the CSV link even when the controls are hidden. */}
        {!bare && (
          <div
            data-table-toolbar={!whole || undefined}
            className={
              staticGrouped ? "hidden" : "flex flex-wrap items-center gap-3"
            }
          >
            {beside(
              "contents",
              <>
                {splits.length > 0
                  ? buttons
                  : choices.length > 1 && (
                      <div className="min-w-0 max-w-full">
                        <fieldset
                          className="mb-segmented flex-wrap"
                          aria-label="Segments"
                        >
                          {choices.map((entry) => (
                            <button
                              key={entry.value}
                              aria-current={
                                segment === entry.value ? "page" : undefined
                              }
                              onClick={() => {
                                set({ segment: entry.value, page: undefined });
                              }}
                            >
                              {entry.title} (
                              {searched.filter(entry.matches).length})
                            </button>
                          ))}
                        </fieldset>
                      </div>
                    )}
                {!staticGrouped && pictured === undefined && dates}
                {breakdown !== undefined && (
                  <p role="status" className="sr-only">
                    {partsState}
                  </p>
                )}
                {breakdown !== undefined && (
                  <button
                    type="button"
                    className="mb-button"
                    onClick={() => {
                      setBlankToggled(false);
                      set({
                        open: undefined,
                        closed: undefined,
                        openall: allOpen ? undefined : "1",
                      });
                    }}
                  >
                    {allOpen ? "Close all" : "Open all"}
                  </button>
                )}
                {drawing !== null &&
                  !staticGrouped &&
                  inputs.sortable === true &&
                  sortBy}
                {inputs.search === true && (
                  <input
                    className="field min-w-0"
                    type="search"
                    aria-label="Search rows"
                    placeholder="Search rows"
                    value={term}
                    onChange={(event) => {
                      set({ search: event.target.value, page: undefined });
                    }}
                  />
                )}
              </>,
            )}
            <div
              className={
                row
                  ? PHONE_ROW
                  : "ml-auto flex min-w-0 flex-wrap items-center justify-end gap-2 empty:hidden"
              }
            >
              {drawing !== null && <BlockReach />}
              {row ? (
                <>
                  <BlockToolsHint />
                  <PhoneActions actions={starts} large={large}>
                    {download}
                  </PhoneActions>
                </>
              ) : (
                <>
                  {download}
                  {!whole && (
                    <>
                      <BlockToolsHint />
                      <LargeViewButton large={large} />
                      {starts.length > 0 && (
                        <div className="flex min-w-0 flex-wrap justify-end gap-2">
                          {startButtons}
                        </div>
                      )}
                    </>
                  )}
                </>
              )}
            </div>
          </div>
        )}
        {(staticGrouped || pictured !== undefined) && beside("", dates)}
        {/* A drawing alone follows neither, so its picture names neither. */}
        {(drawing === null || listens) && (
          <>
            {segment !== "" && chosenSegment !== undefined && (
              <PictureChoice>{chosenSegment.title}</PictureChoice>
            )}
            {term !== "" && (
              <PictureChoice>Rows matching “{term}”</PictureChoice>
            )}
          </>
        )}
        {(missingTotalNote || cappedNote || hiddenNote) &&
          beside(
            "space-y-3",
            <>
              {missingTotalNote}
              {cappedNote}
              {hiddenNote}
            </>,
          )}
        {drawing !== null && (
          <>
            {/* The last answer while another is read: a script may ignore
              `pending`, so the table itself says it is not the current one. */}
            <div
              aria-busy={stale !== undefined || undefined}
              data-table-stale={stale !== undefined || undefined}
              className={
                stale === undefined ? "space-y-3" : "space-y-3 opacity-50"
              }
            >
              {refusal}
              <div
                className={refusal === false ? undefined : UNSEEN}
                onPointerEnter={rowMenu.arm}
                onFocus={rowMenu.arm}
              >
                {drawing}
              </div>
              {totals !== undefined &&
                beside(
                  "mb-drawn-total",
                  <DataTable
                    label="Total"
                    matrix
                    give={whole ? undefined : give}
                    keep={!large.offered}
                    head={totalHead}
                  >
                    {totalRow}
                  </DataTable>,
                )}
            </div>
            {beside(
              "space-y-3",
              <>
                {partsNote}
                {drawnWarnings}
                {leftOut !== undefined && (
                  <p className="text-meta text-ink-secondary" data-parts-left>
                    {leftOut}
                  </p>
                )}
                {loadingRecords && <Loading what="row records" />}
                {/* The drawing shows its own rows; only a search says how many match. */}
                {stale !== undefined ? (
                  <Loading what="the table" />
                ) : (
                  term !== "" && (
                    <p className="text-meta text-ink-muted tabular-nums">
                      {rowCount}
                    </p>
                  )
                )}
              </>,
            )}
          </>
        )}
        {/* A table sorts by its headings, which a phone's cards hide. */}
        {drawing === null && !whole && !staticGrouped && sortBy}
        {drawing === null && (
          <DataTable
            label="Rows"
            matrix
            grouped={breakdown !== undefined}
            give={whole ? undefined : give}
            keep={!large.offered}
            onAway={whole ? undefined : setAway}
            head={head}
          >
            {shown.map((row, at) => {
              const page = rowPage(row);
              const name = text(row[key]);
              const id = `${foldId}-${whole ? "whole" : "block"}-${String(at)}`;
              const parts = `${rowName(row)} by ${partWords}`;
              const under = partsOf(row);
              const drawn = (
                <DataRow
                  key={name}
                  linked={page !== null}
                  menu={rowMenus.of(row, pressing(row) !== undefined)}
                  fold={
                    breakdown && {
                      open: isOpen(row),
                      label: parts,
                      // With every row open one state stands for all, under one.
                      controls: under === undefined ? undefined : id,
                      toggle: () => {
                        toggle(row);
                      },
                    }
                  }
                  cells={[
                    ...declared.map((column, index) =>
                      index === 0 && page !== null ? (
                        rowLink(page, cell(row, column, index), true)
                      ) : page === null ? (
                        rowCell(row, column, index)
                      ) : (
                        <RowPage key={column.name} value={page}>
                          {linkedCell(row, column, index)}
                        </RowPage>
                      ),
                    ),
                    ...liveColumns.cells(row),
                  ]}
                  actions={actions.length ? rowActions(row) : undefined}
                />
              );
              return breakdown === undefined ? (
                drawn
              ) : (
                <DataParts key={name} id={id} label={parts} row={drawn}>
                  {under}
                </DataParts>
              );
            })}
            {totals !== undefined &&
              (breakdown === undefined ? (
                totalRow
              ) : (
                <tbody role="rowgroup">{totalRow}</tbody>
              ))}
            {leftOut !== undefined && (
              <tbody role="rowgroup">
                <DataNote>
                  <p className="text-meta text-ink-secondary" data-parts-left>
                    {leftOut}
                  </p>
                </DataNote>
              </tbody>
            )}
          </DataTable>
        )}
        {/* A folded table's lines stand outside the fold. */}
        {(whole || !collapsed) && liveColumns.under}
        {drawing === null && loadingRecords && <Loading what="row records" />}
        {/* One page needs no pager, only its count. */}
        {drawing !== null ? null : last === 0 ? (
          <p className="text-meta text-ink-muted tabular-nums">
            {rowCount}
            {!whole && columns}
          </p>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            {[
              { label: "Previous", page: current - 1 },
              { label: "Next", page: current + 1 },
            ].map((step) => (
              <button
                className="mb-button"
                key={step.label}
                disabled={step.page < 0 || step.page > last}
                onClick={() => {
                  set({ page: String(step.page) });
                }}
              >
                {step.label}
              </button>
            ))}
            <span className="ml-1 text-meta text-ink-muted tabular-nums">
              {pageCount}
              {!whole && columns}
            </span>
          </div>
        )}
      </div>
    );
  };
  // A page drawn as a printed document returned above, so this is the screen;
  // a picture of the page (`preview`) shows the table whole.
  const collapsed = inputs.screen === "collapsed" && preview === undefined;
  return (
    <LargeBlock {...frame}>
      {(whole) => (
        <>
          {collapsed && !whole ? (
            <div className="space-y-3">
              <button
                type="button"
                className="mb-button print:hidden"
                aria-expanded={viewing}
                aria-controls={panel}
                // Named by the block's own heading, which starts with the words
                // the button shows.
                aria-label={`${viewing ? "Hide" : "View"} table: ${frame.title}`}
                onClick={() => {
                  setViewing(!viewing);
                }}
              >
                {viewing ? "Hide table" : "View table"}
              </button>
              <div
                id={panel}
                className={viewing ? undefined : "hidden print:block"}
              >
                {view(whole)}
              </div>
              {viewing ? liveColumns.under : liveColumns.left}
            </div>
          ) : (
            view(whole)
          )}
          {!whole && action !== null && action.viewer === privateViewer && (
            <ActionDrawer
              onSent={onSent}
              viewer={action.viewer}
              action={action.definition}
              entityKey={action.key}
              appVersion={action.appVersion}
              filled={action.filled}
              filledFormats={action.filledFormats}
              close={() => {
                setAction(null);
              }}
            />
          )}
          {!whole && rowMenu.element}
        </>
      )}
    </LargeBlock>
  );
}
