import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useRouter } from "@tanstack/react-router";
import {
  Check,
  ChevronDown,
  Ellipsis,
  FunnelX,
  ListFilter,
  Plus,
  X,
} from "lucide-react";
import {
  Fragment,
  createContext,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { ApiError } from "../api/client";
import { brandQuery } from "../shell/brand";
import { moveBetweenRows, placeUnder, Popover } from "../shell/popover";
import { RefusalState } from "../shell/states";
import { readable, sentence } from "../shell/text";
import { treeQuery } from "../api/catalog";
import { datasetQuery } from "../catalog/dataset/queries";
import { BarFoldContext, focusFirst, useBarFold } from "./bar-fit";
import {
  optionsQuery,
  optionsSourceQuery,
  shellQuery,
  type Page,
} from "./data";
import { neededParameter, useEntityName } from "./entity";
import { ChoiceList } from "./entity-picker";
import {
  COMPARES,
  PERIODS,
  dimensionDefault,
  openFilters,
  type FilterSearch,
  type PageFilters,
  type Range,
  type ShellFilter,
} from "./filters";
import { NarrowedLine } from "./narrowed-line";
import {
  asHeld,
  chosenFilters,
  narrowedBy,
  narrowersOf,
  noteChange,
  outsideOf,
  type Chosen,
} from "./narrowing";
import { NOTHING_COMPLETE } from "./ends-apart";
import { periodText } from "./print-mode";
import { useOutside } from "./use-outside";
import { useLabelOf } from "./value-label";
import { useNameOf, useValueNames } from "./value-names";
import { valueMatches } from "@metrics-book/charts";
import "./filter-chips.css";

/**
 * Another part of the app drives the bar without importing it (the command
 * menu, a shortcut): `window.dispatchEvent(new CustomEvent(FILTER_COMMAND,
 * { detail: { action } }))`. The bar does nothing when its page lacks the filter.
 */
export const FILTER_COMMAND = "mb:filter-command";
export type FilterCommand =
  "add-filter" | "focus-add" | "toggle-compare" | "open-period";

/** Which list is open: a filter's name, or "add" for "+ Filter". */
type Menu = string | null;

/**
 * Every control writes the URL: a link carries the view, and the back button
 * undoes a change. A filter set to nothing leaves the URL, unless it is a
 * dimension that opens on a default: it stays as `country=`, which says the
 * reader cleared it, where a missing key would bring the default back.
 */
export function useSetFilter() {
  const write = useFilterAddress();
  return (filter: ShellFilter, value: string | string[]) =>
    write(
      filter.name,
      value.length > 0
        ? value
        : dimensionDefault(filter).length > 0
          ? ""
          : undefined,
    );
}

/**
 * Takes a dimension filter off: its cross on the bar, and a table's second
 * press on a row. One the page always shows stays as `country=`, which says
 * the reader cleared it; any other leaves the address, or stays empty where it
 * opens on a default.
 */
export function useRemoveFilter() {
  const set = useSetFilter();
  const write = useFilterAddress();
  return (filter: ShellFilter) =>
    filter.show === "always" ? write(filter.name, "") : set(filter, []);
}

/** Writes one filter's key as given; undefined takes the key out. */
function useFilterAddress() {
  const navigate = useNavigate({ from: "/pages/$" });
  const router = useRouter();
  const client = useQueryClient();
  return (name: string, value: string | string[] | undefined) => {
    const dimensions = client
      .getQueryData(shellQuery.queryKey)
      ?.filters.flatMap((each) =>
        each.kind === "dimension" ? [each.name] : [],
      );
    const next = [value ?? []].flat().filter(Boolean);
    const held = (router.latestLocation.search as FilterSearch)[name];
    // What the address already holds is not written again, in this form or
    // another: there is no change to note. A key added or taken out is one,
    // also as `country=`.
    const same =
      held === undefined || value === undefined
        ? held === value
        : [held].flat().join("\n") === [value].flat().join("\n");
    if (same) return Promise.resolve();
    noteChange(router.history, name, next, dimensions ?? []);
    return navigate({
      search: (previous: FilterSearch) => ({
        ...Object.fromEntries(
          Object.entries(previous).filter(([key]) => key !== name),
        ),
        ...(value !== undefined && { [name]: value }),
      }),
      resetScroll: false,
    });
  };
}

/** The dimension filters with a value, for the lists they may narrow. */
const ChosenContext = createContext<readonly Chosen[]>([]);

/** A period or a comparison: a chip that opens its choices. */
function ChoiceChip({
  filter,
  allowed,
  value,
  dates,
  why,
  named,
  dated = false,
  open,
  setOpen,
}: {
  filter: ShellFilter;
  allowed: readonly string[];
  value: string;
  dates?: string;
  /** Why the dates are not those the chip's name says (`PageFilters.steppedBack`). */
  why?: string;
  /** False where the bar has no room for a name its value says already. */
  named: boolean;
  /** Its dates always stand in the chip, so the hover text leaves them out. */
  dated?: boolean;
  open: boolean;
  setOpen: (open: boolean) => void;
}) {
  const set = useSetFilter();
  const anchor = useRef<HTMLButtonElement>(null);
  const name = sentence(filter.name);
  const described =
    dates !== undefined && why !== undefined ? `${dates}. ${why}` : dates;
  return (
    <>
      <button
        ref={anchor}
        type="button"
        className="chip"
        data-mb-chip=""
        data-filter={filter.name}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`${name}: ${sentence(value)}`}
        aria-description={described}
        data-chosen={filter.kind === "compare" ? value : undefined}
        data-stepped={why !== undefined || undefined}
        // A bar short of room drops the dates and the name (bar-fit.ts).
        title={dated ? why : described}
        onClick={() => {
          setOpen(!open);
        }}
      >
        {(named || value === "none") && (
          <span
            className="chip-k"
            data-mb-chip-name=""
            data-said={filter.kind === "period" || undefined}
          >
            {name}
          </span>
        )}
        <span className="chip-v" data-mb-chip-value="">
          {sentence(value)}
        </span>
        {dates !== undefined && (
          <span className="filter-dates" aria-hidden="true">
            {dates}
          </span>
        )}
        {dates === NOTHING_COMPLETE && (
          <span className="filter-dates-short" aria-hidden="true">
            no full day yet
          </span>
        )}
        <ChevronDown size={16} aria-hidden="true" />
      </button>
      <Popover
        anchor={anchor}
        open={open}
        title={name}
        onClose={() => {
          setOpen(false);
        }}
      >
        {described !== undefined && <p className="pop-note">{described}</p>}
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
        data-kept-in-address=""
        value={value}
        maxLength={3}
        onChange={(event) => {
          void set(filter, event.target.value.toUpperCase());
        }}
      />
    </label>
  );
}

/** A value picked in place of the others: a button, pressed while chosen. */
function ChoiceRow({
  value,
  field,
  held,
  pick,
  children,
}: {
  value: string;
  field: string;
  held: boolean;
  pick: () => void;
  /** What follows the label, such as "no match". */
  children?: ReactNode;
}) {
  const labelOf = useLabelOf();
  return (
    <button
      type="button"
      title={typeof labelOf(value, field) === "string" ? value : undefined}
      className="opt-row"
      aria-pressed={held}
      onClick={pick}
    >
      <span className="min-w-0 truncate">{labelOf(value, field)}</span>
      {children}
      {held && <Check size={16} aria-hidden="true" className="opt-check" />}
    </button>
  );
}

/**
 * A searchable list of the dimension's values: several at once, or one for a
 * `pick: one` filter, where another replaces it and the chosen one comes off.
 */
function ValueList({
  filter,
  chosen,
  choose,
  chosenFirst = false,
}: {
  filter: ShellFilter;
  chosen: readonly string[];
  /** Takes the place of writing the address, as where the list closes. */
  choose?: (values: string[]) => void;
  /** The values already chosen lead the list. */
  chosenFirst?: boolean;
}) {
  const set = useSetFilter();
  const write = choose ?? ((values: string[]) => void set(filter, values));
  const [search, setSearch] = useState("");
  const searchBox = useRef<HTMLInputElement>(null);
  const [showsAll, setShowsAll] = useState(false);
  const others = useContext(ChosenContext);
  const nameOf = useNameOf();
  const labelOf = useLabelOf();
  const field = filter.dimension ?? "";
  const tree = useQuery(treeQuery);
  const datasets = tree.data?.datasets.map((each) => each.name) ?? [];
  const source = useQuery({
    ...optionsSourceQuery(field, datasets),
    enabled: tree.data !== undefined,
  });
  const by = source.data ? narrowersOf(source.data.detail, filter, others) : [];
  // Null is read: no dataset holds the field, so there is nothing to list.
  const ready = source.data !== undefined;
  const narrow = useQuery({
    ...optionsQuery(field, source.data?.dataset, by),
    enabled: ready,
  });
  const whole = useQuery({
    ...optionsQuery(field, source.data?.dataset),
    enabled: ready && showsAll,
  });
  const options = showsAll ? whole : narrow;
  const narrowing = narrowedBy(narrow, by);
  const { outside, marked } = outsideOf(chosen, narrow.data);
  const held = options.data && [
    ...outside,
    ...options.data.values
      .map((each) => asHeld(each, chosen, options.data.numeric))
      .filter((each) => !outside.includes(each)),
  ];
  const listed =
    held && chosenFirst ? [...new Set([...chosen, ...held])] : held;
  const shown = (listed ?? []).filter((each) =>
    valueMatches(search, each, nameOf(each, field)),
  );
  const error = tree.error ?? source.error ?? options.error;
  return (
    <>
      <input
        ref={searchBox}
        type="search"
        className="field pop-search"
        aria-label={`Search ${sentence(filter.name)}`}
        placeholder="Search"
        value={search}
        onChange={(event) => {
          setSearch(event.target.value);
        }}
      />
      <NarrowedLine
        by={narrowing}
        all={showsAll}
        showAll={() => {
          setShowsAll(true);
          // Its button leaves with the press.
          searchBox.current?.focus();
        }}
      />
      {error instanceof ApiError && <RefusalState error={error} />}
      {options.isPending && error === null && (
        <p role="status" className="pop-note">
          Loading values
        </p>
      )}
      {options.data?.values.length === 0 &&
        (showsAll || narrowing.length === 0) && (
          <p className="pop-note">No values to choose from.</p>
        )}
      {options.data !== undefined &&
        (options.data.values.length > 0
          ? shown.length === 0
          : !showsAll && narrowing.length > 0) && (
          <p className="pop-note">No value matches.</p>
        )}
      {shown.map((each) => {
        const mark = marked.includes(each) && (
          <span className="opt-stale">no match</span>
        );
        return filter.pick === "one" ? (
          <ChoiceRow
            key={each}
            value={each}
            field={field}
            held={chosen.includes(each)}
            pick={() => {
              // With two from a link, pressing one of them keeps that one.
              write(chosen.length === 1 && chosen[0] === each ? [] : [each]);
            }}
          >
            {mark}
          </ChoiceRow>
        ) : (
          <label
            key={each}
            title={typeof labelOf(each, field) === "string" ? each : undefined}
            className="opt-row"
          >
            <input
              type="checkbox"
              checked={chosen.includes(each)}
              onChange={(event) => {
                write(
                  event.target.checked
                    ? [...chosen, each]
                    : chosen.filter((value) => value !== each),
                );
              }}
            />
            <span className="min-w-0 truncate">{labelOf(each, field)}</span>
            {mark}
          </label>
        );
      })}
    </>
  );
}

/**
 * The values a needed filter takes: one, as a choice that replaces the last,
 * or several. The last of several on the bar stays checked, since the page
 * reads nothing without one.
 */
function NeededList({
  filter,
  chosen,
  choose,
  keepsOne = true,
  chosenFirst = false,
}: {
  filter: ShellFilter;
  chosen: readonly string[];
  choose: (values: string[]) => void;
  keepsOne?: boolean;
  chosenFirst?: boolean;
}) {
  const { name, dimension = name, choices } = filter;
  const labelOf = useLabelOf();
  const others = useContext(ChosenContext).filter((each) => each.name !== name);
  const asks =
    others.length > 0 && choices !== undefined && filter.narrowed !== false;
  const held = useQuery({
    ...datasetQuery(choices?.dataset ?? ""),
    enabled: asks,
  });
  // The list waits for the joins, so it is read once, already narrowed.
  if (asks && held.isPending)
    return (
      <p role="status" className="pop-note">
        Loading the list
      </p>
    );
  return (
    <ChoiceList
      parameter={neededParameter(filter)}
      within={held.data ? narrowersOf(held.data, filter, others) : []}
      placeholder="Search"
      hidden={`The ${readable(name).toLowerCase()} values are hidden from you, so none can be chosen here.`}
      chosen={chosen}
      chosenFirst={chosenFirst}
      row={({ key }, _shared, missing) => {
        const held = chosen.includes(key);
        const last = keepsOne && held && chosen.length === 1;
        const mark = missing && <span className="opt-stale">no match</span>;
        return filter.needed === "several" ? (
          <label
            key={key}
            title={
              last
                ? "The page needs at least one"
                : typeof labelOf(key, dimension) === "string"
                  ? key
                  : undefined
            }
            className="opt-row"
          >
            <input
              type="checkbox"
              checked={held}
              // Not `disabled`: the keyboard still starts from it.
              aria-disabled={last || undefined}
              onChange={() => {
                if (last) return;
                choose(
                  held
                    ? chosen.filter((value) => value !== key)
                    : [...chosen, key],
                );
              }}
            />
            <span className="min-w-0 truncate">{labelOf(key, dimension)}</span>
            {mark}
          </label>
        ) : (
          <ChoiceRow
            key={key}
            value={key}
            field={dimension}
            held={held}
            pick={() => {
              choose([key]);
            }}
          >
            {mark}
          </ChoiceRow>
        );
      }}
    />
  );
}

/**
 * What stands in the page's place until its needed filter is chosen: the
 * values themselves, to search and pick from. One opens the page at once;
 * several are ticked first, then shown together. It stands there too for a
 * `pick: one` filter that a link or a saved view gives several values: those
 * lead the list, one of them or another is picked, and Clear this filter
 * takes them all off.
 */
export function ChooseNeeded({
  filter,
  asked = [],
  chosen = [],
}: {
  filter: ShellFilter;
  /** The values the address gives this filter. */
  asked?: readonly string[];
  /** The page's other filters with a value, which may narrow this list. */
  chosen?: readonly Chosen[];
}) {
  const set = useSetFilter();
  const [ticked, setTicked] = useState<string[]>([]);
  const several = filter.needed === "several";
  const tooMany = filter.pick === "one" && asked.length > 1;
  const what = readable(filter.name).toLowerCase();
  const show = (values: string[]) => {
    // The list is about to leave: focus goes to the chip that changes it, or
    // to "+ Filter" where the chip leaves with the value.
    const chip = `fieldset [data-filter="${CSS.escape(filter.name)}"] .dim-open`;
    const stays =
      values.length > 0 ||
      (filter.show === "always" && dimensionDefault(filter).length === 0);
    if (stays)
      document.querySelector<HTMLElement>(chip)?.focus({ preventScroll: true });
    // "+ Filter" may not be drawn yet: the bar focuses it once it is.
    else
      window.dispatchEvent(
        new CustomEvent(FILTER_COMMAND, { detail: { action: "focus-add" } }),
      );
    void set(filter, values);
  };
  return (
    <section
      aria-label={`Choose ${what}`}
      className="panel flex max-h-[min(32rem,70dvh)] max-w-(--measure) flex-col"
      data-choose-filter={filter.name}
      onKeyDown={(event: KeyboardEvent<HTMLElement>) => {
        moveBetweenRows(event);
      }}
    >
      <h2 className="px-2.5 pt-2 pb-1 font-semibold text-ink">
        Choose {several ? "" : "one "}
        {what}
      </h2>
      {tooMany && (
        <p className="pop-note">
          This link or saved view has {asked.length} chosen. This page shows one
          at a time.
        </p>
      )}
      <div className="flex min-h-0 flex-col gap-px overflow-y-auto">
        <ChosenContext value={chosen}>
          {filter.needed === undefined ? (
            <ValueList
              filter={filter}
              chosen={asked}
              choose={show}
              chosenFirst
            />
          ) : (
            <NeededList
              filter={filter}
              chosen={tooMany ? asked : ticked}
              choose={several ? setTicked : show}
              keepsOne={false}
              chosenFirst={tooMany}
            />
          )}
        </ChosenContext>
      </div>
      {filter.needed === undefined && (
        <button
          type="button"
          className="mb-button mx-2.5 mt-3 mb-1 self-start"
          onClick={() => {
            show([]);
          }}
        >
          Clear this filter
        </button>
      )}
      {several && (
        <button
          type="button"
          className="mb-button primary mx-2.5 mt-3 mb-1 self-start"
          disabled={ticked.length === 0}
          onClick={() => {
            show(ticked);
          }}
        >
          {ticked.length > 1 ? `Show ${String(ticked.length)}` : "Show"}
        </button>
      )}
    </section>
  );
}

/** What a set dimension reads as on its chip. */
function chosenText(
  chosen: readonly string[],
  nameOf: (value: string) => string,
): string {
  return chosen.length === 1
    ? nameOf(chosen[0] ?? "")
    : `${String(chosen.length)} chosen`;
}

/**
 * A dimension on the bar: the chip opens its values, and its cross takes it
 * off the bar, value and all, to wait under "+ Filter". One the page always
 * shows reads All while unset, and the Default tab brings it back. One the
 * page needs has no cross, since it can only be changed.
 */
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
  /** Takes the focus once the chip, and its cross, are gone. */
  removed: () => void;
}) {
  const set = useSetFilter();
  const remove = useRemoveFilter();
  const named = useNameOf();
  const others = useContext(ChosenContext);
  const outside = useOutside(filter, chosen, others);
  const nameOf = (value: string) =>
    named(value, filter.dimension ?? filter.name);
  const anchor = useRef<HTMLButtonElement>(null);
  const name = sentence(filter.name);
  const needed = filter.needed !== undefined;
  const unmet =
    openFilters([filter], { [filter.name]: [...chosen] }).length > 0;
  const on = chosen.length > 0 && !unmet;
  const look = [
    "chip dim-chip",
    on ? "on" : "",
    needed ? "dim-whole" : "",
    unmet ? "chip-needed" : "",
  ];
  return (
    <span
      className={look.filter(Boolean).join(" ")}
      data-mb-chip="dimension"
      data-filter={filter.name}
      data-needed={unmet ? "" : undefined}
    >
      <button
        ref={anchor}
        type="button"
        className="dim-open"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={
          on
            ? `${name} is ${chosen.map(nameOf).join(" or ")}. Change`
            : `${name}: ${unmet ? "Choose" : "All"}`
        }
        title={on && chosen.length === 1 ? chosen[0] : undefined}
        onClick={() => {
          setOpen(!open);
        }}
      >
        <span className="chip-k" data-mb-chip-name="">
          {name}
        </span>
        <span className="chip-v" data-mb-chip-value="">
          {on ? chosenText(chosen, nameOf) : unmet ? "Choose" : "All"}
        </span>
        {needed && <ChevronDown size={16} aria-hidden="true" />}
      </button>
      {/* Always here, so its words are heard when they arrive. */}
      <span role="status" className="dim-stale">
        {outside.length > 0 && (
          <>
            <span className="sr-only">
              {`${name}, ${outside.map(nameOf).join(" and ")}: `}
            </span>
            no match
          </>
        )}
      </span>
      {outside.length > 0 && (!needed || outside.length < chosen.length) && (
        <button
          type="button"
          // On a phone the chip has no room for it, and with one value its
          // cross does the same.
          className={`dim-remove${chosen.length === 1 && !needed ? " max-sm:hidden" : ""}`}
          aria-label={`Remove ${outside.map(nameOf).join(" and ")} from ${name}, no match`}
          onClick={() => {
            const kept = chosen.filter((value) => !outside.includes(value));
            setOpen(false);
            // The button leaves: focus stays on the chip, or on what replaces it.
            if (
              kept.length === 0 &&
              (filter.show !== "always" || dimensionDefault(filter).length > 0)
            )
              removed();
            else anchor.current?.focus();
            void set(filter, kept);
          }}
        >
          Remove
        </button>
      )}
      {!needed && (
        <button
          type="button"
          className="dim-x"
          aria-label={`Remove the ${name.toLowerCase()} filter`}
          onClick={() => {
            setOpen(false);
            removed();
            void remove(filter);
          }}
        >
          <X size={16} aria-hidden="true" />
        </button>
      )}
      <Popover
        anchor={anchor}
        open={open}
        title={name}
        onClose={() => {
          setOpen(false);
        }}
      >
        {needed ? (
          <NeededList
            filter={filter}
            chosen={chosen}
            choose={(values) => {
              if (filter.needed === "one") setOpen(false);
              void set(filter, values);
            }}
          />
        ) : (
          <ValueList
            filter={filter}
            chosen={chosen}
            choose={(values) => {
              if (filter.pick === "one") {
                setOpen(false);
                // Taking the value off may take the chip with it.
                if (
                  values.length === 0 &&
                  (filter.show !== "always" ||
                    dimensionDefault(filter).length > 0)
                )
                  removed();
              }
              void set(filter, values);
            }}
          />
        )}
      </Popover>
    </span>
  );
}

/**
 * "+ Filter": the dimension filters that are not on the bar, then the chosen
 * one's values. One the page shows by itself goes back to the bar first.
 */
function AddFilter({
  anchor,
  dimensions,
  chosen,
  open,
  setOpen,
  restore,
  emptied,
}: {
  anchor: RefObject<HTMLButtonElement | null>;
  dimensions: readonly ShellFilter[];
  chosen: Readonly<Record<string, readonly string[]>>;
  open: boolean;
  setOpen: (open: boolean) => void;
  /** Puts an always shown filter back as the page opens it, its values open. */
  restore: (filter: ShellFilter) => void;
  /** Closed with none left to add, so the button goes: the one set last. */
  emptied: (name: string) => void;
}) {
  const set = useSetFilter();
  const [picked, setPicked] = useState<ShellFilter | null>(null);
  // However the list closes (Escape, outside, a shortcut), it opens on the dimensions again.
  if (!open && picked !== null) setPicked(null);
  const free = dimensions.filter(
    (filter) => (chosen[filter.name] ?? []).length === 0,
  );
  const close = () => {
    if (picked !== null && free.length === 0) emptied(picked.name);
    setOpen(false);
  };
  return (
    <>
      <button
        ref={anchor}
        type="button"
        className="chip chip-add"
        data-mb-chip=""
        data-filter-add
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-keyshortcuts="F"
        onClick={() => {
          if (open) close();
          else setOpen(true);
        }}
      >
        <Plus size={16} aria-hidden="true" />
        <span data-mb-chip-name="">Filter</span>
      </button>
      <Popover
        anchor={anchor}
        open={open}
        title={picked === null ? "Add a filter" : sentence(picked.name)}
        view={picked?.name}
        onClose={close}
      >
        {picked !== null ? (
          <ValueList
            filter={picked}
            chosen={chosen[picked.name] ?? []}
            choose={(values) => {
              // One value is the whole choice, so the list closes on it.
              if (picked.pick === "one") {
                if (free.every(({ name }) => name === picked.name))
                  emptied(picked.name);
                setOpen(false);
              }
              void set(picked, values);
            }}
          />
        ) : (
          free.map((filter) => (
            <button
              key={filter.name}
              type="button"
              className="opt-row"
              data-filter-option={filter.name}
              onClick={() => {
                if (filter.show === "always") restore(filter);
                else setPicked(filter);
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

/** Where the bar is stuck as the page scrolls; `wide` is from 640. */
const STICK = {
  wide: "sm:sticky sm:top-[calc(var(--viewing-bar)+var(--top-bar))] lg:top-(--viewing-bar)",
  always:
    "sticky top-[calc(var(--viewing-bar)+var(--top-bar))] lg:top-(--viewing-bar)",
  never: "",
};

/**
 * Marks the bar while it sticks under the top, so it gains its shadow, the page's
 * title and, under glass, the material. Only while it is sticky: below `sm` it
 * scrolls away under the phone bar, and glass there would be glass on glass (K10).
 * The computed position follows the `sm:sticky` class, so the two cannot drift.
 */
function useStuck(
  sentinel: RefObject<HTMLDivElement | null>,
  bar: RefObject<HTMLFieldSetElement | null>,
  aboveHeading: boolean,
) {
  const [stuck, setStuck] = useState(false);
  const [headingPast, setHeadingPast] = useState(false);
  useEffect(() => {
    const mark = sentinel.current;
    const element = bar.current;
    if (
      mark === null ||
      element === null ||
      typeof ResizeObserver === "undefined" ||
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
        // The layout may stand other rows between the bar and the title's.
        const heading = aboveHeading
          ? element
              .closest(".page-controls")
              ?.parentElement?.querySelector(
                ":scope > [data-dashboard-heading]",
              )
          : null;
        stop = watchStuck(mark, element, setStuck, heading, setHeadingPast);
      });
    });
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
      stop?.();
    };
  }, [sentinel, bar, aboveHeading]);
  return { stuck, headingPast };
}

/** The shadow starts at the top of the strip. Its title waits for the heading to pass the bottom. */
function watchStuck(
  mark: HTMLDivElement,
  element: HTMLFieldSetElement,
  setStuck: (stuck: boolean) => void,
  heading: Element | null | undefined,
  setHeadingPast: (past: boolean) => void,
) {
  let shadow: IntersectionObserver | undefined;
  let title: IntersectionObserver | undefined;
  const watch = () => {
    shadow?.disconnect();
    title?.disconnect();
    const style = getComputedStyle(element);
    if (style.position !== "sticky") {
      setStuck(false);
      setHeadingPast(false);
      return;
    }
    const top = Math.ceil(Number.parseFloat(style.top)) || 0;
    shadow = new IntersectionObserver(
      ([entry]) => {
        if (entry !== undefined)
          setStuck(
            !entry.isIntersecting && entry.boundingClientRect.top <= top + 1,
          );
      },
      { rootMargin: `${String(-top - 1)}px 0px 0px 0px` },
    );
    shadow.observe(mark);
    if (!heading?.matches("[data-dashboard-heading]")) return;
    const edge = top + element.offsetHeight;
    title = new IntersectionObserver(
      ([entry]) => {
        if (entry !== undefined)
          setHeadingPast(
            !entry.isIntersecting && entry.boundingClientRect.bottom <= edge,
          );
      },
      { rootMargin: `${String(-edge)}px 0px 0px 0px` },
    );
    title.observe(heading);
  };

  // Filters can wrap. The viewing banner can move both edges without
  // changing the strip's size, and a breakpoint can turn sticky off.
  const size = new ResizeObserver(watch);
  size.observe(element);
  const banner = new MutationObserver(watch);
  banner.observe(document.documentElement, { attributeFilter: ["class"] });
  window.addEventListener("resize", watch);
  return () => {
    window.removeEventListener("resize", watch);
    banner.disconnect();
    size.disconnect();
    shadow?.disconnect();
    title?.disconnect();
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
  row = false,
}: {
  clear: () => void;
  resets: boolean;
  /** As a row of the folded buttons' menu. */
  row?: boolean;
}) {
  const words = resets ? "Reset filters" : "Clear filters";
  if (row)
    return (
      <button type="button" className="opt-row" onClick={clear}>
        <FunnelX size={16} aria-hidden="true" />
        <span>{words}</span>
      </button>
    );
  return (
    <button
      type="button"
      className="inline-flex min-h-8 shrink-0 cursor-pointer items-center border-0 bg-transparent px-2 text-meta text-ink-secondary underline decoration-border underline-offset-3 hover:text-ink pointer-coarse:min-h-(--tap)"
      data-mb-chip=""
      data-filter-clear=""
      onClick={clear}
    >
      <span data-mb-chip-name="">{words}</span>
    </button>
  );
}

/** Where the buttons end a sideways strip, as dashboard.css has it. */
const onPhone = () =>
  typeof window.matchMedia === "function" &&
  window.matchMedia("(width < 640px)").matches;

/**
 * Folds the buttons at a phone strip's end into one where they would not leave
 * the first chip and half of the next in view, and one button is narrower.
 */
function foldToFit(end: HTMLElement, strip: Element, bar: Element) {
  const more = end.querySelector<HTMLElement>("[data-strip-more]");
  if (!onPhone()) {
    end.removeAttribute("data-folded");
    return;
  }
  // A list open under one of the buttons widens them for as long as it shows.
  if (
    !end.hasAttribute("data-folded") &&
    end.querySelector('[aria-expanded="true"]')
  )
    return;
  const width = (element: Element) => element.getBoundingClientRect().width;
  const px = (value: string) => Number.parseFloat(value) || 0;
  const [first, second] = bar.querySelectorAll("[data-mb-chip]");
  const chips =
    (first ? width(first) : 0) +
    (second ? px(getComputedStyle(bar).columnGap) + width(second) / 2 : 0);
  const room = strip.clientWidth - px(getComputedStyle(strip).paddingLeft);
  const held = document.activeElement;
  end.removeAttribute("data-folded");
  const whole = width(end);
  // Half a pixel: widths are fractions, the strip's is whole.
  if (chips + whole > room + 0.5) {
    end.setAttribute("data-folded", "");
    if (width(end) >= whole) end.removeAttribute("data-folded");
  }
  if (!(held instanceof HTMLElement) || !end.contains(held)) return;
  // The focus follows the buttons into the one button and out of it.
  if (held === more && !end.hasAttribute("data-folded")) focusFirst(end);
  else if (getComputedStyle(held).visibility === "hidden")
    more?.focus({ preventScroll: true });
  else held.focus({ preventScroll: true });
}

/**
 * The chips and what stands among them: a box of its own only on a wide window
 * (dashboard.css), where they wrap beside the buttons.
 */
function ChipsBox({ children }: { children: ReactNode }) {
  return <div className="filter-chips">{children}</div>;
}

/**
 * The page's buttons at the end of a phone's strip, which stay there while the
 * chips scroll beneath them. Folded, one button opens them as a bottom sheet:
 * the same buttons, never drawn again, so what one holds, such as a file being
 * made, stays. That holds across widths too: from 640 the boxes drawn here are
 * `display: contents` (dashboard.css) and the buttons stand in the bar, until a
 * wide one is short of room (bar-fit.ts). Then the same button opens them in a
 * menu under it, with Save view and Clear filters, and Export stays beside it.
 */
function StripEnd({
  bar: { open, setOpen, folded, more, setBeside, setViews },
  clear,
  children,
}: {
  bar: ReturnType<typeof useBarFold>;
  /** Clear filters, as a row of the menu. */
  clear: ReactNode;
  children: ReactNode;
}) {
  const end = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDialogElement>(null);
  /** Open on a phone: a sheet from below, not a menu under the button. */
  const sheet = useMemo(() => open && onPhone(), [open]);
  /** The one button had the focus when it was last drawn. */
  const moreHeld = useRef(false);

  useLayoutEffect(() => {
    const element = end.current;
    const strip = element?.closest(".page-controls");
    const bar = element?.closest("fieldset");
    if (open || !element || !strip || !bar) return;
    if (typeof ResizeObserver === "undefined") return;
    const fit = () => {
      foldToFit(element, strip, bar);
    };
    // Chips and buttons arrive and change their words after the first draw.
    const sizes = new ResizeObserver(fit);
    for (const each of [element, strip, bar]) sizes.observe(each);
    const drawn = new MutationObserver(fit);
    drawn.observe(bar, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    fit();
    return () => {
      sizes.disconnect();
      drawn.disconnect();
    };
  }, [open]);

  // A window that grows past a phone's has no sheet: its buttons are in the bar.
  // One whose width changes under the menu may have room for them again.
  useEffect(() => {
    let wide = window.innerWidth;
    const grown = () => {
      const same = window.innerWidth === wide;
      wide = window.innerWidth;
      if (same || onPhone()) return;
      // The browser has already taken the focus from a button it hid; one
      // that has since gone elsewhere stays there.
      const held = document.activeElement;
      if (moreHeld.current && (held === document.body || held === more.current))
        focusFirst(end.current);
      moreHeld.current = false;
      setOpen(false);
    };
    window.addEventListener("resize", grown);
    return () => {
      window.removeEventListener("resize", grown);
    };
  }, [more, setOpen]);

  useLayoutEffect(() => {
    const dialog = menu.current;
    const back = more.current;
    const box = end.current;
    if (!open || dialog === null) return;
    dialog.showModal();
    const place = () => {
      placeUnder(dialog, back);
    };
    if (!sheet) {
      place();
      window.addEventListener("scroll", place, true);
    }
    focusFirst(box);
    return () => {
      window.removeEventListener("scroll", place, true);
      dialog.close();
      back?.focus({ preventScroll: true });
      // Not drawn where the buttons are in the bar.
      if (document.activeElement !== back) focusFirst(box);
    };
  }, [open, sheet, more]);

  const close = () => {
    setOpen(false);
  };
  return (
    <div ref={end} data-strip-end="">
      <button
        ref={more}
        type="button"
        className="mb-button"
        data-strip-more=""
        // What no project's stylesheet hides, as it stands for Clear filters.
        data-mb-chip={folded ? "" : undefined}
        aria-label="More actions"
        aria-haspopup="dialog"
        aria-expanded={open}
        onFocus={() => {
          moreHeld.current = true;
        }}
        onBlur={({ currentTarget }) => {
          if (currentTarget.getClientRects().length > 0)
            moreHeld.current = false;
        }}
        onClick={() => {
          setOpen(true);
        }}
      >
        <Ellipsis size={18} strokeWidth={1.75} aria-hidden="true" />
      </button>
      <dialog
        ref={menu}
        data-strip-menu=""
        className={open ? "pop" : undefined}
        data-sheet={sheet ? "" : undefined}
        // As other sheets: out of reach of a project's stylesheet.
        data-mb-sealed={open ? "" : undefined}
        // Closed, it is no dialog to a screen reader, only a group.
        role={open ? undefined : "group"}
        aria-label={open ? "Actions" : undefined}
        // A list or sheet a button opens reaches these handlers too.
        onClose={(event) => {
          if (event.target === event.currentTarget) close();
        }}
        onClick={({ target, currentTarget }) => {
          // The backdrop, a link that goes elsewhere, or an action of the page,
          // whose panel takes this one's place.
          if (
            target === currentTarget ||
            (target instanceof Element &&
              target.closest("a[href]:not([download]), [data-start-action]"))
          )
            close();
        }}
        onKeyDown={(event) => {
          // Escape closes the alert's own list before the menu.
          if (
            event.key === "Escape" &&
            event.currentTarget.querySelector(
              '[data-metric-alert-action] [aria-expanded="true"]',
            )
          )
            event.preventDefault();
        }}
      >
        {open && (
          <div className="pop-head">
            <span>Actions</span>
            {sheet && (
              <button
                type="button"
                className="icon-button pop-x"
                aria-label="Close"
                onClick={close}
              >
                <X size={18} aria-hidden="true" />
              </button>
            )}
          </div>
        )}
        <div data-strip-items="" className={open ? "pop-body" : undefined}>
          {children}
          <div data-strip-view="">
            <div ref={setViews} />
            {folded && clear}
          </div>
        </div>
      </dialog>
      <div ref={setBeside} data-strip-beside="" />
    </div>
  );
}

/**
 * The layout's filters part: the period and the comparison as chips that open
 * their choices, a dimension's chip once set, and "+ Filter" for the rest.
 */
function FilterChips({
  shown,
  values,
  off,
  order,
  shows,
  bar,
}: {
  /** The page's filters, the ones it needs first. */
  shown: readonly ShellFilter[];
  values: PageFilters;
  off: readonly string[];
  order: "period_first" | "as_listed";
  /** What the bar has room for. */
  shows: ReturnType<typeof useBarFold>["shows"];
  /** The bar the chips stand in, where one taken back is found again. */
  bar: RefObject<HTMLFieldSetElement | null>;
}) {
  const set = useSetFilter();
  const write = useFilterAddress();
  const leading = order === "period_first";
  const { data: brand } = useQuery(brandQuery);
  const [menu, setMenu] = useState<Menu>(null);
  const dimensions = shown.filter((filter) => filter.kind === "dimension");
  const always = dimensions.filter(
    ({ name, needed, show }) =>
      needed !== undefined ||
      // Its open list stays: the last value unticked there may take it off.
      (show === "always" && (!off.includes(name) || menu === name)),
  );
  const added = dimensions.filter((filter) => !always.includes(filter));
  const period = shown.find((filter) => filter.kind === "period");
  const compare = shown.find((filter) => filter.kind === "compare");
  const ordered = leading
    ? [
        ...(period === undefined ? [] : [period]),
        ...(compare === undefined ? [] : [compare]),
        ...shown.filter((filter) => filter !== period && filter !== compare),
      ]
    : shown;
  const written = ({ start, end }: Range) =>
    brand && periodText(start, end, brand.locale, "short");
  // The period's own dates say which day its numbers end on.
  const periodDates = written(values.range);
  const dates =
    values.comparison !== null
      ? leading
        ? written(values.comparison)
        : undefined
      : values.soFar === true && values.compare !== "none"
        ? NOTHING_COMPLETE
        : undefined;

  const add = useRef<HTMLButtonElement>(null);
  // The command listener subscribes once and reads the latest values from here.
  const addable = added.some(
    (filter) => (values.dimensions[filter.name] ?? []).length === 0,
  );
  const first = addable ? "add" : dimensions[0]?.name;
  const latest = useRef({ compare, first, period, set, values });
  useLayoutEffect(() => {
    latest.current = { compare, first, period, set, values };
  });

  // What takes the focus once its own control is gone and this one is there:
  // "+ Filter" after a chip is taken off, the last chip after "+ Filter".
  const refocus = useRef<(() => HTMLElement | null | undefined) | null>(null);
  useLayoutEffect(() => {
    const next = refocus.current?.();
    if (!next) return;
    refocus.current = null;
    next.focus({ preventScroll: true });
  });

  useEffect(() => {
    const command = (event: Event) => {
      const { compare, first, period, set, values } = latest.current;
      const detail: unknown =
        event instanceof CustomEvent ? event.detail : undefined;
      const action: unknown =
        typeof detail === "object" && detail !== null
          ? Reflect.get(detail, "action")
          : undefined;
      if (action === "open-period" && period !== undefined)
        setMenu(period.name);
      else if (action === "add-filter" && first !== undefined) setMenu(first);
      else if (action === "focus-add") refocus.current = () => add.current;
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

  const opener = (name: string) => (open: boolean) => {
    // Its last value was unticked: the chip goes with its list.
    if (!open && off.includes(name)) refocus.current = () => add.current;
    // Closing is of its own list: a menu that opened another may close after it.
    setMenu((shown) => (open ? name : shown === name ? null : shown));
  };
  return (
    <>
      {ordered.map((filter) =>
        filter.kind === "period" ? (
          <ChoiceChip
            key={filter.name}
            filter={filter}
            allowed={PERIODS}
            value={values.period}
            dates={
              periodDates !== undefined && values.soFar === true
                ? `${periodDates}, so far`
                : periodDates
            }
            why={values.steppedBack}
            named={shows.names}
            dated={shows.dates}
            open={menu === filter.name}
            setOpen={opener(filter.name)}
          />
        ) : filter.kind === "compare" ? (
          <ChoiceChip
            key={filter.name}
            filter={filter}
            allowed={COMPARES}
            value={values.compare}
            dates={dates}
            named={shows.names}
            open={menu === filter.name}
            setOpen={opener(filter.name)}
          />
        ) : filter.kind === "currency" ? (
          <Currency
            key={filter.name}
            filter={filter}
            value={values.currency ?? ""}
          />
        ) : always.includes(filter) ||
          (values.dimensions[filter.name] ?? []).length > 0 ? (
          <DimensionChip
            key={filter.name}
            filter={filter}
            chosen={values.dimensions[filter.name] ?? []}
            open={menu === filter.name}
            setOpen={opener(filter.name)}
            removed={() => {
              refocus.current = () => add.current;
            }}
          />
        ) : null,
      )}
      {(addable || menu === "add") && (
        <AddFilter
          anchor={add}
          dimensions={added}
          chosen={values.dimensions}
          open={menu === "add"}
          setOpen={opener("add")}
          restore={({ name }) => {
            setMenu(name);
            void write(name, undefined);
          }}
          emptied={(name) => {
            refocus.current = () =>
              bar.current?.querySelector<HTMLElement>(
                `[data-filter="${CSS.escape(name)}"] .dim-open`,
              );
          }}
        />
      )}
    </>
  );
}

/**
 * The shell's filters in order, each with its default. The page's `filters`
 * list hides the rest. An entity page is named by its title, and by the bar
 * once that has scrolled away.
 * Period and comparison are chips that open their choices; a declared dimension
 * shows as a chip once set, and "+ Filter" offers the ones that are not. One
 * the page needs comes before the other dimensions, and one it always shows keeps its place unset
 * until a reader takes it off (`off`); with none left to add there is no
 * "+ Filter".
 * `clear` adds Clear filters after them while a filter is set, `views` the
 * reader's saved views, `trailing` ends the bar with the page's freshness, and
 * `actions` are the page's own buttons (Save, usage, alert, export), which a
 * dashboard keeps on the filters' row, at its end. A layout that puts other
 * parts in the bar's row has them in these places, and in `before` the chips
 * and in the row's `middle` (layout/page-top.tsx).
 */
export function FilterBar({
  filters,
  page,
  values,
  off = [],
  compact = false,
  aboveHeading = false,
  order = "as_listed",
  nameWhenStuck = true,
  clear,
  views,
  trailing,
  actions,
  before,
  middle,
  framed = false,
  atEnd = false,
  stick,
  row,
  className,
}: {
  filters: readonly ShellFilter[];
  page: Pick<Page, "filters" | "parameter" | "title">;
  values: PageFilters;
  /** The always shown filters the address takes off the bar (`takenOff`). */
  off?: readonly string[];
  compact?: boolean;
  /** The full-width strip at the top of a dashboard. */
  aboveHeading?: boolean;
  /**
   * The layout's filters part: the period and the comparison lead, the
   * comparison's dates beside it, or the chips stand as the page lists them.
   */
  order?: "period_first" | "as_listed";
  /** The bar names the page once the heading has scrolled past it. */
  nameWhenStuck?: boolean;
  /** Clears the page's own filters; passed only while one is set. */
  clear?: () => void;
  /** The reader's saved views, and saving what is set now as one. */
  views?: ReactNode;
  /** Shown at the bar's end, such as the page's freshness. */
  trailing?: ReactNode;
  /** The page's buttons, at the bar's end: its own row would repeat the heading. */
  actions?: ReactNode;
  /** What the layout puts before the chips. */
  before?: ReactNode;
  /** The layout's middle group of the bar's row, which wraps as one. */
  middle?: ReactNode;
  /** More than saved views stands in the bar, so it is drawn with no chips too. */
  framed?: boolean;
  /** The layout ends the row with the chips. */
  atEnd?: boolean;
  /** The layout's row: `never` leaves the bar in the page, `always` holds it on a phone too. */
  stick?: "never" | "always";
  /**
   * The layout's row, where the bar is the only box it has: from 640 what
   * wraps the bar is `display: contents`.
   */
  row?: { name: string; classes: string | undefined } | undefined;
  /** The filters part's own class in the layout. */
  className?: string | undefined;
}) {
  const entity = useEntityName(page.parameter, useValueNames());
  const shell = useQuery(shellQuery);
  const sentinel = useRef<HTMLDivElement>(null);
  const bar = useRef<HTMLFieldSetElement>(null);
  const { stuck, headingPast } = useStuck(sentinel, bar, aboveHeading);
  const listed = filters.filter((filter) => page.filters.includes(filter.name));
  const shown = [
    ...listed.filter((filter) => filter.needed !== undefined),
    ...listed.filter((filter) => filter.needed === undefined),
  ];
  const dimensions = shown.filter((filter) => filter.kind === "dimension");
  const empty =
    compact &&
    shown.length === 0 &&
    !framed &&
    trailing === undefined &&
    actions === undefined;
  const fold = useBarFold(bar, !empty);
  if (empty)
    return row !== undefined && views ? (
      <div className={row.classes} data-mb-row={row.name}>
        {views}
      </div>
    ) : (
      (views ?? null)
    );
  const resets = dimensions.some(
    (filter) => dimensionDefault(filter).length > 0,
  );
  const reset = clear !== undefined && (
    <ClearFiltersButton clear={clear} resets={resets} />
  );
  // A layout with a middle group arranges the bar's own boxes itself.
  const Chips = middle === undefined ? ChipsBox : Fragment;
  return (
    <BarFoldContext value={fold.fold}>
      <div ref={sentinel} data-filter-sentinel aria-hidden="true" />
      <fieldset
        ref={bar}
        data-mb-part="filters"
        data-mb-row={row?.name}
        data-dashboard-filters={aboveHeading ? "" : undefined}
        data-stuck={stuck ? "" : undefined}
        data-material-layer={stuck ? "bar" : undefined}
        className={`filter-bar z-10 m-0 flex min-w-0 flex-wrap items-center gap-2 border-0 border-b border-border bg-surface py-2 ${STICK[stick ?? "wide"]} ${compact ? "page-filters mb-(--density-gap) px-0" : "-mx-(--sheet-pad-x) -mt-(--sheet-pad-top) mb-4 px-(--sheet-pad-x)"}${[row?.classes, className].map((each) => (each ? ` ${each}` : "")).join("")}`}
      >
        <legend className="sr-only">Filters</legend>
        {nameWhenStuck && (!aboveHeading || headingPast) && (
          <span className="filter-bar-title mr-2" aria-hidden="true">
            {entity === "" || entity === undefined ? page.title : entity}
          </span>
        )}
        <Chips>
          {before}
          {atEnd && <span className="ms-auto" data-mb-push="" />}
          <ChosenContext
            value={chosenFilters(shown, values.dimensions, shell.data?.filters)}
          >
            <FilterChips
              shown={shown}
              values={values}
              off={off}
              order={order}
              shows={fold.shows}
              bar={bar}
            />
          </ChosenContext>
          {!aboveHeading && reset}
          {views}
          {middle !== undefined && <div data-mb-group="middle">{middle}</div>}
        </Chips>
        {(trailing !== undefined ||
          actions !== undefined ||
          (aboveHeading && clear !== undefined)) && (
          <span
            data-filter-end
            className="filter-end ms-auto flex min-w-0 flex-wrap items-center justify-end gap-2"
          >
            {trailing}
            {aboveHeading && fold.shows.clear && reset}
            {actions !== undefined && (
              <StripEnd
                bar={fold}
                clear={
                  aboveHeading &&
                  clear !== undefined && (
                    <ClearFiltersButton
                      clear={() => {
                        fold.setOpen(false);
                        clear();
                      }}
                      resets={resets}
                      row
                    />
                  )
                }
              >
                {actions}
              </StripEnd>
            )}
          </span>
        )}
      </fieldset>
    </BarFoldContext>
  );
}
