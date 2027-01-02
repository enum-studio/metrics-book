import { useQuery } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { isDecimal } from "@metrics-book/charts";
import {
  figureMetric,
  type TableColumn,
} from "@metrics-book/charts/page-queries";
import {
  ArrowUpRight,
  ChartLine,
  Ellipsis,
  Filter,
  FilterX,
  Rows3,
  Split as SplitIcon,
} from "lucide-react";
import {
  lazy,
  Suspense,
  useContext,
  useEffect,
  useRef,
  useState,
  type SyntheticEvent,
} from "react";
import { datasetQuery, type Dataset } from "../../../catalog/dataset/queries";
import {
  useRowsOpener,
  type RowsFilter,
  type RowsTarget,
} from "../../../rows/open";
import {
  useContextMenu,
  type MenuContent,
  type MenuItem,
} from "../../../shell/context-menu";
import type { RowMenu } from "../../../shell/data-table";
import { LINK_CARD_TARGET } from "../../../shell/link-card";
import { usePhone } from "../../../shell/phone";
import { otherPageSearch } from "../../../url-state";
import type { PageFilters } from "../../filters";
import { HintsDrawn } from "../../hint";
import type { Unapplied } from "../../page-read";
import { PreviewIdentity } from "../../preview-context";
import { usePdfLayout, usePrintMode } from "../../print-mode";
import type { PageMetricDescriptor } from "../../data";
import type { RowTarget } from "../figure";
import { rowFilters, type TableAnswer, type TableRow } from "./data";
import type { RowFilter } from "./row-filter";
import { RowFilterHostContext } from "./row-filter-host";
import type { RowSheetMetric, RowSheetView } from "./row-sheet";

// The sheet's code arrives with the first split or trend, as its data does.
const RowSheet = lazy(() => import("./row-sheet"));

/** The most dimensions beside the table's own a row's menu offers to split by. */
export const SPLITS_MOST = 4;

/** A dimension a row can be split by, and its name in a sentence. */
export type RowSplit = { field: string; words: string };

/** What one row can be asked. What is null, empty or left out is not in its menu. */
export type RowOffer = {
  /** What the row's own value is called, as its first cell says it. */
  name: string;
  /** The row among the others, where `name` alone is not one row's. */
  title: string;
  /** What the row opens, a page or an app. */
  open: RowTarget | null;
  /** The table's own parts of it, which open in their place; none in a drawing, which may draw none. */
  parts?: { words: string; open: boolean; toggle: () => void } | undefined;
  splits: readonly RowSplit[];
  /** The number whose rows are listed. */
  rows: RowsTarget | null;
  filter?: RowFilter | undefined;
  /** What the side sheet reads, for a trend or a split. */
  metrics: readonly RowSheetMetric[];
  /** The one of them under the pointer, by its `id`. */
  start?: string | undefined;
};

/** What a row offers, for the number in a column or for its first one; null for no such row. */
export type RowOffers = (column?: number) => RowOffer | null;

/** What each row of a table offers. */
export type RowsOffers = (row: TableRow) => RowOffers;

/** What a split's key in the menu starts with. */
const SPLIT = "split ";

/** How a row's choices are carried out; no `rows` where a number opens none. */
type RowActs = {
  open: (target: RowTarget) => void;
  rows?: ((target: RowsTarget) => void) | undefined;
  sheet: (view: RowSheetView) => void;
};

/** A row's menu, without the items that would do nothing; null where none is left. */
export function rowMenu(
  { name, title, open, parts, splits, rows, filter, metrics, start }: RowOffer,
  acts: RowActs,
): MenuContent | null {
  const items: MenuItem[] = [];
  if (open !== null)
    items.push({
      key: "open",
      label: `Open ${name}`,
      icon: ArrowUpRight,
      run: () => {
        acts.open(open);
      },
    });
  if (parts !== undefined)
    items.push({
      key: "parts",
      label: parts.open
        ? `Close the split by ${parts.words}`
        : `Split by ${parts.words}`,
      icon: SplitIcon,
      run: parts.toggle,
    });
  // A split is of the table's main dataset, so of its metrics alone.
  const split = metrics.filter(({ main }) => main);
  if (split.length > 0)
    for (const by of splits)
      items.push({
        key: `${SPLIT}${by.field}`,
        label: `Split by ${by.words}`,
        icon: SplitIcon,
        run: () => {
          acts.sheet({ by, metrics: split, start });
        },
      });
  const dated = metrics.filter((metric) => metric.dated);
  if (dated.length > 0)
    items.push({
      key: "trend",
      label: "Show over time",
      icon: ChartLine,
      run: () => {
        acts.sheet({ metrics: dated, start });
      },
    });
  const list = acts.rows;
  if (rows !== null && list !== undefined)
    items.push({
      key: "rows",
      label: `Show the rows behind ${rows.label}`,
      icon: Rows3,
      run: () => {
        list(rows);
      },
    });
  if (filter !== undefined && !filter.stays)
    items.push({
      key: "filter",
      label: filter.pressed
        ? "Remove this filter"
        : `Filter the page to ${name}`,
      icon: filter.pressed ? FilterX : Filter,
      run: filter.press,
    });
  return items.length === 0 ? null : { title, items };
}

/** A metric value a chart or a list of rows can be of: a number, or decimal text. */
const isNumber = (value: unknown) =>
  (typeof value === "number" && Number.isFinite(value)) ||
  (typeof value === "string" && isDecimal(value));

/** A table as its rows' menus read it. */
export type RowsAsked = {
  answer: TableAnswer;
  columns: readonly TableColumn[];
  nameOf: (column: TableColumn) => string;
  /** Whether a metric column's numbers are this reader's to see. */
  shown: (column: TableColumn) => boolean;
  /** What a metric does not follow of its page (`useReach`). */
  reach: (column: TableColumn) => readonly Unapplied[];
  /** The rows behind a column's number, for the filters that find the row. */
  behind: (column: TableColumn, groups: RowsFilter[]) => RowsTarget | null;
  descriptors: Readonly<Record<string, PageMetricDescriptor>> | undefined;
  /** What a row is called where these filters find it. */
  called: (row: TableRow, filters: readonly RowsFilter[]) => string;
  /** The table reads every date, and so does a split of its row (`period: false`, `dates: all`). */
  undated: boolean;
};

/**
 * What finds a row, for the numbers of a dataset or of the table's own, or null
 * where nothing this reader may say does: a masked value is a hash, which no row
 * has.
 */
export function found(row: TableRow, answer: TableAnswer, dataset?: string) {
  const filters = rowFilters(row, answer, dataset);
  return filters === null ||
    filters.some(({ field }) => answer.masked?.includes(field) === true)
    ? null
    : filters;
}

/** The same as the filter bar says it, a number as its text; null for a row without a value. */
function pageFilters(filters: RowsFilter[]): RowSheetMetric["filters"] | null {
  const own = filters.flatMap((filter) => {
    const [value] = filter.operator === "is" ? filter.values : [];
    return value === undefined || value === ""
      ? []
      : [
          {
            field: filter.field,
            operator: "is",
            values: [typeof value === "number" ? String(value) : value],
          },
        ];
  });
  return own.length === filters.length ? own : null;
}

/**
 * A metric column as the side sheet may read it for any row, or null. What the
 * sheet shows is the row's own number looked at further, so a metric is left
 * out unless it is known that
 * - one row's number is the metric filtered to that row (`row.own` of its
 *   descriptor): a share of a total is 100% of itself once the page holds
 *   nothing else;
 * - the sheet reads it on the date the table did, which reads each dataset on
 *   one date, where the sheet reads a metric on its own. A table of every date
 *   reads none on a date, so no line over the page's period is of its number;
 * - it is not the same total in every row, so that its numbers are some row's.
 */
function sheetMetric(
  column: TableColumn,
  { answer, nameOf, reach, descriptors, undated }: RowsAsked,
): Omit<RowSheetMetric, "filters" | "row"> | null {
  const main = answer.behind?.dataset;
  const dataset = column.dataset ?? main;
  if (dataset === undefined) return null;
  const metric = figureMetric(column.name);
  const described = descriptors?.[`${dataset}.${metric}`];
  if (described?.row?.own !== true) return null;
  const date = described.values?.date ?? null;
  if (!undated && date !== (answer.behind?.dates[dataset] ?? null)) return null;
  const unapplied = reach(column);
  if (
    unapplied.some(({ kind }) => kind === "rows") ||
    // A text or a date metric has no line and no parts.
    !answer.rows.some((each) => isNumber(each[column.name]))
  )
    return null;
  return {
    id: column.name,
    entry: {
      metric,
      dataset,
      ...(column.where !== undefined && { where: column.where }),
      ...(column.label !== undefined && { label: column.label }),
    },
    name: nameOf(column),
    dated: !undated && date !== null,
    main: dataset === main,
    unapplied,
  };
}

/**
 * What the rows of a table offer of their numbers: the rows behind one, and
 * those the side sheet may read. What holds for a column is worked out once,
 * when the first row asks; a row adds what finds it.
 */
export function rowsNumbers(
  asked: RowsAsked,
): (
  row: TableRow,
  at?: number,
) => Pick<RowOffer, "rows" | "metrics" | "start"> {
  const { answer, columns, shown, behind, descriptors, called } = asked;
  const main = answer.behind?.dataset;
  const once = () => {
    const numbers = columns.filter(
      (column) => column.kind === "metric" && shown(column),
    );
    return {
      // A number the api never lists rows for has none here. One the page is
      // told nothing of may have some: its rows panel says what it cannot do.
      listed: numbers.filter((column) => {
        const described =
          descriptors?.[
            `${column.dataset ?? main ?? ""}.${figureMetric(column.name)}`
          ];
        return described === undefined || described.row?.listed === true;
      }),
      sheet: numbers.flatMap((column) => {
        const metric = sheetMetric(column, asked);
        return metric === null ? [] : [{ column, metric }];
      }),
    };
  };
  let known: ReturnType<typeof once> | undefined;
  return (row, at) => {
    const { listed, sheet } = (known ??= once());
    const pointed = at === undefined ? undefined : columns[at];
    const start = pointed?.change?.of ?? pointed;
    const rowsOf = (column: TableColumn) => {
      const filters = isNumber(row[column.name])
        ? found(row, answer, column.dataset)
        : null;
      return filters && behind(column, filters);
    };
    let rows: RowsTarget | null = null;
    // The number under the pointer first, then the table's own order.
    for (const column of [
      ...listed.filter((each) => each.name === start?.name),
      ...listed,
    ]) {
      rows = rowsOf(column);
      if (rows !== null) break;
    }
    return {
      rows,
      metrics: sheet.flatMap(({ column, metric }) => {
        const filters = found(row, answer, column.dataset);
        const own = filters && pageFilters(filters);
        return filters === null || own === null
          ? []
          : [{ ...metric, row: called(row, filters), filters: own }];
      }),
      start: start?.name,
    };
  };
}

/** Whether a dataset holds this field, and this reader sees its values. */
const holdsField = (
  { dimensions, models }: Pick<Dataset, "dimensions" | "models">,
  field: string,
) =>
  dimensions.some(({ name }) => name === field) ||
  models.some((model) =>
    model.fields.some(
      ({ name, masked }) =>
        `${model.name}.${name}` === field && masked !== true,
    ),
  );

/**
 * The dimensions of the page's other filters that the table's dataset holds,
 * after the table's own where its drawing cannot be trusted to draw the parts.
 * The dataset is read once, when the reader first comes to a row (`arm`).
 */
function useRowSplits({
  on,
  dataset,
  own,
  grouped,
  held,
}: {
  on: boolean;
  dataset: string | undefined;
  /** The table's own `breakdown`, where the sheet splits by it. */
  own: string | undefined;
  /** The dimensions the rows or their parts are grouped by. */
  grouped: readonly (string | undefined)[];
  /** The chosen values of each of the page's filters. */
  held: PageFilters["dimensions"];
}) {
  const host = useContext(RowFilterHostContext);
  const [armed, setArmed] = useState(false);
  const fields = on
    ? [
        ...(own === undefined ? [] : [own]),
        ...new Set(
          (host?.filters ?? []).flatMap(({ name, kind, dimension }) =>
            kind === "dimension" &&
            dimension !== undefined &&
            dimension !== own &&
            !grouped.includes(dimension) &&
            // Held to one value, it has no parts to show.
            held[name]?.length !== 1
              ? [dimension]
              : [],
          ),
        ),
      ]
    : [];
  const asks = armed && dataset !== undefined && fields.length > 0;
  const known = useQuery({
    ...datasetQuery(dataset ?? ""),
    ...(!asks && { enabled: false }),
  }).data;
  return {
    arm: () => {
      if (!armed && fields.length > 0) setArmed(true);
    },
    fields:
      known === undefined
        ? []
        : fields
            .filter((field) => holdsField(known, field))
            .slice(0, SPLITS_MOST + (own === undefined ? 0 : 1)),
  };
}

/** Whether rows have a menu here: never in a file, a picture or a presentation. */
export function useRowMenuDrawn(menu: unknown): boolean {
  const drawn = useContext(HintsDrawn);
  const previewed = useContext(PreviewIdentity) !== undefined;
  const print = usePrintMode() !== null;
  const pdf = usePdfLayout();
  return menu !== false && drawn && !previewed && !print && !pdf;
}

/** Whether a point lies on text the reader has selected. */
function onSelection(x: number, y: number): boolean {
  const selection = window.getSelection();
  if (selection === null || selection.isCollapsed) return false;
  return Array.from({ length: selection.rangeCount }, (_, index) =>
    selection.getRangeAt(index),
  ).some((range) =>
    [...range.getClientRects()].some(
      (box) =>
        x >= box.left && x <= box.right && y >= box.top && y <= box.bottom,
    ),
  );
}

/**
 * Whether the reader is after the browser's own menu: in a field, or on a link
 * that is not the row's. The row's own link gives way: it lies over the whole
 * row (link-card.css), so a row that opens a page would never show this menu.
 * Cmd-click and the middle button still open it in a new tab.
 */
function browsersOwn(target: Element, row: Element): boolean {
  if (target.closest("input, textarea, select, [contenteditable]") !== null)
    return true;
  const link = target.closest("a[href]");
  return (
    link !== null &&
    link.getAttribute("href") !==
      row.querySelector(`a.${LINK_CARD_TARGET}`)?.getAttribute("href")
  );
}

/** The column a cell of this row stands in, its name's the first. */
function columnAt(target: Element, row: Element): number | undefined {
  const cell = target.closest("th, td");
  const at = cell === null ? -1 : [...row.children].indexOf(cell);
  return at < 0 ? undefined : at;
}

/** The menus of a table's rows, and the side sheet they open. */
export function useRowMenu({
  on: drawn,
  dataset,
  own,
  grouped,
  filters,
  sheet: shared,
}: {
  on: boolean;
  dataset: string | undefined;
  own: string | undefined;
  grouped: readonly (string | undefined)[];
  filters: PageFilters;
  /** What every sheet of this table reads beside its row. */
  sheet: Pick<Parameters<typeof RowSheet>[0], "parameter" | "theme">;
}) {
  const { trigger, show, add, open: shown, element } = useContextMenu();
  const list = useRowsOpener();
  const router = useRouter();
  const phone = usePhone();
  const splits = useRowSplits({
    on: drawn,
    dataset,
    own,
    grouped,
    held: filters.dimensions,
  });
  const { arm } = splits;
  const [sheet, setSheet] = useState<
    (RowSheetView & { filters: PageFilters }) | null
  >(null);
  // Kept over a render between the press and the menu it opens.
  const pointed = useRef<{ column: number | undefined; selected: boolean }>({
    column: undefined,
    selected: false,
  });
  const contentOf = (offer: RowOffer | null) =>
    offer === null
      ? null
      : rowMenu(offer, {
          open: (target) => {
            // An app's address is followed as written, so its key stays one segment.
            if (typeof target !== "string") router.history.push(target.href);
            else
              void router.navigate({
                to: "/pages/$",
                params: { _splat: target },
                search: (previous) => otherPageSearch(previous),
              });
          },
          rows:
            list &&
            ((target) => {
              list(target, null);
            }),
          sheet: (view) => {
            setSheet({ ...view, filters });
          },
        });
  /** The row and the column the menu stands open for, or last did. */
  const asked = useRef<{ row: TableRow; column: number | undefined }>(null);
  const latest = useRef<{ contentOf: typeof contentOf; offers: RowsOffers }>({
    contentOf,
    offers: () => () => null,
  });
  latest.current.contentOf = contentOf;
  /**
   * A row's menu as the table stands now: a finger is held for half a second,
   * in which the row's dataset may have come.
   */
  const contentNow = (row: TableRow, column?: number) => {
    asked.current = { row, column };
    const { contentOf: content, offers } = latest.current;
    return content(offers(row)(column));
  };
  // The dataset came while the menu stood open: its splits go last, so nothing
  // moves from under a pointer or a finger.
  const late = splits.fields.join("\n");
  useEffect(() => {
    const on = asked.current;
    if (!shown || late === "" || on === null) return;
    const { contentOf: content, offers } = latest.current;
    add(
      (content(offers(on.row)(on.column))?.items ?? []).filter(({ key }) =>
        key.startsWith(SPLIT),
      ),
    );
  }, [late, shown, add]);
  const triggers = (row: TableRow): RowMenu["on"] => {
    const on = trigger(() => contentNow(row, pointed.current.column));
    /** What a press is on, where the row itself holds it. */
    const targetOf = ({ target, currentTarget }: SyntheticEvent) =>
      target instanceof Element && currentTarget.contains(target)
        ? target
        : undefined;
    return {
      ...on,
      onPointerEnter: arm,
      onFocus: arm,
      onPointerDown: (event) => {
        arm();
        const target = targetOf(event);
        if (target === undefined) return;
        const { currentTarget: row, clientX, clientY } = event;
        pointed.current = {
          column: columnAt(target, row),
          // Asked now: some browsers select the word under the pointer before
          // they tell of the menu.
          selected: onSelection(clientX, clientY),
        };
        if (!browsersOwn(target, row)) on.onPointerDown(event);
      },
      onContextMenu: (event) => {
        const target = targetOf(event);
        const { selected } = pointed.current;
        pointed.current.selected = false;
        if (
          target === undefined ||
          selected ||
          browsersOwn(target, event.currentTarget)
        )
          return;
        pointed.current.column = columnAt(target, event.currentTarget);
        on.onContextMenu(event);
      },
      onKeyDown: (event) => {
        const target = targetOf(event);
        if (
          target === undefined ||
          target.closest("input, textarea, select") !== null
        )
          return;
        pointed.current.column = columnAt(target, event.currentTarget);
        on.onKeyDown(event);
      },
    };
  };
  return {
    /** The splits in the side sheet, as far as the table's dataset is known. */
    splits: splits.fields,
    /** The menus of these rows, by what each offers. */
    for: (offers: RowsOffers) => {
      latest.current.offers = offers;
      return {
        /** A row's menu, for `DataRow`; `held` is whether its name is a button. */
        of: (row: TableRow, held: boolean): RowMenu | undefined => {
          const offer = drawn ? offers(row)() : null;
          const content = contentOf(offer);
          if (offer === null || content === null) return undefined;
          return {
            on: triggers(row),
            // A row with nothing to stop at takes the focus itself.
            stop:
              !held &&
              offer.open === null &&
              offer.parts === undefined &&
              (offer.rows === null || list === undefined),
            ...(phone && {
              button: (
                <RowMenuButton
                  title={content.title}
                  open={(at, back) => {
                    const now = contentNow(row);
                    if (now !== null) show(now, at.x, at.y, back);
                  }}
                  arm={arm}
                />
              ),
            }),
          };
        },
        /** Whether a row has a menu, its splits aside: they come later. */
        has: (row: TableRow): boolean => {
          const offer = drawn ? offers(row)() : null;
          return contentOf(offer && { ...offer, splits: [] }) !== null;
        },
        /** A row's menu from a drawing of the table, at a place on the page. */
        open: (
          row: TableRow,
          at: { x: number; y: number },
          back: Element | null,
          restore: () => void,
        ): boolean => {
          // A finger or the keyboard in the frame passes nothing on the page.
          arm();
          const content = drawn ? contentNow(row) : null;
          return (
            content !== null && show(content, at.x, at.y, back, { restore })
          );
        },
      };
    },
    arm,
    element: drawn && (
      <>
        {element}
        {sheet !== null && (
          <Suspense fallback={null}>
            <RowSheet
              {...shared}
              {...sheet}
              close={() => {
                setSheet(null);
              }}
            />
          </Suspense>
        )}
      </>
    ),
  };
}

/** The same menu from a button at the end of a row's name, on a phone. */
function RowMenuButton({
  title,
  open,
  arm,
}: {
  title: string;
  open: (at: { x: number; y: number }, back: Element) => void;
  arm: () => void;
}) {
  return (
    <button
      type="button"
      className="icon-button print:hidden"
      aria-label={`Actions for ${title}`}
      aria-haspopup="menu"
      onPointerDown={arm}
      onClick={(event) => {
        event.stopPropagation();
        const { currentTarget: button } = event;
        const { left, bottom } = button.getBoundingClientRect();
        open({ x: left, y: bottom }, button);
      }}
    >
      <Ellipsis size={18} aria-hidden="true" />
    </button>
  );
}
