import { valueMatches } from "@metrics-book/charts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { Check, ChevronsUpDown } from "lucide-react";
import {
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from "react";
import { ApiError } from "../api/client";
import { meQuery } from "../shell/theme";
import { moveBetweenRows, Popover } from "../shell/popover";
import { EmptyState, Loading, RequestFailure } from "../shell/states";
import { readable, sentence } from "../shell/text";
import type { Page } from "./data";
import {
  entitiesQuery,
  type Entity,
  entityHead,
  entityQuery,
  keyList,
  openable,
  type EntityParameter,
  useEntityName,
  withEntity,
  shownField,
} from "./entity";
import { NarrowedLine } from "./narrowed-line";
import { asHeld, narrowedBy, outsideOf, type Chosen } from "./narrowing";
import { useNameOf, useValueNames } from "./value-names";
import type { FilterSearch } from "./filters";
import { whenIdle } from "./last-view";
import { lastEntity } from "./shared-filters";
import { useSharedPerson } from "./use-filters";

type PickerProps = {
  page: Pick<Page, "path">;
  parameter: EntityParameter;
  /** The page's own filters: a link to another entity keeps them. */
  filters: FilterSearch;
};

/** The text once typing has paused, so each letter does not ask the warehouse. */
function usePaused(text: string) {
  const [paused, setPaused] = useState(text);
  useEffect(() => {
    const timer = setTimeout(() => {
      setPaused(text);
    }, 250);
    return () => {
      clearTimeout(timer);
    };
  }, [text]);
  return paused;
}

const NO_NARROWERS: readonly Chosen[] = [];

/**
 * A dimension's values by name, searched by name or key, however many there
 * are: past the first 1,000 a search asks the warehouse. `row` draws each one,
 * told whether another shares its name. Enter takes the first.
 */
export function ChoiceList({
  parameter,
  placeholder,
  hidden,
  accepts = () => true,
  chosen = [],
  chosenFirst = false,
  within = NO_NARROWERS,
  row,
}: {
  parameter: EntityParameter;
  placeholder: string;
  /** What a reader whose values are masked is told. */
  hidden: string;
  /** Which of the values may be chosen here. */
  accepts?: (key: string) => boolean;
  /** Values already chosen: listed too when the data no longer holds them. */
  chosen?: readonly string[];
  /** Those lead the list until a search. */
  chosenFirst?: boolean;
  /** The other chosen filters that narrow this list. */
  within?: readonly Chosen[];
  /** `shown` is the name as a person reads it; `name` is as stored. */
  row: (
    entity: Entity & { shown: string },
    shared: boolean,
    /** A chosen value the narrowing leaves out. */
    missing: boolean,
  ) => ReactNode;
}) {
  const rows = useRef<HTMLDivElement>(null);
  const searchBox = useRef<HTMLInputElement>(null);
  const [showsAll, setShowsAll] = useState(false);
  const by = showsAll ? NO_NARROWERS : within;
  const [text, setText] = useState("");
  const nameOf = useNameOf();
  const search = text.trim();
  const paused = usePaused(search);
  const all = useQuery(entitiesQuery(parameter, "", by));
  // What the narrowing left out stays marked while every value shows.
  const narrow = useQuery(entitiesQuery(parameter, "", within));
  const narrowing = narrowedBy(narrow, within);
  const { outside, marked } = outsideOf(chosen, keyList(narrow.data));
  const narrows = !showsAll && narrowing.length > 0;
  // The whole list is searched here; a cut one asks for the rest.
  const asks = all.data?.cut === true && paused !== "";
  const rest = useQuery({
    ...entitiesQuery(parameter, paused, by),
    ...(!asks && { enabled: false }),
  });
  // That search reads names; this one finds an exact key.
  const exact = useQuery({
    ...entityQuery(parameter, paused, by),
    ...(!asks && { enabled: false }),
  });
  const searching =
    all.data?.cut === true &&
    search !== "" &&
    (paused !== search || rest.isPending || exact.isPending);
  const sought = search.toLowerCase();
  const found = [
    ...new Map(
      [
        ...(all.data === undefined || all.data.masked
          ? []
          : chosen.map((key) => ({ key, name: key }))),
        ...(all.data?.entities ?? []),
        ...(asks
          ? [...(rest.data?.entities ?? []), ...(exact.data?.entities ?? [])]
          : []),
      ]
        .map((each) => ({
          ...each,
          key: asHeld(each.key, chosen, all.data?.numeric),
        }))
        .map((each) => [each.key, each]),
    ).values(),
  ]
    .filter(
      ({ key, name }) =>
        accepts(key) &&
        (valueMatches(
          search,
          name,
          nameOf(name, shownField(parameter, { key, name })),
        ) ||
          key.toLowerCase().includes(sought)),
    )
    // Those the narrowing leaves out come first, to be unticked. During a
    // search they come last: Enter takes the first row, and would untick one.
    .sort(
      (a, b) =>
        (chosenFirst && search === ""
          ? Number(chosen.includes(b.key)) - Number(chosen.includes(a.key))
          : 0) ||
        (search === "" ? 1 : -1) *
          (Number(outside.includes(b.key)) - Number(outside.includes(a.key))) ||
        a.name.localeCompare(b.name),
    )
    .map((each) => ({
      ...each,
      shown: nameOf(each.name, shownField(parameter, each)),
    }));
  // Two entities may share a name; their keys tell them apart.
  const names = Map.groupBy(found, ({ shown }) => shown);
  // A masked name cannot be searched, and its key still can.
  const unnamed =
    rest.error instanceof ApiError &&
    rest.error.kind.startsWith("masked_field_");
  const error =
    all.error ?? (asks ? (unnamed ? exact.error : rest.error) : null);
  const what = readable(parameter.name).toLowerCase();
  return (
    <>
      <input
        ref={searchBox}
        type="search"
        className="field pop-search"
        aria-label={`Search ${what}`}
        placeholder={placeholder}
        autoComplete="off"
        value={text}
        onChange={(event) => {
          setText(event.target.value);
        }}
        onKeyDown={(event) => {
          if (event.key !== "Enter") return;
          event.preventDefault();
          rows.current?.querySelector<HTMLElement>("a, button, input")?.click();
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
      <RequestFailure error={error} />
      {error === null && (all.isPending || searching) && (
        <p role="status" className="pop-note">
          {searching ? "Searching" : "Loading the list"}
        </p>
      )}
      {error === null &&
        !all.isPending &&
        !searching &&
        (found.length === 0 ||
          (narrows && all.data?.entities.length === 0)) && (
          <p role="status" className="pop-note">
            {all.data?.masked === true
              ? hidden
              : narrows
                ? "No value matches."
                : search === ""
                  ? "Nothing to choose from."
                  : "Nothing matches."}
          </p>
        )}
      <div ref={rows} className="contents">
        {found.map((each) =>
          row(
            each,
            (names.get(each.shown)?.length ?? 0) > 1,
            marked.includes(each.key),
          ),
        )}
      </div>
      {all.data?.cut === true && search === "" && (
        <p className="pop-note">
          These are 1,000 of them. Search to find any other.
        </p>
      )}
    </>
  );
}

/**
 * The entities of a page. Each row is a link to the same page, or the same
 * tab, for that entity.
 */
function EntityList({
  page,
  parameter,
  filters,
  picked,
}: PickerProps & { picked?: () => void }) {
  const client = useQueryClient();
  const what = readable(parameter.name).toLowerCase();
  return (
    <ChoiceList
      parameter={parameter}
      placeholder="Search by name or key"
      hidden={`The ${what} keys are hidden from you, so none can be opened here.`}
      accepts={openable}
      row={(each, shared) => (
        <Link
          key={each.key}
          to="/pages/$"
          params={{
            _splat: withEntity(page.path, parameter.name, each.key),
          }}
          search={filters}
          className="opt-row no-underline"
          title={each.key}
          activeOptions={{ exact: true, includeSearch: false }}
          activeProps={{}}
          onClick={() => {
            client.setQueryData(entityQuery(parameter, each.key).queryKey, {
              entities: [{ key: each.key, name: each.name }],
              cut: false,
              masked: false,
              by: [],
            });
            picked?.();
          }}
        >
          <span className="min-w-0 truncate">{each.shown}</span>
          {each.key === parameter.value ? (
            <Check size={16} aria-hidden="true" className="opt-check" />
          ) : (
            shared && (
              <span className="opt-meta min-w-0 truncate">{each.key}</span>
            )
          )}
        </Link>
      )}
    />
  );
}

/** Beside an entity page's title: which entity it shows, and the way to another. */
export function EntitySwitcher(props: PickerProps) {
  const { parameter } = props;
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const client = useQueryClient();
  const name = useEntityName(parameter, useValueNames());
  const what = sentence(parameter.name);
  // Opened from a link, the address holds only the key. The name is read once
  // the browser is idle, so it never waits in front of the page's own numbers.
  const unnamed = name === undefined;
  const { value } = parameter;
  useEffect(() => {
    if (!unnamed) return;
    return whenIdle(() => {
      // A name it cannot read leaves the key on show.
      client.query(entityQuery(parameter, value)).catch(() => undefined);
    });
    // The page's definition and the key decide the query.
  }, [client, unnamed, value]);
  return (
    <>
      <button
        ref={anchor}
        type="button"
        className="entity-switch"
        data-entity-switcher
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={name === undefined ? what : `${what}: ${name}. Switch`}
        title={`Switch ${readable(parameter.name).toLowerCase()}`}
        onClick={() => {
          setOpen(!open);
        }}
      >
        <ChevronsUpDown size={16} aria-hidden="true" />
      </button>
      <Popover
        anchor={anchor}
        open={open}
        title={`Switch ${readable(parameter.name).toLowerCase()}`}
        onClose={() => {
          setOpen(false);
        }}
      >
        <EntityList
          {...props}
          picked={() => {
            setOpen(false);
          }}
        />
      </Popover>
    </>
  );
}

/**
 * An entity page opened from the sidebar, with no entity in its address: the
 * one this reader opened last, once it is known to still be there for them,
 * otherwise the list to choose from.
 */
export function ChooseEntity({
  page,
  parameter,
  filters,
}: PickerProps & { page: Page }) {
  const navigate = useNavigate();
  const me = useQuery(meQuery);
  const person = useSharedPerson();
  const key =
    parameter.choices === undefined
      ? undefined
      : lastEntity(entityHead(page.path), person);
  const last = useQuery({
    ...entityQuery(parameter, key ?? ""),
    ...(key === undefined && { enabled: false }),
  });
  const back = key === undefined ? undefined : last.data?.entities[0]?.key;
  const to =
    back === undefined
      ? undefined
      : withEntity(page.path, parameter.name, back);
  useEffect(() => {
    if (to === undefined) return;
    void navigate({
      to: "/pages/$",
      params: { _splat: to },
      search: filters,
      replace: true,
    });
    // The filters are the address's own and do not change before this leaves.
  }, [to, navigate]);
  const what = readable(parameter.name).toLowerCase();
  if (
    to !== undefined ||
    (person === undefined && !me.isError) ||
    (key !== undefined && last.isPending)
  )
    return <Loading what="the page" />;
  return (
    <>
      <h1 className="page-title">{page.family?.title ?? page.title}</h1>
      {page.subtitle !== "" && <p className="page-note">{page.subtitle}</p>}
      <div className="mt-4">
        {parameter.choices === undefined ? (
          <EmptyState title={`No ${what} to choose from`}>
            You cannot list them here. Open one from a link or a table.
          </EmptyState>
        ) : (
          <section
            aria-label={`Choose one ${what}`}
            className="panel flex max-h-[75dvh] max-w-(--measure) flex-col gap-px overflow-y-auto"
            data-choose-entity
            onKeyDown={(event: KeyboardEvent<HTMLElement>) => {
              moveBetweenRows(event);
            }}
          >
            <p className="pop-note">Choose one {what} to open this page.</p>
            <EntityList page={page} parameter={parameter} filters={filters} />
          </section>
        )}
      </div>
    </>
  );
}
