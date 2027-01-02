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
  name: string;
  /** What the row opens, a page or an app. */
  open: RowTarget | null;
  /** The table's own parts of it, which open in their place. */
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

/** How a row's choices are carried out; no `rows` where a number opens none. */
type RowActs = {
  open: (target: RowTarget) => void;
  rows?: ((target: RowsTarget) => void) | undefined;
  sheet: (view: RowSheetView) => void;
};

/** A row's menu, without the items that would do nothing; null where none is left. */
export function rowMenu(
  { name, open, parts, splits, rows, filter, metrics, start }: RowOffer,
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
        key: `split ${by.field}`,
        label: `Split by ${by.words}`,
        icon: SplitIcon,
        run: () => {
          acts.sheet({ name, by, metrics: split, start });
        },
      });
  const dated = metrics.filter((metric) => metric.dated);
  if (dated.length > 0)
    items.push({
      key: "trend",
      label: "Show over time",
      icon: ChartLine,
      run: () => {
        acts.sheet({ name, metrics: dated, start });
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
  return items.length === 0 ? null : { title: name, items };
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
  /** Whether a metric has the same total in every row, so its numbers are no row's own. */
  repeats: (column: TableColumn) => boolean;
  /** The rows behind a column's number, for the filters that find the row. */
  behind: (column: TableColumn, groups: RowsFilter[]) => RowsTarget | null;
  descriptors: Readonly<Record<string, PageMetricDescriptor>> | undefined;
};

/**
 * What finds a row, or null where nothing this reader may say does: a masked
 * value is a hash, which no row has.
 */
function found(row: TableRow, answer: TableAnswer, column: TableColumn) {
  const filters = rowFilters(row, answer, column.dataset);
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

/** What a row offers of its numbers: the rows behind one, and those the side sheet may read. */
export function rowNumbers(
  row: TableRow,
  at: number | undefined,
  { answer, columns, nameOf, shown, repeats, behind, descriptors }: RowsAsked,
): Pick<RowOffer, "rows" | "metrics" | "start"> {
  const main = answer.behind?.dataset;
  const numbers = columns.filter(
    (column) => column.kind === "metric" && shown(column),
  );
  const pointed = at === undefined ? undefined : columns[at];
  const start = pointed?.change?.of ?? pointed;
  // The number under the pointer first, then the table's own order.
  const rows = [
    ...numbers.filter((column) => column === start),
    ...numbers,
  ].flatMap((column) => {
    const filters = isNumber(row[column.name])
      ? found(row, answer, column)
      : null;
    return (filters && behind(column, filters)) ?? [];
  })[0];
  const metrics = numbers.flatMap((column): RowSheetMetric[] => {
    const dataset = column.dataset ?? main;
    const filters = found(row, answer, column);
    const own = filters && pageFilters(filters);
    if (
      dataset === undefined ||
      own === null ||
      repeats(column) ||
      // A text or a date metric has no line and no parts.
      !answer.rows.some((each) => isNumber(each[column.name]))
    )
      return [];
    const metric = figureMetric(column.name);
    const described = descriptors?.[`${dataset}.${metric}`];
    // A table of every date names no date of its own (`period: false`).
    const date =
      described === undefined
        ? answer.behind?.dates[dataset]
        : described.values?.date;
    return [
      {
        id: column.name,
        entry: {
          metric,
          dataset,
          ...(column.where !== undefined && { where: column.where }),
          ...(column.label !== undefined && { label: column.label }),
        },
        name: nameOf(column),
        dated: date != null,
        main: dataset === main,
        filters: own,
      },
    ];
  });
  return { rows: rows ?? null, metrics, start: start?.name };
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
 * The dimensions of the page's other filters that the table's dataset holds.
 * The dataset is read once, when the reader first comes to a row (`arm`).
 */
function useRowSplits({
  on,
  dataset,
  grouped,
  held,
}: {
  on: boolean;
  dataset: string | undefined;
  /** The dimensions the rows or their parts are grouped by. */
  grouped: readonly (string | undefined)[];
  /** The chosen values of each of the page's filters. */
  held: PageFilters["dimensions"];
}) {
  const host = useContext(RowFilterHostContext);
  const [armed, setArmed] = useState(false);
  const fields = on
    ? [
        ...new Set(
          (host?.filters ?? []).flatMap(({ name, kind, dimension }) =>
            kind === "dimension" &&
            dimension !== undefined &&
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
            .slice(0, SPLITS_MOST),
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
  grouped,
  filters,
  sheet: shared,
}: {
  on: boolean;
  dataset: string | undefined;
  grouped: readonly (string | undefined)[];
  filters: PageFilters;
  /** What every sheet of this table reads beside its row. */
  sheet: Pick<Parameters<typeof RowSheet>[0], "parameter" | "theme" | "inputs">;
}) {
  const { trigger, show, element } = useContextMenu();
  const list = useRowsOpener();
  const router = useRouter();
  const phone = usePhone();
  const splits = useRowSplits({
    on: drawn,
    dataset,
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
  const triggers = (offers: RowOffers): RowMenu["on"] => {
    const on = trigger(() => contentOf(offers(pointed.current.column)));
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
    /** The splits beside the table's own, as far as its dataset is known. */
    splits: splits.fields,
    /** A row's menu, for `DataRow`; `held` is whether its name is a button. */
    of: (offers: RowOffers, held: boolean): RowMenu | undefined => {
      if (!drawn) return undefined;
      const offer = offers();
      const content = contentOf(offer);
      if (offer === null || content === null) return undefined;
      return {
        on: triggers(offers),
        // A row with nothing to stop at takes the focus itself.
        stop:
          !held &&
          offer.open === null &&
          offer.parts === undefined &&
          (offer.rows === null || list === undefined),
        ...(phone && {
          button: <RowMenuButton content={content} show={show} arm={arm} />,
        }),
      };
    },
    /** Whether a row has a menu, its splits aside: they come later. */
    has: (offers: RowOffers): boolean => {
      const offer = drawn ? offers() : null;
      return contentOf(offer && { ...offer, splits: [] }) !== null;
    },
    /** A row's menu from a drawing of the table, at a place on the page. */
    open: (
      offers: RowOffers,
      at: { x: number; y: number },
      back: Element | null,
      restore: () => void,
    ): boolean => {
      const content = drawn ? contentOf(offers()) : null;
      return content !== null && show(content, at.x, at.y, back, restore);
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
  content,
  show,
  arm,
}: {
  content: MenuContent;
  show: ReturnType<typeof useContextMenu>["show"];
  arm: () => void;
}) {
  return (
    <button
      type="button"
      className="icon-button print:hidden"
      aria-label={`Actions for ${content.title}`}
      aria-haspopup="menu"
      onPointerDown={arm}
      onClick={(event) => {
        event.stopPropagation();
        const { currentTarget: button } = event;
        const { left, bottom } = button.getBoundingClientRect();
        show(content, left, bottom, button);
      }}
    >
      <Ellipsis size={18} aria-hidden="true" />
    </button>
  );
}
