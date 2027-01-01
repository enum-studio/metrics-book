import { SectionOnly } from "../shell/ui";
import { hashKey, useQuery, useQueryClient } from "@tanstack/react-query";
import { noEntity } from "@metrics-book/charts/page-queries";
import { useEffect, useMemo, useRef, useState } from "react";
import { getRouteApi, Link, Navigate } from "@tanstack/react-router";
import { ApiError } from "../api/client";
import { ErrorState, RefusalState } from "../shell/states";
import { useRecordVisit } from "../home/record-visit";
import { meQuery, useShownTheme } from "../shell/theme";
import { useBlockArrival } from "./arrival";
import { BLOCKS } from "./blocks";
import { inputsOf } from "./blocks/types";
import { figureFilters, periodWords } from "./blocks/guide/value";
import { useGuidesPlace } from "../guides/place";
import { useScrollToHash } from "../guides/scroll-spy";
import { withBlockChoices } from "@metrics-book/charts/page-filters";
import { offeredOpenRows } from "@metrics-book/charts/table-breakdown";
import { MAP_PLACE } from "./blocks/map/place";
import { MetricSheetHost, useMetricSheetSearch } from "./blocks/metric-sheet";
import { BlockControls, PageContent } from "./content";
import { PictureScope } from "./blocks/block-image";
import { AddBlock } from "../space/add-block";
import { useSectionOn } from "../shell/ui";
import { useViewing } from "../shell/viewing";
import { pagesSearch } from "../url-state";
import {
  isGuidePage,
  pageQuery,
  shellQuery,
  type PageFamily,
  type Shell,
} from "./data";
import { entityHead } from "./entity";
import { ChooseEntity, EntitySwitcher } from "./entity-picker";
import { ShellFiltersContext } from "./blocks/shell-filters";
import {
  ChooseNeeded,
  FilterBar,
  useRemoveFilter,
  useSetFilter,
} from "./filter-bar";
import { ExportHold } from "./export-menu";
import { RowFilterHostContext } from "./blocks/table/row-filter-host";
import { chosenFilters } from "./narrowing";
import {
  filtersOf,
  offeredBlockChoices,
  openFilters,
  readFilters,
  tableSplitsOf,
  takenOff,
  blockChoiceKeys,
  blockChoices,
} from "./filters";
import { FreshnessPill, saysFreshness } from "./freshness";
import { PageTabs } from "./page-tabs";
import { Present } from "./present";
import { exportFormat } from "./export-formats";
import { rememberEntity } from "./shared-filters";
import {
  ClearFilters,
  usePageFilters,
  useSharedFilters,
  useSharedPerson,
} from "./use-filters";
import {
  PageReadContext,
  pageReadQuery,
  refreshRead,
  takeReadAhead,
  useSameDays,
} from "./page-read";
import { pagesOf } from "../apps/contract";
import { endLastView, keepLastView, whenIdle } from "./last-view";
import { watchPageTiming } from "./page-timing";
import { BlockChoicesContext, type BlockChoices } from "./block-choices";
import { usePageViewer } from "./viewer";
import { ViewTabs } from "./views";
import { WithLiveSide } from "./blocks/live-side-app";
import { LiveSaid } from "./blocks/table/live-parts";
import { StartButton, useStartActions } from "./blocks/records/start-actions";
import { ActionsPart } from "./layout/actions-part";
import type { BarSlots, DrawnRow, TopParts } from "./layout/page-top";
import { classNames } from "./layout/classes";
import { type Member, placement, rowOf } from "./layout/placement";
import { movable } from "./layout/typing";
import { useLayoutWidth } from "./layout/width";
import { QuestionsPart } from "./layout/questions-part";
import { PageSkeleton } from "./blocks/skeleton";

const route = getRouteApi("/shell/wide/pages/$");

/**
 * The family's tabs, in the row that holds them alone. `path` is the opened
 * address: an entity page's tab paths carry its key.
 */
const tabsOf =
  (family: PageFamily, path: string, className?: string) =>
  (row: DrawnRow | undefined) => (
    <PageTabs family={family} open={path} row={row} className={className} />
  );

/**
 * The first page under an address that is a folder of pages and no page, in
 * the sidebar's order: /pages/partners opens partners/overview. The shell
 * lists only the pages this reader may open.
 */
function firstUnder(path: string, shell: Shell | undefined) {
  const folder = `${path.replace(/\/+$/u, "")}/`;
  return shell?.groups
    .flatMap(({ pages }) => pagesOf(pages))
    .flatMap((page) => [page, ...page.subpages])
    .find((page) => page.path.startsWith(folder) && !page.path.includes("["))
    ?.path;
}

/** A page that may show something live from an app. */
const showsLive = (page: object) =>
  "live_parts" in page || "live_views" in page;

/**
 * One page: its title, filters and each section in
 * order with its blocks laid out by width. An entity page names its value
 * beside the title and holds every block to it; at its own path, with no
 * entity, it offers the entities and reads nothing else.
 */
export default function PageScreen() {
  const { _splat: path = "" } = route.useParams();
  const shell = useQuery(shellQuery);
  const page = useQuery(pageQuery(path));
  useBlockArrival(page.data?.block_keys);
  const parameter = page.data?.parameter ?? null;
  const choosing = noEntity(parameter);
  useRecordVisit("page", path, page.isSuccess && !choosing);
  const search = route.useSearch();
  const format = exportFormat(search.export);
  // An export or Present reads its filters only from the address.
  const shared = useSharedFilters({
    path,
    shell: shell.data,
    page: page.data,
    sharing: format === undefined && !choosing,
  });
  const values = usePageFilters(shared.search);
  const setFilter = useSetFilter();
  const removeFilter = useRemoveFilter();
  // The page's filters as it offers them, and the needed ones still open:
  // until there is none the page reads nothing and offers their values.
  const declared = useMemo(
    () =>
      shell.data === undefined || page.data === undefined
        ? []
        : filtersOf(shell.data, page.data),
    [shell.data, page.data],
  );
  const [open] = openFilters(declared, shared.search);
  const waiting = open !== undefined;
  const theme = useShownTheme();
  const me = useQuery(meQuery);
  const navigate = route.useNavigate();
  const sheet = useMetricSheetSearch();
  const { guide } = useGuidesPlace();
  // The open page's own filters, as its address and exports hold them.
  const ownFilters = useMemo(
    () => readFilters(declared, shared.search),
    [declared, shared.search],
  );
  // The steps and splits the reader chose on the page's trends and tables.
  const choices = useMemo(() => blockChoices(shared.search), [shared.search]);
  // A link to another entity keeps the bar as it is, put away filters too.
  const linkFilters = useMemo(
    () => ({
      ...Object.fromEntries(
        Object.entries(shared.search).filter(([name]) =>
          declared.some((filter) => filter.name === name),
        ),
      ),
      ...choices,
    }),
    [declared, shared.search, choices],
  );
  // The page's read holds the choices that stood when it started, so a shared
  // address reads them at once. One made later is read by its block alone.
  const readOf = hashKey([path, ownFilters, parameter?.value]);
  const [stood, setStood] = useState({ readOf, choices });
  if (stood.readOf !== readOf) setStood({ readOf, choices });
  const readChoices = stood.readOf === readOf ? stood.choices : choices;
  // What the blocks on screen show by the reader's hand, for their pictures.
  const [shownViews] = useState(
    () => new Map<string, string | readonly string[]>(),
  );
  const liveChoices = useMemo<BlockChoices>(
    () => ({
      chosen: choices,
      shown: shownViews,
      choose: (key, value, clear = []) => {
        void navigate({
          search: (previous) =>
            pagesSearch({
              ...previous,
              ...Object.fromEntries(clear.map((each) => [each, undefined])),
              [key]: value,
            }),
          resetScroll: false,
        });
      },
    }),
    [choices, navigate],
  );
  const presentChoices = useMemo<BlockChoices>(
    () => ({ chosen: choices }),
    [choices],
  );
  // One read of the page's data, planned and streamed by the server, top of
  // the page first. Present draws from the same read; an export's file is
  // drawn by the preview, which holds its own.
  const reading =
    (format === undefined || format === "present") &&
    page.data !== undefined &&
    !choosing &&
    !waiting;
  // The read names who reads: another person, or viewing as one, never
  // shares a read. It waits for the account, so it starts once.
  const viewer = usePageViewer(true);
  const readOptions = pageReadQuery(
    path,
    { ...ownFilters, ...readChoices },
    parameter?.value ?? null,
    viewer ?? null,
  );
  const started =
    reading && shared.settled && values !== undefined && viewer !== undefined;
  useQuery({
    ...readOptions,
    // Blocks listen to the read themselves; the page only starts it.
    notifyOnChangeProps: [],
    ...(!started && { enabled: false }),
  });
  // Present opens on the live page's read: a failed or stale one reads again.
  const client = useQueryClient();
  const presenting = search.export === "present";
  const readKey = readOptions.queryKey;
  const readHash = hashKey(readKey);
  // After the read's own observer, so a read made ahead of the click is
  // already joined when the page says it took it (prefetch.ts).
  useEffect(() => {
    if (started) takeReadAhead(client, readKey);
    // The hash names the key.
  }, [started, client, readHash]);
  useEffect(() => {
    if (presenting) refreshRead(client, readKey);
    // Only on opening Present or a new key, which the hash names; a new
    // key's read starts on its own and is left to run.
  }, [presenting, client, readHash]);
  useSameDays(readOptions, page.data, path);
  // Where this read's load went, as performance entries (page-timing.ts).
  const measuring = reading && format === undefined;
  useEffect(() => {
    if (!measuring) return;
    // A settled page is kept to paint the next reload; the layer that
    // painted this one goes either way (last-view.ts).
    let cancel: (() => void) | undefined;
    const stop = watchPageTiming(client, readKey, (settled) => {
      endLastView();
      if (!settled) return;
      // Copied when the browser is idle, for the address that settled.
      const address = location.pathname + location.search;
      cancel = whenIdle(() => {
        keepLastView(client, address);
      });
    });
    return () => {
      stop();
      cancel?.();
    };
    // A new key is a new load; the hash names it.
  }, [measuring, client, readHash]);
  useScrollToHash(
    page.data !== undefined && shell.data !== undefined && values !== undefined,
  );
  const spaceOn = useSectionOn("saved");
  const width = useLayoutWidth();
  const viewingAs = useViewing().data;
  // Held here, above what a layout moves: a width that changes or a menu that
  // closes leaves the open panel as it is.
  const own = useStartActions({
    names: format === undefined ? page.data?.page_actions : undefined,
    actions: page.data?.actions,
    scope: path,
  });
  const ownButtons =
    own.starts.length === 0
      ? null
      : own.starts.map((action) => (
          <StartButton key={action.name} action={action} icons />
        ));
  // A menu held stays when a later read of it got no answer; one refused does not.
  const refused =
    shell.error instanceof ApiError &&
    shell.error.status >= 400 &&
    shell.error.status < 500;
  const kept = shell.data !== undefined && !refused;
  const error = page.error ?? (kept ? null : shell.error);
  // The sidebar opens the page for this entity again next time.
  const person = useSharedPerson();
  const opened =
    format === undefined && !choosing ? parameter?.value : undefined;
  const head = page.data?.path;
  // Once per entity opened: a page left open is not the next person's.
  const remembered = useRef<string>(undefined);
  useEffect(() => {
    if (opened === undefined || head === undefined || person === undefined)
      return;
    const entity = `${entityHead(head)} ${opened}`;
    if (remembered.current === entity) return;
    remembered.current = entity;
    rememberEntity(entityHead(head), opened, person);
  }, [opened, head, person]);
  // A page refused, failed or left never stays under its last view.
  const failed = error !== null || choosing || waiting;
  useEffect(() => {
    if (failed) endLastView();
  }, [failed]);
  useEffect(() => endLastView, []);
  if (error instanceof ApiError && error.status === 403)
    return <RefusalState error={error} />;
  if (error instanceof ApiError && error.status === 404) {
    if (shell.isPending)
      return <PageSkeleton page={page.data} guide={guide !== undefined} />;
    const first = firstUnder(path, shell.data);
    if (first !== undefined)
      return (
        <Navigate to="/pages/$" params={{ _splat: first }} search replace />
      );
    return (
      <>
        <h1 className="page-title">Page not found</h1>
        <p className="page-note">
          This page does not exist, or you do not have access to it.
        </p>
        <SectionOnly section="catalog">
          <Link to="/catalog" className="mb-button mt-4">
            Open the catalog
          </Link>
        </SectionOnly>
      </>
    );
  }
  if (error !== null) return <ErrorState error={error} />;
  if (
    page.data === undefined ||
    shell.data === undefined ||
    values === undefined
  )
    return <PageSkeleton page={page.data} guide={guide !== undefined} />;
  if (parameter !== null && choosing)
    return (
      <ChooseEntity
        key={path}
        page={page.data}
        parameter={parameter}
        filters={linkFilters}
      />
    );
  // The values this person last shared may still fill it.
  if (waiting && !shared.settled)
    return <PageSkeleton page={page.data} guide={guide !== undefined} />;
  const leave = () => {
    if (document.fullscreenElement)
      void document.exitFullscreen().then(
        () => true,
        () => false,
      );
    void navigate({
      search: (previous) => {
        const next = { ...previous };
        delete next.export;
        delete next.step;
        return next;
      },
      replace: true,
    });
  };
  // An export opens its map on the place this page's map shows.
  const { [MAP_PLACE]: mapPlace } = search;
  // The choices drawn: for one its block does not offer, the screen draws the
  // author's, so no export, view name or added block may name it.
  const drawnChoices = offeredBlockChoices(page.data.sections, choices, values);
  const exportFilters = {
    ...ownFilters,
    ...drawnChoices,
    ...offeredOpenRows(
      withBlockChoices(page.data.sections, drawnChoices),
      search,
    ),
    ...(typeof mapPlace === "string" && { [MAP_PLACE]: mapPlace }),
  };
  // A business guide's meta line names the period its figures read.
  const figures = figureFilters(values, page.data.filters.length > 0);
  const period =
    guide?.business === true
      ? periodWords(figures.range, figures.comparison, page.data.days)
      : undefined;
  if (
    !waiting &&
    search.export === "present" &&
    page.data.exports.includes("present")
  )
    return (
      <PageReadContext.Provider value={reading ? readOptions : undefined}>
        <BlockChoicesContext.Provider value={presentChoices}>
          {showsLive(page.data) && <LiveSaid />}
          <Present
            page={page.data}
            filters={values}
            exportFilters={exportFilters}
            theme={theme}
            step={search.step}
            leave={leave}
            changeStep={(step) => {
              void navigate({
                search: (previous) => ({ ...previous, step: String(step) }),
                replace: true,
              });
            }}
          />
        </BlockChoicesContext.Provider>
      </PageReadContext.Provider>
    );
  // Saved views and freshness belong to the live dashboard, never to an export.
  const live = format === undefined && page.data.kind === "dashboard";
  // Save, usage and questions name an exact page; an entity page's value is not one.
  const resource = format === undefined && page.data.parameter === null;
  const freshness = page.data.data_freshness;
  const clear =
    format === undefined && shared.filtered ? shared.clear : undefined;
  const needed = declared.flatMap((filter) =>
    filter.needed === undefined ? [] : [filter.name],
  );
  // A grouping can be the only choice left after the page loses its date filters.
  const canSaveView =
    page.data.filters.length > 0 ||
    page.data.sections.some(({ blocks }) =>
      blocks.some(({ table }) => tableSplitsOf(inputsOf(table)).length > 1),
    );
  // A person adds a block of the live page to their space as they see it;
  // the alert and record lists belong to their page, so they stay there.
  const addable =
    live &&
    resource &&
    spaceOn &&
    me.data?.kind === "person" &&
    viewingAs === null;
  // Where the page's parts stand: its layout, as the page answer resolves it.
  const placed = placement(
    page.data.layout_definition,
    format === undefined ? width : "desktop",
  );
  // What the layout says of the rows and parts holds on the page on screen.
  const onScreen = format === undefined;
  const { settings } = placed;
  const partClass = (part: keyof typeof settings) =>
    onScreen ? classNames(settings[part].class) : undefined;
  const filtersRow = onScreen ? rowOf(placed.rows, "filters") : undefined;
  // A block that fills the window has no page around it: what stands over a
  // block or under the sections moves into its bar.
  const fill = format === undefined && placed.fills;
  const [filled] = Object.keys(page.data.sections[0]?.blocks[0] ?? {});
  const choiceKeys = blockChoiceKeys(page.data.sections);
  const blockControls = addable
    ? (place: string, name: string) => {
        const key = choiceKeys[place] ?? "";
        const choice = drawnChoices[key];
        return (
          <AddBlock
            page={path}
            place={place}
            name={name}
            filters={
              choice === undefined
                ? ownFilters
                : { ...ownFilters, [key]: choice }
            }
            needs={needed.length > 0}
          />
        );
      }
    : undefined;
  // Save, usage, alert and export: beside the title, or on the filters' row
  // of a dashboard when the layout puts them there.
  const buttons = (onBar: boolean, member?: Member) => (
    <ActionsPart
      onBar={onBar}
      members={onScreen ? placed.grouped : undefined}
      member={member}
      own={onScreen && member === placed.own ? ownButtons : undefined}
      hidden={
        member === "actions.save" &&
        width !== "desktop" &&
        placed.saveInTopBar &&
        (member !== placed.own || ownButtons === null)
      }
      path={path}
      page={page.data}
      named={resource}
      questions={placed.questionsBelow ? "below" : "sheet"}
      // Only for a block the page draws, as over a block.
      added={
        fill &&
        !waiting &&
        filled !== undefined &&
        blockControls?.("0.0", filled)
      }
      live={format === undefined}
      waiting={waiting}
      signedIn={me.data?.kind === "person"}
      exportFilters={exportFilters}
      theme={theme}
      // A guide keeps the words and the usage chip it has at every width.
      options={live ? settings.actions : undefined}
      saveStays={onScreen && width !== "desktop" && !placed.saveInTopBar}
      present={() => {
        if (document.fullscreenEnabled)
          void document.documentElement.requestFullscreen().then(
            () => true,
            () => false,
          );
        void navigate({
          search: (previous) => ({
            ...previous,
            export: "present",
            step: "1",
          }),
        });
      }}
    />
  );
  // Saved views and freshness, on the live dashboard.
  const views = live && canSaveView && (
    <ViewTabs
      key={path}
      path={path}
      filters={page.data.filters}
      needed={needed}
      choices={drawnChoices}
      sections={page.data.sections}
      className={partClass("views")}
    />
  );
  const fresh =
    live && saysFreshness(freshness) ? (
      <FreshnessPill
        freshness={freshness}
        size={onScreen ? settings.freshness.size : undefined}
        className={partClass("freshness")}
      />
    ) : undefined;
  // The filters' bar in the box of its row, with what else the row puts in it.
  const controls = (row: DrawnRow | undefined, slots: BarSlots) => {
    // Below 640 the filters and the saved views are one sideways strip wherever
    // the layout puts them; wider, they wrap unless it scrolls them.
    // From 640 the wrapper is no box of its own, so the bar is the row's.
    const onBox = width === "phone";
    const barRow =
      !onBox && row?.name !== undefined
        ? { name: row.name, classes: row.classes }
        : undefined;
    return (
      <div
        {...movable}
        className={["page-controls", "edge-strip", onBox && row?.classes]
          .filter(Boolean)
          .join(" ")}
        data-mb-row={onBox ? row?.name : undefined}
        data-scroll={
          width !== "phone" && row?.sideways ? "sideways" : undefined
        }
      >
        <FilterBar
          compact={format === undefined}
          aboveHeading={live && placed.filtersFirst}
          order={
            live && settings.filters.period_first ? "period_first" : "as_listed"
          }
          nameWhenStuck={settings.filters.name_when_stuck}
          row={barRow}
          className={partClass("filters")}
          filters={declared}
          page={page.data}
          values={values}
          off={takenOff(declared, shared.search)}
          clear={clear}
          // A slim bar's page does not scroll, so nothing sticks or unsticks there.
          stick={
            row === undefined || placed.bar
              ? undefined
              : !row.sticky
                ? "never"
                : width === "phone"
                  ? "always"
                  : undefined
          }
          {...slots}
        />
      </div>
    );
  };
  // A dashboard on screen is drawn from its layout's rows; a guide and a file
  // keep their own order.
  const top: TopParts | undefined = live
    ? {
        filters: controls,
        views,
        freshness: fresh,
        actions: buttons,
        tabs:
          page.data.family === null
            ? undefined
            : tabsOf(page.data.family, path, partClass("tabs")),
      }
    : undefined;
  // A block's picture is made from the page as its reader has it, for a
  // person signed in on the page on screen.
  const picture =
    format === undefined && !waiting && me.data?.kind === "person"
      ? {
          person: `${me.data.kind}:${me.data.id}`,
          path: page.data.path,
          ...(parameter !== null && { parameter: parameter.value }),
          filters: exportFilters,
          theme,
        }
      : undefined;
  const body = (
    <PictureScope.Provider value={picture}>
      <BlockControls.Provider value={fill ? undefined : blockControls}>
        <PageReadContext.Provider value={reading ? readOptions : undefined}>
          <ClearFilters.Provider value={clear}>
            <ShellFiltersContext.Provider value={shell.data.filters}>
              <RowFilterHostContext.Provider
                value={{
                  filters: declared,
                  set: setFilter,
                  remove: removeFilter,
                }}
              >
                <div
                  data-mb-page=""
                  className={classNames(page.data.class) ?? "contents"}
                >
                  {format !== undefined && controls(undefined, {})}
                  <BlockChoicesContext.Provider
                    value={format === undefined ? liveChoices : presentChoices}
                  >
                    <ExportHold
                      key={path}
                      signedIn={me.data?.kind === "person"}
                      page={page.data}
                      filters={exportFilters}
                      theme={theme}
                    >
                      <PageContent
                        key={path}
                        blocks={BLOCKS}
                        exportFormat={format}
                        top={top}
                        controls={
                          !live && format === undefined
                            ? controls(filtersRow, {})
                            : undefined
                        }
                        waiting={
                          open && (
                            <ChooseNeeded
                              key={open.name}
                              filter={open}
                              asked={values.dimensions[open.name] ?? []}
                              chosen={chosenFilters(
                                declared,
                                values.dimensions,
                                shell.data.filters,
                              )}
                            />
                          )
                        }
                        tabs={
                          !live &&
                          format === undefined &&
                          page.data.family !== null
                            ? tabsOf(page.data.family, path)(undefined)
                            : undefined
                        }
                        actions={live ? undefined : buttons(false)}
                        entity={
                          format === undefined &&
                          parameter?.choices !== undefined ? (
                            <EntitySwitcher
                              page={page.data}
                              parameter={parameter}
                              filters={linkFilters}
                            />
                          ) : undefined
                        }
                        eyebrow={guide?.eyebrow}
                        period={period}
                        page={page.data}
                        filters={values}
                        theme={theme}
                        metricSearch={{
                          value:
                            typeof search.metric_search === "string"
                              ? search.metric_search
                              : "",
                          change: (value) => {
                            void navigate({
                              search: (previous) => ({
                                ...previous,
                                metric_search: value,
                              }),
                              replace: true,
                              resetScroll: false,
                            });
                          },
                        }}
                      />
                    </ExportHold>
                  </BlockChoicesContext.Provider>
                  {/* Outside every block, so it is given the live side here. */}
                  <WithLiveSide>{own.panel}</WithLiveSide>
                  {showsLive(page.data) && <LiveSaid />}
                  {resource && !waiting && placed.questionsBelow && (
                    <QuestionsPart
                      guide={page.data.kind === "guide"}
                      path={path}
                      label={page.data.title}
                      className={partClass("questions")}
                    />
                  )}
                </div>
              </RowFilterHostContext.Provider>
            </ShellFiltersContext.Provider>
          </ClearFilters.Provider>
        </PageReadContext.Provider>
      </BlockControls.Provider>
    </PictureScope.Provider>
  );
  // A dashboard has no sheet context: its metric links keep the metric's page.
  return isGuidePage(shell.data, path) ? (
    <MetricSheetHost
      // The sheet reads the page's filters, so it waits as the page does.
      current={waiting ? undefined : sheet.current}
      change={sheet.change}
      filters={values}
      filtered={page.data.filters.length > 0}
      parameter={page.data.parameter}
    >
      {body}
    </MetricSheetHost>
  ) : (
    body
  );
}
