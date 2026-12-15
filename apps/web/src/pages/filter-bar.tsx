import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Check, ChevronDown, ListFilter, Plus, X } from "lucide-react";
import {
  type ReactNode,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { ApiError } from "../api/client";
import { Popover } from "../shell/popover";
import { RefusalState } from "../shell/states";
import { readable, sentence } from "../shell/text";
import { treeQuery } from "../api/catalog";
import { optionsQuery, type Page } from "./data";
import { useEntityName } from "./entity";
import {
  COMPARES,
  PERIODS,
  dimensionDefault,
  type FilterSearch,
  type PageFilters,
  type ShellFilter,
} from "./filters";

/**
 * Another part of the app drives the bar without importing it (the command
 * menu, a shortcut): `window.dispatchEvent(new CustomEvent(FILTER_COMMAND,
 * { detail: { action } }))`. The bar does nothing when its page lacks the filter.
 */
export const FILTER_COMMAND = "mb:filter-command";
export type FilterCommand = "add-filter" | "toggle-compare" | "open-period";

/** Which list is open: a filter's name, or "add" for "+ Filter". */
type Menu = string | null;

/**
 * Every control writes the URL: a link carries the view, and the back button
 * undoes a change. A filter set to nothing leaves the URL, unless it is a
 * dimension that opens on a default: it stays as `country=`, which says the
 * reader cleared it, where a missing key would bring the default back.
 */
function useSetFilter() {
  const navigate = useNavigate({ from: "/pages/$" });
  return (filter: ShellFilter, value: string | string[]) =>
    navigate({
      search: (previous: FilterSearch) => {
        const rest = Object.fromEntries(
          Object.entries(previous).filter(([key]) => key !== filter.name),
        );
        if (value.length > 0) return { ...rest, [filter.name]: value };
        return dimensionDefault(filter).length > 0
          ? { ...rest, [filter.name]: "" }
          : rest;
      },
      resetScroll: false,
    });
}

/** A period or a comparison: a chip that opens its choices. */
function ChoiceChip({
  filter,
  allowed,
  value,
  open,
  setOpen,
}: {
  filter: ShellFilter;
  allowed: readonly string[];
  value: string;
  open: boolean;
  setOpen: (open: boolean) => void;
}) {
  const set = useSetFilter();
  const anchor = useRef<HTMLButtonElement>(null);
  const name = sentence(filter.name);
  return (
    <>
      <button
        ref={anchor}
        type="button"
        className="chip"
        data-filter={filter.name}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`${name}: ${sentence(value)}`}
        onClick={() => {
          setOpen(!open);
        }}
      >
        <span className="chip-k">{name}</span>
        <span className="chip-v">{sentence(value)}</span>
        <ChevronDown size={14} aria-hidden="true" />
      </button>
      <Popover
        anchor={anchor}
        open={open}
        title={name}
        onClose={() => {
          setOpen(false);
        }}
      >
        {allowed.map((each) => (
          <button
            key={each}
            type="button"
            className="opt-row"
            aria-pressed={each === value}
            onClick={() => {
              setOpen(false);
              void set(filter, each);
            }}
          >
            <span>{sentence(each)}</span>
            {each === value && (
              <Check size={16} aria-hidden="true" className="opt-check" />
            )}
          </button>
        ))}
      </Popover>
    </>
  );
}

function Currency({ filter, value }: { filter: ShellFilter; value: string }) {
  const set = useSetFilter();
  return (
    <label className="flex min-w-0 items-center gap-1.5">
      <span className="text-meta text-ink-muted">{sentence(filter.name)}</span>
      <input
        aria-label={sentence(filter.name)}
        className="field w-20 uppercase"
        value={value}
        maxLength={3}
        onChange={(event) => {
          void set(filter, event.target.value.toUpperCase());
        }}
      />
    </label>
  );
}

/** A searchable list of the dimension's values, several at once. */
function ValueList({
  filter,
  chosen,
}: {
  filter: ShellFilter;
  chosen: readonly string[];
}) {
  const set = useSetFilter();
  const [search, setSearch] = useState("");
  const tree = useQuery(treeQuery);
  const datasets = tree.data?.datasets.map((each) => each.name) ?? [];
  const options = useQuery({
    ...optionsQuery(filter.dimension ?? "", datasets),
    enabled: tree.data !== undefined,
  });
  const shown = (options.data ?? []).filter((each) =>
    each.toLowerCase().includes(search.toLowerCase()),
  );
  const error = tree.error ?? options.error;
  return (
    <>
      <input
        type="search"
        className="field pop-search"
        aria-label={`Search ${sentence(filter.name)}`}
        placeholder="Search"
        value={search}
        onChange={(event) => {
          setSearch(event.target.value);
        }}
      />
      {error instanceof ApiError && <RefusalState error={error} />}
      {options.isPending && error === null && (
        <p role="status" className="pop-note">
          Loading values
        </p>
      )}
      {options.data?.length === 0 && (
        <p className="pop-note">No values to choose from.</p>
      )}
      {options.data !== undefined &&
        options.data.length > 0 &&
        shown.length === 0 && <p className="pop-note">No value matches.</p>}
      {shown.map((each) => (
        <label key={each} title={each} className="opt-row">
          <input
            type="checkbox"
            checked={chosen.includes(each)}
            onChange={(event) => {
              void set(
                filter,
                event.target.checked
                  ? [...chosen, each]
                  : chosen.filter((value) => value !== each),
              );
            }}
          />
          <span className="min-w-0 truncate">{readable(each)}</span>
        </label>
      ))}
    </>
  );
}

/** What a set dimension reads as on its chip. */
function chosenText(chosen: readonly string[]): string {
  return chosen.length === 1
    ? readable(chosen[0] ?? "")
    : `${String(chosen.length)} chosen`;
}

/** A set dimension: the chip opens its values, the cross removes the filter. */
function DimensionChip({
  filter,
  chosen,
  open,
  setOpen,
  removed,
}: {
  filter: ShellFilter;
  chosen: readonly string[];
  open: boolean;
  setOpen: (open: boolean) => void;
  /** Where focus goes once the chip, and its cross, are gone. */
  removed: RefObject<HTMLElement | null>;
}) {
  const set = useSetFilter();
  const anchor = useRef<HTMLButtonElement>(null);
  const name = sentence(filter.name);
  return (
    <span className="chip on dim-chip" data-filter={filter.name}>
      <button
        ref={anchor}
        type="button"
        className="dim-open"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`${name} is ${chosen.map(readable).join(" or ")}. Change`}
        title={chosen.length === 1 ? chosen[0] : undefined}
        onClick={() => {
          setOpen(!open);
        }}
      >
        <span className="chip-k">{name}</span>
        <span className="chip-v">{chosenText(chosen)}</span>
      </button>
      <button
        type="button"
        className="dim-x"
        aria-label={`Remove the ${name.toLowerCase()} filter`}
        onClick={() => {
          setOpen(false);
          removed.current?.focus();
          void set(filter, []);
        }}
      >
        <X size={13} aria-hidden="true" />
      </button>
      <Popover
        anchor={anchor}
        open={open}
        title={name}
        onClose={() => {
          setOpen(false);
        }}
      >
        <ValueList filter={filter} chosen={chosen} />
      </Popover>
    </span>
  );
}

/** "+ Filter": the page's declared dimension filters that are not set, then the chosen one's values. */
function AddFilter({
  anchor,
  dimensions,
  chosen,
  open,
  setOpen,
}: {
  anchor: RefObject<HTMLButtonElement | null>;
  dimensions: readonly ShellFilter[];
  chosen: Readonly<Record<string, readonly string[]>>;
  open: boolean;
  setOpen: (open: boolean) => void;
}) {
  const [picked, setPicked] = useState<ShellFilter | null>(null);
  // However the list closes (Escape, outside, a shortcut), it opens on the dimensions again.
  if (!open && picked !== null) setPicked(null);
  const free = dimensions.filter(
    (filter) => (chosen[filter.name] ?? []).length === 0,
  );
  const close = () => {
    setOpen(false);
  };
  return (
    <>
      <button
        ref={anchor}
        type="button"
        className="chip chip-add"
        data-filter-add
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-keyshortcuts="F"
        onClick={() => {
          if (open) close();
          else setOpen(true);
        }}
      >
        <Plus size={14} aria-hidden="true" />
        Filter
      </button>
      <Popover
        anchor={anchor}
        open={open}
        title={picked === null ? "Add a filter" : sentence(picked.name)}
        view={picked?.name}
        onClose={close}
      >
        {picked !== null ? (
          <ValueList filter={picked} chosen={chosen[picked.name] ?? []} />
        ) : free.length === 0 ? (
          <p className="pop-note">
            Every filter is already in use. Change one from its chip.
          </p>
        ) : (
          free.map((filter) => (
            <button
              key={filter.name}
              type="button"
              className="opt-row"
              data-filter-option={filter.name}
              onClick={() => {
                setPicked(filter);
              }}
            >
              <ListFilter size={16} aria-hidden="true" />
              <span>{sentence(filter.name)}</span>
            </button>
          ))
        )}
      </Popover>
    </>
  );
}

/** The comparison a toggle turns back on: the shell's default unless that is none. */
function compareOn(filter: ShellFilter): string {
  const fallback = COMPARES.find(
    (each) => each === filter.default && each !== "none",
  );
  return fallback ?? "prior_period";
}

/**
 * Marks the bar while it sticks under the top, so it gains its shadow, the page's
 * title and, under glass, the material. Only while it is sticky: below `sm` it
 * scrolls away under the phone bar, and glass there would be glass on glass (K10).
 * The computed position follows the `sm:sticky` class, so the two cannot drift.
 */
function useStuck(
  sentinel: RefObject<HTMLDivElement | null>,
  bar: RefObject<HTMLFieldSetElement | null>,
) {
  const [stuck, setStuck] = useState(false);
  useEffect(() => {
    const mark = sentinel.current;
    const element = bar.current;
    if (
      mark === null ||
      element === null ||
      typeof IntersectionObserver === "undefined"
    )
      return;
    // Reading the bar's style while the page is still being drawn lays the
    // whole page out early, and again once the rest is in. After the next
    // frame the layout is done and the read costs nothing. A page that has
    // just opened starts at its top, where the bar is not stuck.
    let stop: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const frame = requestAnimationFrame(() => {
      timer = setTimeout(() => {
        stop = watchStuck(mark, element, setStuck);
      });
    });
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
      stop?.();
    };
  }, [sentinel, bar]);
  return stuck;
}

/** Tells `setStuck` whether the bar sticks under the top; returns its stop. */
function watchStuck(
  mark: HTMLDivElement,
  element: HTMLFieldSetElement,
  setStuck: (stuck: boolean) => void,
) {
  const top = Math.ceil(Number.parseFloat(getComputedStyle(element).top)) || 0;
  const observer = new IntersectionObserver(
    ([entry]) => {
      if (entry !== undefined)
        setStuck(
          getComputedStyle(element).position === "sticky" &&
            !entry.isIntersecting &&
            entry.boundingClientRect.top <= top + 1,
        );
    },
    { rootMargin: `${String(-top - 1)}px 0px 0px 0px`, threshold: 0 },
  );
  observer.observe(mark);
  // A resize across `sm` turns sticky on or off without the mark crossing the
  // line, so the observer stays quiet: decide again from where things are.
  const resized = () => {
    const edge = mark.getBoundingClientRect();
    setStuck(
      getComputedStyle(element).position === "sticky" &&
        edge.bottom <= top + 1 &&
        edge.top <= top + 1,
    );
  };
  window.addEventListener("resize", resized);
  return () => {
    observer.disconnect();
    window.removeEventListener("resize", resized);
  };
}

/**
 * Puts the page's own filters back to how it opens; shown only while one is
 * changed. Where a dimension opens on a default this brings it back, so the
 * button says Reset rather than Clear.
 */
function ClearFiltersButton({
  clear,
  resets,
}: {
  clear: () => void;
  resets: boolean;
}) {
  return (
    <button
      type="button"
      className="inline-flex min-h-8 shrink-0 cursor-pointer items-center border-0 bg-transparent px-2 text-meta text-ink-secondary underline decoration-border underline-offset-3 hover:text-ink pointer-coarse:min-h-(--tap)"
      onClick={clear}
    >
      {resets ? "Reset filters" : "Clear filters"}
    </button>
  );
}

/**
 * The shell's filters in order, each with its default. The page's `filters`
 * list hides the rest, and an entity page's parameter is a chip no control
 * changes; under the title's switcher it shows only once the bar sticks.
 * Period and comparison are chips that open their choices; a declared dimension
 * shows as a chip once set, and "+ Filter" offers the ones that are not.
 * `clear` adds Clear filters after them while a filter is set, and `trailing`
 * ends the bar.
 */
export function FilterBar({
  filters,
  page,
  values,
  compact = false,
  clear,
  trailing,
}: {
  filters: readonly ShellFilter[];
  page: Pick<Page, "filters" | "parameter" | "title">;
  values: PageFilters;
  compact?: boolean;
  /** Clears the page's own filters; passed only while one is set. */
  clear?: () => void;
  /** Shown at the bar's end, such as the page's freshness. */
  trailing?: ReactNode;
}) {
  const set = useSetFilter();
  const entity = useEntityName(page.parameter);
  const switched = compact && page.parameter?.choices !== undefined;
  const [menu, setMenu] = useState<Menu>(null);
  const sentinel = useRef<HTMLDivElement>(null);
  const bar = useRef<HTMLFieldSetElement>(null);
  const stuck = useStuck(sentinel, bar);
  const shown = filters.filter((filter) => page.filters.includes(filter.name));
  const dimensions = shown.filter((filter) => filter.kind === "dimension");
  const period = shown.find((filter) => filter.kind === "period");
  const compare = shown.find((filter) => filter.kind === "compare");

  const add = useRef<HTMLButtonElement>(null);
  // The command listener subscribes once and reads the latest values from here.
  const latest = useRef({ compare, dimensions, period, set, values });
  useLayoutEffect(() => {
    latest.current = { compare, dimensions, period, set, values };
  });

  useEffect(() => {
    const command = (event: Event) => {
      const { compare, dimensions, period, set, values } = latest.current;
      const detail: unknown =
        event instanceof CustomEvent ? event.detail : undefined;
      const action: unknown =
        typeof detail === "object" && detail !== null
          ? Reflect.get(detail, "action")
          : undefined;
      if (action === "open-period" && period !== undefined)
        setMenu(period.name);
      else if (action === "add-filter" && dimensions.length > 0) setMenu("add");
      else if (action === "toggle-compare" && compare !== undefined)
        void set(
          compare,
          values.compare === "none" ? compareOn(compare) : "none",
        );
    };
    window.addEventListener(FILTER_COMMAND, command);
    return () => {
      window.removeEventListener(FILTER_COMMAND, command);
    };
  }, []);

  if (
    compact &&
    shown.length === 0 &&
    (page.parameter === null || switched) &&
    trailing === undefined
  )
    return null;
  const opener = (name: string) => (open: boolean) => {
    setMenu(open ? name : null);
  };
  return (
    <>
      <div ref={sentinel} data-filter-sentinel aria-hidden="true" />
      <fieldset
        ref={bar}
        data-stuck={stuck ? "" : undefined}
        data-material-layer={stuck ? "bar" : undefined}
        className={`z-10 m-0 flex min-w-0 flex-wrap items-center gap-2 border-0 border-b border-border bg-surface py-2 sm:sticky sm:top-[calc(var(--viewing-bar)+var(--top-bar))] lg:top-(--viewing-bar) ${compact ? "page-filters mb-(--density-gap) px-0" : "-mx-(--sheet-pad-x) -mt-(--sheet-pad-top) mb-4 px-(--sheet-pad-x)"}`}
      >
        <legend className="sr-only">Filters</legend>
        <span className="filter-bar-title mr-2" aria-hidden="true">
          {page.title}
        </span>
        {page.parameter !== null && (
          <span
            className={`chip cursor-default hover:bg-state-hover ${switched ? "filter-bar-entity" : ""}`}
          >
            <span className="chip-k">{sentence(page.parameter.name)}</span>
            <span
              className="chip-v"
              data-parameter
              title={page.parameter.value}
            >
              {entity}
            </span>
          </span>
        )}
        {shown.map((filter) =>
          filter.kind === "period" ? (
            <ChoiceChip
              key={filter.name}
              filter={filter}
              allowed={PERIODS}
              value={values.period}
              open={menu === filter.name}
              setOpen={opener(filter.name)}
            />
          ) : filter.kind === "compare" ? (
            <ChoiceChip
              key={filter.name}
              filter={filter}
              allowed={COMPARES}
              value={values.compare}
              open={menu === filter.name}
              setOpen={opener(filter.name)}
            />
          ) : filter.kind === "currency" ? (
            <Currency
              key={filter.name}
              filter={filter}
              value={values.currency ?? ""}
            />
          ) : (values.dimensions[filter.name] ?? []).length > 0 ? (
            <DimensionChip
              key={filter.name}
              filter={filter}
              chosen={values.dimensions[filter.name] ?? []}
              open={menu === filter.name}
              setOpen={opener(filter.name)}
              removed={add}
            />
          ) : null,
        )}
        {dimensions.length > 0 && (
          <AddFilter
            anchor={add}
            dimensions={dimensions}
            chosen={values.dimensions}
            open={menu === "add"}
            setOpen={opener("add")}
          />
        )}
        {clear !== undefined && (
          <ClearFiltersButton
            clear={clear}
            resets={dimensions.some(
              (filter) => dimensionDefault(filter).length > 0,
            )}
          />
        )}
        {trailing !== undefined && (
          <span className="ml-auto flex min-w-0 items-center">{trailing}</span>
        )}
      </fieldset>
    </>
  );
}
