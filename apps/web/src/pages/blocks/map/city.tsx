import { valueMatches } from "@metrics-book/charts";
import {
  ArrowDownWideNarrow,
  ArrowLeft,
  ArrowUpNarrowWide,
  ChevronLeft,
  ChevronRight,
  Flame,
  MapPin,
  Maximize,
  Minimize,
  Search,
  SlidersHorizontal,
  Boxes,
  X,
  type LucideIcon,
} from "lucide-react";
import {
  Fragment,
  lazy,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { changeArrow, verdict, type Direction } from "../../../charts/change";
import type { CityMapHandle, Padding } from "../../../charts/city/map";
import type { MapTiles } from "../../../charts/city/tiles";
import {
  numeric,
  pointId,
  pointsInView,
  topPoints,
  type Bounds,
  type MapPoint,
  shownCategory,
} from "../../../charts/map-layout";
import { Hint } from "../../../shell/hint";
import { Explained, type Meaning } from "../../../shell/explained";
import { useBlockView } from "../../block-choices";
import { Presenting } from "../../preview-context";
import { BlockReach, useReachClaim } from "../../reach";
import { MetricSelect } from "../metric-select";
import { NO_PLACES } from "../state";
import { CategoryIcon, tint } from "./category";
import { Photo, type Photos } from "./photo";
import { useFullScreen } from "./full-screen";
import { Range, type Limit } from "./range";
import { Grip, sheetHeight, useSheetSwipe, type Stand } from "./sheet";
import { EVERYWHERE, everyPoint, shownPlace, type Place } from "./place";
import { PlacePicker } from "./place-picker";
import { HeatSwitch } from "./heat";
import "./city.css";
import { BlockSkeleton } from "../skeleton";

const CityMap = lazy(() => import("../../../charts/city/map"));

type View = "points" | "heatmap" | "clusters";
const VIEWS: Readonly<Record<View, { name: string; icon: LucideIcon }>> = {
  points: { name: "Points", icon: MapPin },
  heatmap: { name: "Heatmap", icon: Flame },
  clusters: { name: "Clusters", icon: Boxes },
};

/** From this width the list floats beside the points; below it, it is a sheet over the map's foot. */
const BESIDE = 760;
/** The points by value, highest or lowest first; those without a number come last either way. */
function rankPoints(points: readonly MapPoint[], lowest: boolean) {
  const ranked = topPoints(points, points.length);
  if (!lowest) return ranked;
  const without = ranked.findIndex(({ value }) => !numeric(value));
  const numbers = without < 0 ? ranked.length : without;
  return [...ranked.slice(0, numbers).reverse(), ...ranked.slice(numbers)];
}

/** How many points the list draws at first, and again each time the reader asks for more. */
const LISTED = 40;
/** A print holds this many, each on two lines. */
const PRINTED = 7;

/** A point's change on the comparison period, coloured by whether that is better. */
export type PointChange = {
  text: string;
  /** The relative change, whose sign the arrow follows. */
  change: number;
  direction: Direction;
};

function Change({ text, change, direction }: PointChange) {
  const result = verdict(change, direction, change);
  return (
    <span className="city-change" data-verdict={result ?? undefined}>
      {changeArrow(change, result)}
      {text}
    </span>
  );
}

/** What a point rests on, such as 536 orders, and what that metric is. */
export type PointCount = {
  text: string;
  label: string;
  meaning?: Meaning | undefined;
};

/** One metric the reader can sort and filter the places by. */
export type CityMetric = {
  value: string;
  name: string;
  /** What the metric is, where this reader may see it. */
  meaning?: Meaning;
  text: (value: MapPoint["value"]) => string;
  /** The value as short as a mark on the map writes it; `text` when it has no form of its own. */
  short?: (value: MapPoint["value"]) => string;
  /** Each point's value by its id; undefined until it is read. */
  values: ReadonlyMap<string, MapPoint["value"]> | undefined;
  /** Only its highest values were read, so a point without one has a lower one. */
  capped: boolean;
  failed: boolean;
};

/** The limits the reader set, by metric. */
type Limits = Readonly<Record<string, Limit>>;

/** A heat layer under the points: its places, its metric's name and whether it is on. */
export type CityHeat = {
  points: readonly MapPoint[];
  name: string;
  shown: boolean;
  onShown: (shown: boolean) => void;
};

export type CityProps = {
  tiles: MapTiles & { version: string };
  places: readonly Place[];
  /** The place the address names. */
  asked: string | undefined;
  /** Whether the map opens on all its points instead of the first place. */
  opensEverywhere: boolean;
  onPlace: (name: string) => void;
  points: readonly MapPoint[];
  /** The answer was cut at the cap, so there are more points than these. */
  capped: boolean;
  categories: ReadonlyMap<string, string>;
  metrics: readonly CityMetric[];
  /** The metric that only counts what each point rests on: the list and the filters show it, so it is no choice. */
  counted?: string | undefined;
  /** The metric asked for, and the one whose numbers `points` hold until that arrives. */
  chosen: string;
  drawn: string;
  busy: boolean;
  onMetric: (value: string) => void;
  /** The reader opened the filters, so every metric's values are needed. */
  onFilters: () => void;
  changeOf: (point: MapPoint) => PointChange | null;
  /** What a point rests on, such as its orders. */
  countOf?: (point: MapPoint) => PointCount | null;
  /** Why a point shows no value, such as too few orders; null when it shows one. */
  quietOf?: (point: MapPoint) => string | null;
  /** The values are amounts: the larger one has the larger mark. */
  sized?: boolean;
  /** The points are coloured by what each has more of, so that is named before how much. */
  leads?: boolean;
  views: readonly View[];
  /** The places have photos, so the list keeps their room while they load. */
  pictured?: boolean;
  photos: Photos;
  /** The points the list shows, so their photos can be read. */
  onListed: (points: readonly MapPoint[]) => void;
  /** What the map leaves out, said behind a question mark. */
  notes: string;
  /** Places drawn as heat under the points, and its switch; null when the map has none. */
  heat?: CityHeat | null;
  actions: ReactNode;
  /** The metrics stand as buttons on the map, not only under Sort by. */
  switches?: boolean;
  /** What a point is made of, drawn above its page; null when the map has no mix. */
  mix?: ((point: MapPoint) => ReactNode) | null;
  /** The page a point opens, drawn in the panel; null when points open nothing. */
  page: ((point: MapPoint) => ReactNode) | null;
  /** Drawn for a print or a preview, where nothing can be pressed. */
  still: boolean;
  onUnable: () => void;
};

/**
 * The city map: streets under the points, the place picker, and the list that
 * follows what is in view. A point opens its own page in the same panel, as a
 * maps app opens a place.
 */
export function City({
  tiles,
  places,
  asked,
  opensEverywhere,
  onPlace,
  points,
  capped,
  categories,
  metrics,
  counted,
  chosen,
  drawn,
  busy,
  onMetric,
  onFilters,
  changeOf,
  countOf,
  quietOf,
  sized = false,
  leads = false,
  views,
  pictured = false,
  photos,
  onListed,
  notes,
  heat = null,
  actions,
  switches = false,
  mix = null,
  page,
  still,
  onUnable,
}: CityProps) {
  // Its mark stands in the panel, also while the panel shows one place.
  useReachClaim();
  const root = useRef<HTMLDivElement>(null);
  const map = useRef<CityMapHandle>(null);
  const panel = useRef<HTMLElement>(null);
  // Unknown until the block is measured: the map is drawn once, for the room
  // the list leaves it, so it waits for that.
  const [wide, setWide] = useState<boolean>();
  const beside = wide ?? true;
  const [height, setHeight] = useState(0);
  // How far down the choices reach over the map: a narrow one has them on two lines.
  // With the types and without them, which leave the map for a risen list.
  const [covered, setCovered] = useState({ all: 0, bare: 0 });
  const [folded, setFolded] = useState(false);
  // A phone's map opens with the list lowered to its search, the map in sight:
  // a drag, a tap on the grip or a point raises it.
  const [stand, setStand] = useState<Stand>("peek");
  const [viewed, setView] = useBlockView("map", "view");
  const view = views.find((each) => each === viewed) ?? views[0] ?? "points";
  const [types, setOnly] = useBlockView("map", "types");
  const only = useMemo(() => [types ?? []].flat(), [types]);
  const [search, setSearch] = useState("");
  const [lowest, setLowest] = useState(false);
  const [filtering, setFiltering] = useState(false);
  const [limits, setLimits] = useState<Limits>({});
  const [bounds, setBounds] = useState<Bounds | null>(null);
  const [opened, setOpened] = useState<string | null>(null);
  const [hot, setHot] = useState<string | null>(null);
  const [most, setMost] = useState(LISTED);
  const [missing, setMissing] = useState(false);
  const { full, enter, leave } = useFullScreen(root);
  const presenting = useContext(Presenting);
  const screenName = full ? "Leave full screen" : "Full screen";

  useLayoutEffect(() => {
    const element = root.current;
    if (element === null) return;
    const measure = () => {
      setWide(element.clientWidth >= BESIDE);
      setHeight(element.clientHeight);
      // Whatever floats over the top of the map: the metric's choice and the
      // types, which wrap to a second row on a phone.
      const over = [...element.querySelectorAll<HTMLElement>("[data-choices]")];
      const reach = (each: HTMLElement) =>
        each.getBoundingClientRect().bottom -
        element.getBoundingClientRect().top;
      const all = Math.max(0, ...over.map(reach));
      const bare = Math.max(
        0,
        ...over.filter((each) => !each.matches(".city-chips")).map(reach),
      );
      setCovered((was) =>
        was.all === all && was.bare === bare ? was : { all, bare },
      );
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    const bar = element.querySelector(".city-bar");
    if (bar !== null) observer.observe(bar);
    return () => {
      observer.disconnect();
    };
  }, []);

  // A print has the whole list under the map, where nothing can be pulled up.
  const sheet = !beside && !still;
  const drawSheet = useCallback((to: number, dragging: boolean) => {
    root.current?.style.setProperty("--sheet", `${String(to)}px`);
    root.current?.toggleAttribute("data-dragging", dragging);
  }, []);
  const standAt = (next: Stand) => {
    drawSheet(sheetHeight(next, height, opened !== null), false);
    setStand(next);
  };
  useLayoutEffect(() => {
    drawSheet(sheetHeight(stand, height, opened !== null), false);
  }, [drawSheet, stand, height, opened]);
  const sheetProps = {
    stand,
    block: height,
    open: opened !== null,
    onDrag: (to: number) => {
      drawSheet(to, true);
    },
    onStand: standAt,
  };
  useSheetSwipe(panel, sheet, sheetProps);
  const raise = () => {
    if (sheet) standAt("full");
  };

  const { counts, place } = useMemo(
    () => shownPlace(places, points, asked, opensEverywhere),
    [places, points, asked, opensEverywhere],
  );
  const everywhere = place === undefined;
  const start = useMemo(
    () =>
      place?.bounds ??
      everyPoint(places, points) ?? {
        west: -180,
        south: -60,
        east: 180,
        north: 75,
      },
    [place, places, points],
  );
  // A new place, not a new answer for the same one, moves the map.
  const standing = place?.name ?? EVERYWHERE;
  const stood = useRef(standing);
  useEffect(() => {
    if (stood.current === standing) return;
    stood.current = standing;
    map.current?.show(start);
  }, [standing, start]);

  // A full screen can put the list beside the map, over land the reader saw.
  const saw = useRef<Bounds | null>(null);
  useEffect(() => {
    if (beside && saw.current !== null) map.current?.show(saw.current);
    saw.current = null;
  }, [beside]);

  // The category filter belongs to the points on the map now.
  const kinds = useMemo(
    () =>
      [...categories.keys()].filter((name) =>
        points.some((point) => point.category === name),
      ),
    [categories, points],
  );
  const metric = metrics.find(({ value }) => value === drawn) ?? metrics[0];
  const others = metrics.filter(({ value }) => value !== counted);
  const choices = others.length > 0 ? others : metrics;
  const metricName = metric?.name ?? "";
  const text = useMemo(() => metric?.text ?? String, [metric]);
  const short = metric?.short ?? text;
  const words = search.trim().toLowerCase();
  const shown = useMemo(() => {
    const wanted = only.filter((name) => kinds.includes(name));
    const ranges = Object.entries(limits).flatMap(([value, range]) => {
      const read = metrics.find((each) => each.value === value);
      return read?.values === undefined || read.failed
        ? []
        : [{ values: read.values, capped: read.capped, range }];
    });
    return points.filter(
      (point) =>
        (wanted.length === 0 || wanted.includes(point.category ?? "")) &&
        (words === "" || valueMatches(words, point.key, point.label)) &&
        ranges.every(({ values, capped: cut, range: [low, high] }) => {
          const value = values.get(pointId(point));
          if (value === undefined && cut) return low === null;
          return (
            value !== undefined &&
            numeric(value) &&
            (low === null || value >= low) &&
            (high === null || value <= high)
          );
        }),
    );
  }, [points, only, kinds, words, limits, metrics]);
  const find = (id: string | null) =>
    id === null ? null : (shown.find((point) => pointId(point) === id) ?? null);
  const open = find(opened);
  // A point that left the map is closed, so it does not open by itself later.
  if (opened !== null && open === null) setOpened(null);
  // A search looks everywhere; otherwise the list is what the map shows.
  const found = useMemo(
    () => (words === "" ? pointsInView(shown, bounds) : shown),
    [shown, bounds, words],
  );
  const listed = useMemo(() => {
    const ranked = rankPoints(found, lowest);
    return ranked.slice(0, still ? PRINTED : most);
  }, [found, lowest, most, still]);
  useEffect(() => {
    onListed(listed);
  }, [onListed, listed]);
  const limited = Object.keys(limits).length;
  const problem = metrics
    .filter(
      ({ value, failed }) =>
        failed && (value === chosen || limits[value] !== undefined),
    )
    .map(({ name }) => `${name} did not load.`)
    .join(" ");

  const listsTypes = sheet && stand !== "peek" && kinds.length > 1;
  const padding = useMemo<Padding>(
    () =>
      beside
        ? {
            top: Math.max(68, covered.all + 14),
            right: 28,
            bottom: 36,
            left: folded ? 40 : 424,
          }
        : {
            // A risen list holds the types, and the room comes with it.
            top: Math.max(60, (listsTypes ? covered.bare : covered.all) + 14),
            // Clear of the view and zoom buttons.
            right: still ? 20 : 64,
            // A full sheet hides the map, so the map stays as it was.
            bottom: sheet
              ? sheetHeight(stand === "peek" ? "peek" : "half", height) + 24
              : 40,
            left: 20,
          },
    [beside, folded, sheet, stand, height, still, covered, listsTypes],
  );
  // Back from a point, the list stands where the reader left it.
  const left = useRef<{ top: number; id: string } | null>(null);
  const openPoint = useCallback((point: MapPoint) => {
    const id = pointId(point);
    const list = panel.current?.querySelector(".city-scroll:not([data-open])");
    if (list) left.current = { top: list.scrollTop, id };
    setOpened(id);
    // A point opens in the list's place, with the point itself in sight.
    setFolded(false);
    setStand("half");
  }, []);
  const openId = open === null ? null : pointId(open);
  // With no page and no parts to show, an open point is a small card.
  const brief = open !== null && mix === null && page === null;
  // After the map has taken in the room the list leaves it.
  const toReveal = useRef(open);
  useEffect(() => {
    toReveal.current = open;
  });
  useEffect(() => {
    if (openId !== null && toReveal.current !== null)
      map.current?.reveal(toReveal.current);
  }, [openId]);
  useLayoutEffect(() => {
    const scroll = panel.current?.querySelector(".city-scroll");
    if (scroll == null) return;
    const was = left.current;
    scroll.scrollTop = openId === null ? (was?.top ?? 0) : 0;
    if (openId !== null || was === null) return;
    left.current = null;
    [...scroll.querySelectorAll<HTMLElement>("[data-point]")]
      .find((card) => card.dataset.point === was.id)
      ?.focus({ preventScroll: true });
  }, [openId]);
  const close = () => {
    setOpened(null);
    // The list holds what the map shows, so the map goes back with it.
    map.current?.leave();
  };
  const onHover = useCallback((point: MapPoint | null) => {
    setHot(point === null ? null : pointId(point));
  }, []);

  const heatSwitch = heat !== null && heat.points.length > 0 && (
    <HeatSwitch
      name={heat.name}
      shown={heat.shown}
      onShown={heat.onShown}
      still={still}
      chip
    />
  );
  // The types, over the map; on a phone with its list risen, at the head of
  // the list, so the map keeps the room between its choices and the list.
  const typeChips = (over: boolean) => (
    <div
      className="city-chips"
      role="group"
      aria-label="Type"
      data-choices={over ? "" : undefined}
      // Kept in its place, unseen, so the room it takes is known at once.
      data-away={over && listsTypes ? "" : undefined}
      inert={over && listsTypes}
    >
      {kinds.map((name) => {
        const on = only.includes(name);
        return (
          <button
            key={name}
            type="button"
            className="city-chip"
            aria-pressed={on}
            onClick={() => {
              setOnly(
                on ? only.filter((each) => each !== name) : [...only, name],
              );
            }}
          >
            <span className="city-chip-icon" ref={tint(categories.get(name))}>
              <CategoryIcon category={name} size={15} />
            </span>
            {shownCategory(name, points)}
            {on && <X size={14} aria-hidden="true" />}
          </button>
        );
      })}
    </div>
  );
  // Paper shows no button or select, so a print says the same in plain text.
  const bar = still ? (
    <div className="city-bar">
      <p className="city-place">
        <MapPin size={17} aria-hidden="true" />
        {everywhere ? "Everywhere" : standing}
      </p>
      {heatSwitch}
      {only
        .filter((name) => kinds.includes(name))
        .map((name) => (
          <span key={name} className="city-chip">
            <span className="city-chip-icon" ref={tint(categories.get(name))}>
              <CategoryIcon category={name} size={15} />
            </span>
            {shownCategory(name, points)}
          </span>
        ))}
    </div>
  ) : (
    <div className="city-bar" data-wraps={switches ? "" : undefined}>
      <label className="city-place">
        <MapPin size={17} aria-hidden="true" />
        <PlacePicker
          places={places}
          counts={counts}
          hasPoints={points.length > 0}
          value={standing}
          onPlace={(name) => {
            // The reader is at the picker, so the closed point's card takes no focus.
            left.current = null;
            setOpened(null);
            onPlace(name);
          }}
        />
      </label>
      {/* Buttons where the names fit whole; a phone has a menu, which cuts none. */}
      {switches && !beside && (
        <div className="city-pick" data-choices>
          <MetricSelect
            label="Show"
            meaning={metrics.find(({ value }) => value === chosen)?.meaning}
            labelClass="city-metric"
            value={chosen}
            onChange={(event) => {
              onMetric(event.target.value);
            }}
          >
            {choices.map(({ value, name }) => (
              <option key={value} value={value}>
                {name}
              </option>
            ))}
          </MetricSelect>
        </div>
      )}
      {switches && beside && (
        <div
          className="city-switch"
          role="group"
          aria-label="Show"
          data-choices
        >
          {choices.map(({ value, name, meaning }) => (
            <button
              key={value}
              type="button"
              aria-pressed={value === chosen}
              onClick={() => {
                onMetric(value);
              }}
            >
              <Explained meaning={meaning} opens={value === chosen}>
                {name}
              </Explained>
            </button>
          ))}
        </div>
      )}
      {/* The heat's switch comes before the types, so a narrow bar shows it. */}
      {heatSwitch}
      {kinds.length > 1 && typeChips(true)}
    </div>
  );
  const count =
    words === ""
      ? `${capped ? "At least " : ""}${found.length.toLocaleString()} in view`
      : `${found.length.toLocaleString()} found`;
  const cut = still && found.length > listed.length;
  return (
    <div
      ref={root}
      className="city"
      data-map
      data-layout={beside ? "beside" : "stacked"}
      data-still={still ? "" : undefined}
      data-sheet={sheet ? "" : undefined}
      data-raised={sheet && stand === "full" && open !== null ? "" : undefined}
      data-folded={beside && folded ? "" : undefined}
      data-brief={brief ? "" : undefined}
      data-fills-screen={full ? "" : undefined}
      aria-busy={busy}
    >
      <div className="city-map">
        {wide !== undefined && (
          <Suspense
            fallback={
              // A page is not settled, so not exported, while its map's code loads.
              <div data-custom-settled="pending" className="city-loading">
                <BlockSkeleton what="the map" shape="map" height="fill" />
              </div>
            }
          >
            <CityMap
              ref={map}
              tiles={tiles}
              points={shown}
              heat={heat?.shown === true ? heat.points : undefined}
              view={view}
              lowest={lowest}
              categories={categories}
              text={short}
              sized={sized}
              start={start}
              padding={padding}
              open={open}
              hot={find(hot)}
              label={`${metricName} on a map of ${everywhere ? "every place" : standing}. The points in view are listed beside it.`}
              onBounds={setBounds}
              onHover={onHover}
              onOpen={openPoint}
              onMissing={setMissing}
              still={still}
              onUnable={onUnable}
            />
          </Suspense>
        )}
        {bar}
        {!still && !presenting && (
          <button
            type="button"
            className="city-screen"
            data-full-screen
            aria-label={screenName}
            title={screenName}
            onClick={() => {
              if (full) leave();
              else {
                saw.current = beside ? null : bounds;
                enter();
              }
            }}
          >
            {full ? (
              <Minimize size={18} aria-hidden="true" />
            ) : (
              <Maximize size={18} aria-hidden="true" />
            )}
          </button>
        )}
        {views.length > 1 && (
          <div className="city-views" role="group" aria-label="View">
            {views.map((each) => {
              const { name, icon: Icon } = VIEWS[each];
              return (
                <button
                  key={each}
                  type="button"
                  aria-pressed={view === each}
                  aria-label={name}
                  title={name}
                  onClick={() => {
                    setView(each);
                  }}
                >
                  <Icon size={17} aria-hidden="true" />
                </button>
              );
            })}
          </div>
        )}
        <p className="city-credit">
          {tiles.credits.map(({ label, url }, index) => (
            <Fragment key={url}>
              {index > 0 && " "}
              <a href={url} target="_blank" rel="noreferrer">
                {label}
              </a>
            </Fragment>
          ))}
        </p>
        {missing && (
          <p className="city-missing" role="status">
            Some streets did not load.
          </p>
        )}
      </div>
      {beside && !still && (
        <button
          type="button"
          className="city-fold"
          aria-label={folded ? "Show the list" : "Hide the list"}
          title={folded ? "Show the list" : "Hide the list"}
          onClick={() => {
            setFolded(!folded);
          }}
        >
          {folded ? (
            <ChevronRight size={18} aria-hidden="true" />
          ) : (
            <ChevronLeft size={18} aria-hidden="true" />
          )}
        </button>
      )}
      <section
        ref={panel}
        className="city-panel"
        aria-label="Places on the map"
        inert={beside && folded}
        onFocus={({ target }) => {
          // Whoever types or tabs into a lowered list needs it. The buttons of
          // its first row are in sight, and must not move while pressed.
          if (
            !sheet ||
            target.matches(".city-grip, .city-search button, .city-back button")
          )
            return;
          if (target.matches("input[role=searchbox]")) raise();
          else if (stand === "peek") standAt("half");
        }}
      >
        {sheet && <Grip {...sheetProps} />}
        {open === null ? (
          <div className="city-scroll">
            <header
              className="city-head"
              data-filtering={filtering ? "" : undefined}
            >
              <label className="city-search">
                <Search size={18} aria-hidden="true" />
                <input
                  type="text"
                  role="searchbox"
                  aria-label="Search by name"
                  placeholder="Search by name"
                  autoComplete="off"
                  value={search}
                  // Lowering the sheet leaves the focus here, so a tap or a
                  // letter raises it again.
                  onClick={raise}
                  onChange={(event) => {
                    raise();
                    setSearch(event.target.value);
                  }}
                  onKeyDown={(event) => {
                    const first = listed[0];
                    if (event.key === "Enter" && words !== "" && first)
                      openPoint(first);
                    if (event.key === "Escape" && search !== "") {
                      // Clears the search first, and leaves full screen next.
                      event.preventDefault();
                      setSearch("");
                    }
                  }}
                />
                {search !== "" && (
                  <button
                    type="button"
                    aria-label="Clear the search"
                    onClick={() => {
                      setSearch("");
                    }}
                  >
                    <X size={17} aria-hidden="true" />
                  </button>
                )}
              </label>
              {listsTypes && typeChips(false)}
              <div className="city-sort">
                <MetricSelect
                  label="Sort by"
                  meaning={
                    metrics.find(({ value }) => value === chosen)?.meaning
                  }
                  labelClass="city-metric"
                  value={chosen}
                  onChange={(event) => {
                    onMetric(event.target.value);
                  }}
                >
                  {choices.map(({ value, name }) => (
                    <option key={value} value={value}>
                      {name}
                    </option>
                  ))}
                </MetricSelect>
                <button
                  type="button"
                  className="icon-button"
                  aria-label={lowest ? "Lowest first" : "Highest first"}
                  title={lowest ? "Lowest first" : "Highest first"}
                  onClick={() => {
                    setLowest(!lowest);
                  }}
                >
                  {lowest ? (
                    <ArrowUpNarrowWide size={17} aria-hidden="true" />
                  ) : (
                    <ArrowDownWideNarrow size={17} aria-hidden="true" />
                  )}
                </button>
                <button
                  type="button"
                  className="icon-button city-filter"
                  aria-label={
                    limited === 0 ? "Filters" : `Filters, ${String(limited)} on`
                  }
                  title="Filters"
                  aria-expanded={filtering}
                  data-on={limited > 0 ? "" : undefined}
                  onClick={() => {
                    if (!filtering) {
                      onFilters();
                      // The open sliders scroll with the list, from its top.
                      const list = panel.current?.querySelector(".city-scroll");
                      if (list) list.scrollTop = 0;
                    }
                    setFiltering(!filtering);
                  }}
                >
                  <SlidersHorizontal size={17} aria-hidden="true" />
                </button>
              </div>
              {filtering && (
                <div className="city-limits">
                  {metrics.map(
                    ({ value, name, meaning, values, failed, text: say }) => (
                      <Range
                        key={value}
                        name={name}
                        meaning={meaning}
                        values={values}
                        failed={failed}
                        text={say}
                        chosen={limits[value]}
                        onChoose={(range) => {
                          const rest = Object.fromEntries(
                            Object.entries(limits).filter(
                              ([each]) => each !== value,
                            ),
                          );
                          setLimits(
                            range === null ? rest : { ...rest, [value]: range },
                          );
                        }}
                      />
                    ),
                  )}
                  {limited > 0 && (
                    <button
                      type="button"
                      className="mb-button justify-self-start"
                      onClick={() => {
                        setLimits({});
                      }}
                    >
                      Clear filters
                    </button>
                  )}
                </div>
              )}
              {problem !== "" && (
                <p className="city-problem" role="status">
                  {problem}
                </p>
              )}
              <p className="city-count">
                {still && <strong>{metricName}</strong>}
                {cut
                  ? `${count}, first ${String(listed.length)} listed`
                  : count}
                {notes !== "" && !still && (
                  <Hint about="the points on the map">{notes}</Hint>
                )}
                <BlockReach side="after" />
              </p>
              {notes !== "" && still && <p className="city-note">{notes}</p>}
            </header>
            <ol className="city-list" data-map-list>
              {listed.map((point) => {
                const id = pointId(point);
                const change = changeOf(point);
                const count = countOf?.(point) ?? null;
                const quiet = quietOf?.(point) ?? null;
                const card = (
                  <>
                    <span className="city-card-text">
                      <span className="city-card-name">{point.label}</span>
                      <span className="city-card-value">
                        {quiet === null ? (
                          <strong>
                            {leads && point.category !== null
                              ? `${point.categoryName ?? point.category} `
                              : ""}
                            {text(point.value)}
                          </strong>
                        ) : (
                          <span className="city-card-quiet">{quiet}</span>
                        )}
                        {change !== null && <Change {...change} />}
                      </span>
                      {count !== null && (
                        <span className="city-card-kind">
                          {count.text}{" "}
                          {/* The card opens the place; the keyboard on it says that, not this. */}
                          <Explained meaning={count.meaning} focus={false}>
                            {count.label}
                          </Explained>
                        </span>
                      )}
                      {point.category !== null && !leads && (
                        <span className="city-card-kind">
                          {point.categoryName ?? point.category}
                        </span>
                      )}
                    </span>
                    {/* A place with neither a photo nor a type has nothing to picture. */}
                    {(pictured || point.category !== null) && (
                      <Photo
                        source={photos.get(point.key)}
                        small={!pictured}
                        colour={
                          point.category === null
                            ? undefined
                            : categories.get(point.category)
                        }
                      >
                        <CategoryIcon category={point.category} size={20} />
                      </Photo>
                    )}
                  </>
                );
                return (
                  <li key={id}>
                    {still ? (
                      <div className="city-card">{card}</div>
                    ) : (
                      <button
                        type="button"
                        className="city-card"
                        data-point={id}
                        data-hot={hot === id ? "" : undefined}
                        onPointerEnter={() => {
                          setHot(id);
                        }}
                        onPointerLeave={() => {
                          setHot(null);
                        }}
                        onFocus={() => {
                          setHot(id);
                        }}
                        onBlur={() => {
                          setHot(null);
                        }}
                        onClick={() => {
                          openPoint(point);
                        }}
                      >
                        {card}
                      </button>
                    )}
                  </li>
                );
              })}
            </ol>
            {listed.length === 0 && (
              <p className="city-empty">
                {points.length === 0
                  ? `${NO_PLACES}.`
                  : words === ""
                    ? "No points in view."
                    : "No match."}
              </p>
            )}
            <footer className="city-foot">
              {found.length > listed.length && !still && (
                <button
                  type="button"
                  className="mb-button"
                  onClick={() => {
                    setMost(most + LISTED);
                  }}
                >
                  Show more
                </button>
              )}
              {actions}
            </footer>
          </div>
        ) : (
          <>
            <div className="city-back">
              <button
                type="button"
                className="icon-button"
                aria-label="Back to the list"
                title="Back to the list"
                autoFocus
                onClick={close}
              >
                <ArrowLeft size={18} aria-hidden="true" />
              </button>
              <h3>{open.label}</h3>
            </div>
            <div className="city-scroll" data-open>
              {/* What a place has more of is said by the parts below, each with its number. */}
              {open.id === undefined && (
                <p className="city-open-value">
                  <Explained
                    alone
                    meaning={
                      metrics.find(({ value }) => value === drawn)?.meaning
                    }
                  >
                    {metricName}
                  </Explained>
                  {((quiet) =>
                    quiet === null ? (
                      <strong>{text(open.value)}</strong>
                    ) : (
                      <span className="city-card-quiet">{quiet}</span>
                    ))(quietOf?.(open) ?? null)}
                  {((change) => change !== null && <Change {...change} />)(
                    changeOf(open),
                  )}
                </p>
              )}
              {brief && open.category !== null && (
                <p className="city-open-kind">
                  {open.categoryName ?? open.category}
                </p>
              )}
              {mix?.(open)}
              {page?.(open)}
            </div>
          </>
        )}
      </section>
    </div>
  );
}
