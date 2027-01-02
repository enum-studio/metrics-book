import { filtersFor } from "../../filters";
import {
  formatSpec,
  formatterSource,
  type NumberBrand,
} from "@metrics-book/charts";
import { useQuery } from "@tanstack/react-query";
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  ownFontsQuery,
  withOwnFonts,
  type OwnFonts,
} from "../../../reports/fonts";
import { useActionConfirm, useOpenPage } from "../../../reports/action-confirm";
import { mountReport, type Datasets } from "../../../reports/host";
import { ApiError } from "../../../api/client";
import { brandQuery } from "../../../shell/brand";
import { ExplainedAt } from "../../../shell/explained";
import { BUSY, BusyLine, NothingDrawn } from "../../../shell/states";
import { groupFilter, pageTarget, useRowsOpener } from "../../../rows/open";
import { BlockFailure } from "../state";
import { BlockSkeleton, shapeOf } from "../skeleton";
import {
  usePageDrawnMetrics,
  usePageMetricDescriptors,
  usePageViewer,
  type PageViewer,
} from "../../viewer";
import { scopedInput, type BlockProps } from "../types";
import { BlockToolsHint } from "../../hint";
import { BlockReach } from "../../reach";
import { DownloadText, useCsvOffered } from "../download-csv";
import { fileName } from "../../../shell/save-file";
import { usePersonOnScreen } from "../../../api/account-reference";
import { DownloadMenu } from "../download-menu";
import { drawnCsv } from "./csv";
import { PreviewFrame, PreviewIdentity } from "../../preview-context";
import { HintsDrawn } from "../../hint";
import {
  blockPlugin,
  scriptInputs,
  type DrawnChoices,
  type RowsDays,
} from "./bridge";
import { drawnRefsOf } from "@metrics-book/charts/drawn-refs";
import {
  changeOf,
  figuresOfBlock,
  resolveMetricKey,
  rowsScopeOf,
} from "./metric-figures";
import {
  DrawingStream,
  type DrawnFigures,
  type DrawnMenus,
  type NameShown,
  FIRST_DRAW_MS,
  FIT_SETTLES_MS,
  frameHeight,
  LISTENS_WITHIN_MS,
  SAYS_WITHIN_MS,
  scriptText,
} from "../drawn-marks";
import { PageDefinition } from "../../definition-context";
import { useBlockRead } from "../../page-read";
import { usePageValueNames } from "../../value-names";
import { customDataQuery } from "./data";
import { DrawingTip } from "./drawing-tip";
import type { ShowTip } from "./tip";
import {
  frameHead,
  NO_LOOK,
  NO_PREFETCH,
  parseLook,
  type FrameLook,
} from "./look";

export function blockDefinition(
  script: string,
  look: FrameLook = NO_LOOK,
): string {
  const source = JSON.stringify(script).replaceAll("<", "\\u003c");
  // The theme carries colours only, and the sandbox cannot load the app's
  // fonts, so without a fallback every block draws in the browser's serif.
  // The script runs in the frame's global scope, so nothing else may name
  // anything there: a script with a name already taken is refused whole.
  return `<!doctype html><html><head><meta charset="utf-8">${NO_PREFETCH}<style>html,body{margin:0;background:var(--anfra-color-bg);color:var(--anfra-color-fg);font:var(--anfra-type-body,400 13px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif)}svg{max-width:100%}</style>${frameHead(look)}</head><body><script>(() => {const drawing = document.createElement('script'); drawing.textContent = ${source}; document.body.append(drawing);})()</script></body></html>`;
}

/** Said where a limit refused some of the questions of a drawing that stands. */
const UNANSWERED = "Some numbers did not arrive.";
const NO_FONTS: OwnFonts = {};
const NO_ACTIONS: never[] = [];
const NO_CHOSEN: Readonly<Record<string, unknown>> = {};
const NO_CHOICES: DrawnChoices["choices"] & object = {};
const NO_DATASETS: Datasets = {};
const NO_RECORDS: string[] = [];

/** The record types a custom block's page file declares. */
const recordTypesOf = (inputs: BlockProps["inputs"]): string[] =>
  Array.isArray(inputs.records)
    ? inputs.records.filter((type): type is string => typeof type === "string")
    : NO_RECORDS;

/**
 * Only a person on their own screen reads records from a block: a stored preview
 * and an export name their viewer `preview:`, and draw without them.
 */
export const recordsFor = (
  viewer: PageViewer | null | undefined,
  declared: readonly string[],
): readonly string[] =>
  viewer?.startsWith("person:") === true ? declared : NO_RECORDS;

export function CustomFrame({
  script,
  data,
  datasets,
  actions,
  brand,
  look = NO_LOOK,
  fonts = NO_FONTS,
  dateConditions,
  records = NO_RECORDS,
  chosen = NO_CHOSEN,
  choices = NO_CHOICES,
  choose,
  pending = false,
  figures,
  onListening,
  framed = false,
  menus = false,
  menu,
  ...props
}: BlockProps &
  DrawnChoices &
  DrawnMenus & {
    script: string;
    data: unknown;
    /** The block around the drawing has the download and the (?). */
    framed?: boolean;
    /** The formats and meanings of the names the data uses. */
    figures?: DrawnFigures;
    /** A newer answer is being read; `data` is the last one. */
    pending?: boolean;
    /** Told that the script listens, or that it first drew or failed without. */
    onListening?: (listens: boolean) => void;
    datasets: Datasets;
    actions: readonly string[];
    /** The record types the script may read, for a signed-in person. */
    records?: readonly string[];
    brand: NumberBrand;
    look?: FrameLook;
    /** The look's own font files, read for the frame. */
    fonts?: OwnFonts;
    dateConditions?: Readonly<Record<string, { expr: string }[]>>;
  }) {
  const framePath = useContext(PreviewFrame);
  const page = useContext(PageDefinition)?.title ?? "Drawing";
  const { title } = props.inputs;
  const name = typeof title === "string" ? title : page;
  const frame = useRef<HTMLIFrameElement>(null);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<Error>();
  // The script has shown something, or has nothing to show: the outline over
  // its frame goes.
  const [shown, setShown] = useState(false);
  // When the next try of a question goes out that a limit holds back.
  const [busyUntil, setBusyUntil] = useState<number>();
  // Its questions failed and it shows nothing yet. Said over its frame, which
  // stays drawn underneath: a hidden frame runs no animation frames and cannot
  // tell what of it is visible, and the script may still draw, or say why.
  const [unread, setUnread] = useState<ApiError>();
  // A limit refused a question on its last try, under a drawing that stands.
  const [unanswered, setUnanswered] = useState(false);
  // What a custom block's script offers with `mb.csv`.
  const [offering, setOffering] = useState<string>();
  const offersCsv = useCsvOffered(props.inputs);
  const file = useMemo(() => {
    if (!offersCsv) return null;
    // The host's own file wins; a script's rows fill in where it has none.
    return (
      drawnCsv(props.inputs.block, data, props.filters) ??
      (offering === undefined ? null : { text: offering })
    );
  }, [offersCsv, props.inputs.block, props.filters, offering, data]);
  const mounted = useRef<ReturnType<typeof mountReport>>(undefined);
  // A script with datasets of its own queries under the page's filters, so a
  // filter or input change starts it again; one that only draws what it is
  // given gets them in place, as it gets a new answer.
  const queries = Object.keys(datasets).length > 0;
  const given = useMemo(() => scriptInputs(props.inputs), [props.inputs]);
  // Only a script that queries starts again for them.
  const queried = useMemo(
    () => (queries ? { filters: props.filters, inputs: given } : undefined),
    [queries, props.filters, given],
  );
  const shared = useMemo(
    () => ({
      parameter: props.parameter,
      width: props.width,
      // A saved image, PDF or slide has no one to operate an inner scroller.
      snapshot: framePath === "/report-preview-frame",
      ...(queried !== undefined && queried),
    }),
    [props.parameter, props.width, framePath, queried],
  );
  const names = usePageValueNames();
  const open = useOpenPage();
  // A metric's name explained under the drawing's own frame, and a number's
  // rows opened on the reader's click, by the one card and panel the page has.
  const [named, setNamed] = useState<NameShown | null>(null);
  const rowsOpener = useRowsOpener();
  // A card and a panel are for a screen with a reader: not an export, a
  // printed page, a slide or a preview (as the rows' own opener).
  const hintsDrawn = useContext(HintsDrawn);
  const previewed = useContext(PreviewIdentity) !== undefined;
  const withCards = hintsDrawn && !previewed;
  const blockKind =
    typeof props.inputs.block === "string" ? props.inputs.block : "custom";
  const now = { rowsOpener, props, figures, withCards, blockKind, menu };
  const rowsFrom = useRef(now);
  rowsFrom.current = now;
  // The frame is told when the card closes, and whether the focus goes back.
  const nameBus = useRef<{
    closed?: (back: boolean) => void;
    returned?: () => void;
  }>({}).current;
  const closeName = useCallback(
    (back = false) => {
      setNamed(null);
      nameBus.closed?.(back);
      if (back) mounted.current?.frame.focus({ preventScroll: true });
    },
    [nameBus],
  );
  // A modal dialog the drawing is not in: a save to confirm, which is the
  // reader's to answer first. The large view holds the drawing's own frame (the
  // block's iframe, not the one the script runs in), so it is no such dialog,
  // and a card there stands inside it.
  const foreignDialog = useCallback(
    () =>
      [...document.querySelectorAll("dialog[open]")].some(
        (each) => !each.contains(frame.current),
      ),
    [],
  );
  const showName = useCallback(
    (shown: NameShown | null) => {
      if (shown === null) {
        setNamed(null);
        return true;
      }
      // Nothing opens over a dialog to answer first, nor in a view that has no reader.
      if (!rowsFrom.current.withCards || foreignDialog()) {
        setNamed(null);
        return false;
      }
      setNamed(shown);
      return true;
    },
    [foreignDialog],
  );
  // A marked row's menu, over the page: the block's own, at a place held to
  // what of the drawing is in the window, whatever the frame said. A drawing
  // nobody sees opens none.
  const showMenu = useCallback(
    (key: string, at: { x: number; y: number }) => {
      const { menu: openMenu, withCards: reading } = rowsFrom.current;
      const box = drawingRect(frame.current, mounted.current?.frame);
      if (openMenu === undefined || box === null || !reading || foreignDialog())
        return false;
      const [left, right] = [
        Math.max(0, box.left),
        Math.min(window.innerWidth, box.right),
      ];
      const [top, bottom] = [
        Math.max(0, box.top),
        Math.min(window.innerHeight, box.bottom),
      ];
      if (left >= right || top >= bottom) return false;
      const within = (value: number, least: number, most: number) =>
        Math.min(most, Math.max(least, value));
      return openMenu(
        key,
        {
          x: within(box.left + at.x, left, right),
          y: within(box.top + at.y, top, bottom),
        },
        frame.current,
        () => {
          nameBus.returned?.();
          mounted.current?.frame.focus({ preventScroll: true });
        },
      );
    },
    [foreignDialog, nameBus],
  );
  // A dialog that opens while a card stands closes it: watched before the card
  // is shown, and looked at once, as a dialog opened in the same commit has no
  // change left to tell of.
  useLayoutEffect(() => {
    if (named === null) return;
    const check = () => {
      if (foreignDialog()) closeName();
    };
    const watch = new MutationObserver(check);
    watch.observe(document.body, {
      subtree: true,
      attributes: true,
      attributeFilter: ["open"],
      childList: true,
    });
    check();
    return () => {
      watch.disconnect();
    };
  }, [named, closeName, foreignDialog]);
  // The drawing's own hover box, which the page draws (DrawingTip).
  const tips = useRef<ShowTip>(null);
  const showTip = useCallback<ShowTip>(
    (tip, inside, pointing) => tips.current?.(tip, inside, pointing) ?? false,
    [],
  );
  const showRows = useCallback(
    (
      key: string,
      groups: { field: string; value: unknown }[],
      days?: RowsDays,
    ) => {
      const {
        rowsOpener: opener,
        props: now,
        figures: given,
        blockKind: kind,
      } = rowsFrom.current;
      const figure = given?.metrics?.[key];
      const filters = groups.map(({ field, value }) =>
        groupFilter(field, value),
      );
      // Only a number the host can name exactly: the page's own period, or the
      // days the script gives. Any other opens nothing.
      const scope = rowsScopeOf(kind, now.inputs, key);
      if (
        opener === undefined ||
        figure === undefined ||
        scope === undefined ||
        (!scope.period && days === undefined) ||
        filters.some((one) => one === null)
      )
        return false;
      opener(
        pageTarget(
          {
            dataset: figure.dataset,
            metric: key.slice(figure.dataset.length + 1),
          },
          {
            label: figure.short_name ?? figure.name,
            filters: now.filters,
            parameter: now.parameter,
            // A tile set against a plan ends before the page's period does.
            range: days ?? filtersFor(now.filters, [key]).range,
            groups: filters.filter((one) => one !== null),
          },
        ),
        mounted.current?.frame ?? null,
      );
      return true;
    },
    [],
  );
  const readable = useContext(PageDefinition)?.actions;
  const reader = usePersonOnScreen();
  const { confirm, dialog } = useActionConfirm(
    readable ?? NO_ACTIONS,
    undefined,
    reader,
  );
  // The page's answer holds only the actions this reader may run.
  const offered = useMemo(
    () => actions.filter((name) => readable?.some((one) => one.name === name)),
    [actions, readable],
  );
  const scheme = useRef(props.theme);
  scheme.current = props.theme;
  // A drawing asks for its own height with mb.fit(); a block whose page file
  // sets one keeps it. Each new answer draws again and asks again.
  const [fitted, setFitted] = useState<number>();
  const fixed = typeof props.inputs.height === "number";
  // A new answer or choice reaches a drawing that listens in place; the
  // frame starts again only for one that does not.
  // What `mb.format` and `mb.meaning` read, made once for the names given.
  const written = useMemo(
    () => ({
      formats: Object.fromEntries(
        Object.entries(figures?.formats ?? {}).map(([name, format]) => [
          name,
          formatSpec(format, brand),
        ]),
      ),
      meanings: figures?.meanings ?? {},
      metrics: figures?.metrics ?? {},
    }),
    [figures, brand],
  );
  // A change is written here, from the metrics the page read described and
  // the same calls as a table's, so the frame needs no request for it.
  const changing = useMemo(
    () =>
      (
        name: string,
        value: unknown,
        base: unknown,
        as: "percent" | "number",
      ) => {
        const key = resolveMetricKey(Object.keys(figures?.metrics ?? {}), name);
        const figure = key === undefined ? undefined : figures?.metrics?.[key];
        return figure === undefined
          ? undefined
          : changeOf(figure, value, base, as, brand);
      },
    [figures, brand],
  );
  // The frame mounts once and keeps what it was given then, so it is given a
  // function that reads the latest figures, never the first.
  const changingNow = useRef(changing);
  changingNow.current = changing;
  const askChange = useCallback<typeof changing>(
    (name, value, base, as) => changingNow.current(name, value, base, as),
    [],
  );
  const update = useMemo(
    () => ({
      data,
      chosen,
      choices,
      pending,
      figures: written,
      filters: props.filters,
      inputs: given,
      menus,
    }),
    [data, chosen, choices, pending, written, props.filters, given, menus],
  );
  const latest = useRef(update);
  latest.current = update;
  // Read at the press, for the frame that mounted before the account was in.
  const person = useRef<string>(undefined);
  person.current = reader;
  const stream = useRef<DrawingStream>(undefined);
  const listened = useRef(onListening);
  listened.current = onListening;
  // An export waits for a drawing until it may no longer fit its height: the
  // page has not settled while one of its frames is pending (pages/settled.ts).
  const fits = framePath === "/report-preview-frame" && !fixed;
  const settling = useRef<number>(undefined);
  const settle = useCallback((state: "passed" | "failed" | "pending") => {
    frame.current?.setAttribute("data-custom-settled", state);
    frame.current?.toggleAttribute("data-loading", state === "pending");
  }, []);
  const settleFitted = useCallback(() => {
    window.clearTimeout(settling.current);
    if (!fits) {
      settle("passed");
      return;
    }
    settle("pending");
    // A frame later, so a fit asked at the window's end has landed.
    const turn = window.setTimeout(() => {
      requestAnimationFrame(() => {
        // Unless it failed or started again in that frame.
        if (settling.current === turn) settle("passed");
      });
    }, FIT_SETTLES_MS + 100);
    settling.current = turn;
  }, [fits, settle]);
  const [generation, setGeneration] = useState(0);
  useEffect(() => {
    const line = stream.current;
    if (line === undefined || line.current === update) return;
    if (!line.send(update)) {
      // It starts again on an empty frame, which an export must wait for.
      settle("pending");
      setGeneration((count) => count + 1);
      return;
    }
    // It draws the new answer in place, and may fit to it.
    if (settling.current !== undefined) settleFitted();
  }, [update, settle, settleFitted]);
  const drawnChoices = useMemo(
    () => ({ choose, fit: fixed ? undefined : setFitted }),
    [choose, fixed],
  );
  useEffect(() => {
    if (!loaded) return;
    setError(undefined);
    setOffering(undefined);
    setShown(false);
    setBusyUntil(undefined);
    setUnread(undefined);
    setUnanswered(false);
    let drawn = false;
    // Whether the reader sees anything of it, which may be before it is done.
    let seen = false;
    let left = false;
    let refusal: ApiError | undefined;
    let saying: number | undefined;
    let failing: number | undefined;
    // After a moment, in which the script may say it better.
    const sayUnread = (said: ApiError) => {
      window.clearTimeout(saying);
      saying = window.setTimeout(() => {
        if (!seen) setUnread(said);
      }, SAYS_WITHIN_MS);
    };
    const show = () => {
      seen = true;
      setShown(true);
      // Its own words, or its numbers, take the place of the page's.
      setUnread(undefined);
      if (refusal !== undefined) setUnanswered(true);
    };
    const waiting = new Set<{ until: number }>();
    const say = () => {
      if (left) return;
      setBusyUntil(
        waiting.size === 0
          ? undefined
          : Math.min(...[...waiting].map(({ until }) => until)),
      );
    };
    let silent: number | undefined;
    const body = frame.current?.contentDocument?.body;
    if (!body) {
      setError(new Error("Custom block frame unavailable"));
      return;
    }
    // A refused kit block fails this block alone, with nothing written into
    // the frame, rather than throwing past BlockFailure to the page.
    let definition: string;
    try {
      definition = withOwnFonts(blockDefinition(script, look), fonts);
    } catch (refused) {
      setError(refused instanceof Error ? refused : new Error(String(refused)));
      return;
    }
    const now = latest.current;
    const line = new DrawingStream(now);
    stream.current = line;
    // Whatever started it again, the frame is empty until it reports.
    settle("pending");
    mounted.current = mountReport(
      body,
      definition,
      datasets,
      scheme.current,
      name,
      false,
      brand,
      {
        plugins: [
          blockPlugin(
            { ...shared, filters: now.filters, inputs: now.inputs },
            now.data,
            actions,
            Object.keys(datasets),
            open,
            confirm,
            { records, offered, csv: setOffering },
            {
              ...drawnChoices,
              chosen: now.chosen,
              choices: now.choices,
              pending: now.pending,
              stream: line,
              shows: show,
              listens: () => listened.current?.(true),
              figures: { ...now.figures, writer: formatterSource(brand) },
              change: askChange,
              showName,
              showRows,
              showTip,
              showMenu,
              menus: now.menus,
              nameBus,
            },
          ),
        ],
        queryInput: (dataset) => ({
          ...scopedInput(now.filters.input, shared.parameter),
          conditions: [
            ...now.filters.input.conditions,
            ...(dateConditions?.[dataset] ?? []),
          ],
        }),
        limits: {
          waits(ms) {
            const wait = { until: Date.now() + ms };
            waiting.add(wait);
            say();
            return () => {
              waiting.delete(wait);
              say();
            };
          },
          refused(error) {
            if (left) return;
            refusal = error;
            // What stands keeps standing, with a way to ask again beside it.
            if (seen) setUnanswered(true);
            else sayUnread(error);
          },
        },
        onFailure() {
          // What failed is not trusted with the next answer: it starts again.
          line.listening = false;
          // A fault after the block has drawn leaves the drawing standing,
          // unless what stands is an older answer under a newer choice.
          if (!drawn || line.stale) {
            setError(refusal ?? new Error("Custom block script failed"));
            // The drawing is hidden now, and its box with it.
            showTip(null, () => false);
          }
        },
        onSettled(state) {
          // The window to fit opens when it first draws, as the export waits.
          // Only the first: the frame sends this signal itself, so a later one
          // could reopen the window at will.
          if (
            state === "passed" &&
            !drawn &&
            performance.now() - line.started < FIRST_DRAW_MS
          )
            line.settling = performance.now();
          if (state !== "pending" && !line.listening && silent === undefined)
            // One that loads something first may say so a moment later. A file
            // has no reader to keep the room for, and waits for nothing more.
            silent = window.setTimeout(
              () => {
                if (!line.listening) listened.current?.(false);
              },
              framePath === "/report-preview-frame" ? 0 : LISTENS_WITHIN_MS,
            );
          if (state === "passed") drawn = true;
          window.clearTimeout(failing);
          // It asks again after a failure, so nothing is said of that one.
          if (state === "pending" && refusal === undefined)
            window.clearTimeout(saying);
          // A question the limit refused leaves no empty drawing to uncover.
          if (state === "passed" && refusal === undefined) show();
          if (state === "passed") {
            settleFitted();
            return;
          }
          window.clearTimeout(settling.current);
          settling.current = undefined;
          if (state === "failed" && !seen) {
            // Its questions failed and it says nothing of it: not an empty box.
            sayUnread(
              refusal ??
                new ApiError(
                  0,
                  "drawing_unread",
                  "This drawing could not read its numbers.",
                ),
            );
            // An export waits with it, and never prints the outline.
            settle("pending");
            failing = window.setTimeout(() => {
              settle("failed");
            }, SAYS_WITHIN_MS);
            return;
          }
          settle(state);
        },
      },
      undefined,
      names,
      () => person.current,
    );
    // Named for a screen reader without `title`, which a browser also shows as
    // a tooltip over whatever the frame is under.
    const drawing = mounted.current.frame;
    drawing.setAttribute("aria-label", name);
    drawing.removeAttribute("title");
    return () => {
      window.clearTimeout(silent);
      window.clearTimeout(saying);
      window.clearTimeout(failing);
      window.clearTimeout(settling.current);
      settling.current = undefined;
      left = true;
      // A card and a hover box belong to the drawing that opened them.
      setNamed(null);
      showTip(null, () => false);
      mounted.current?.unmount();
      mounted.current = undefined;
      stream.current = undefined;
    };
  }, [
    loaded,
    generation,
    name,
    script,
    look,
    fonts,
    datasets,
    shared,
    actions,
    brand,
    dateConditions,
    open,
    confirm,
    names,
    records,
    offered,
    drawnChoices,
    settle,
    settleFitted,
    framePath,
    showName,
    showRows,
    showTip,
    showMenu,
    nameBus,
  ]);
  useEffect(() => {
    mounted.current?.setTheme(props.theme);
  }, [props.theme, loaded]);
  const again = () => {
    setError(undefined);
    setGeneration((count) => count + 1);
  };
  const covered = error === undefined && unread === undefined && !shown;
  return (
    <>
      {error && (
        <BlockFailure
          error={error}
          {...(error instanceof ApiError && { retry: again })}
        />
      )}
      {dialog}
      {named !== null && frame.current !== null && (
        <ExplainedAt
          meaning={named.meaning}
          box={named.box}
          state={named.state}
          where={() => drawingRect(frame.current, mounted.current?.frame)}
          close={closeName}
          host={frame.current.closest("dialog[open]") ?? document.body}
          allowed={() => !foreignDialog()}
        />
      )}
      <DrawingTip
        show={tips}
        outer={frame}
        inner={() => mounted.current?.frame}
        where={() => drawingRect(frame.current, mounted.current?.frame)}
        allowed={() => withCards && !foreignDialog()}
      />
      {/* A drawing that is the whole block has no row of controls of its own. */}
      {!framed && (
        <div
          data-block-csv=""
          data-tools
          className="flex items-center justify-end gap-2 empty:hidden"
        >
          <BlockReach />
          {error === undefined &&
            unread === undefined &&
            (file === null ? (
              <DownloadMenu />
            ) : "href" in file ? (
              <DownloadMenu
                csv={{
                  kind: "link",
                  href: file.href,
                  name: file.href.startsWith("data:")
                    ? fileName(`${name}.csv`)
                    : "",
                }}
              />
            ) : (
              <DownloadText name={`${name}.csv`} text={() => file.text} />
            ))}
          <BlockToolsHint />
        </div>
      )}
      {/* There before its words: a screen reader says what comes into a region
          it knows, and may pass over one that arrives with its words. */}
      {/* Pinned up: `sr-only` is absolute, and from its own place with nothing
          positioned above it, it would make a short window scroll. */}
      <p role="status" data-says className="sr-only top-0">
        {error === undefined &&
          (busyUntil !== undefined ? BUSY : unanswered && UNANSWERED)}
      </p>
      {error === undefined &&
        (covered ||
          unread !== undefined ||
          busyUntil !== undefined ||
          unanswered) && (
          <OverFrame>
            {unread !== undefined && (
              <div className="frame-says">
                <BlockFailure error={unread} retry={again} />
              </div>
            )}
            {covered && (
              <BlockSkeleton
                what="the drawing"
                shape={shapeOf(blockKind)}
                inputs={props.inputs}
                height="fill"
              />
            )}
            {busyUntil !== undefined ? (
              <BusyLine until={busyUntil} told />
            ) : (
              unanswered && (
                <p data-unanswered className="busy-line">
                  <span aria-hidden="true">{UNANSWERED}</span>
                  <button type="button" className="mb-button" onClick={again}>
                    Try again
                  </button>
                </p>
              )
            )}
          </OverFrame>
        )}
      <iframe
        ref={frame}
        hidden={error !== undefined}
        aria-label={name}
        src={framePath}
        // Unseen under the failure box, so the keyboard stays out of it too.
        inert={unread !== undefined}
        data-custom-settled={error ? "failed" : "pending"}
        data-loading={error ? undefined : ""}
        className="block w-full border-0"
        style={{
          height: fitted ?? frameHeight(props.inputs.height),
          // Not hidden, so the script goes on drawing under the page's words.
          ...(unread !== undefined && { opacity: 0, pointerEvents: "none" }),
        }}
        onLoad={() => {
          setLoaded(true);
        }}
      />
    </>
  );
}

/**
 * What the page lays over a drawing's frame, in the frame's own place. Beside
 * the frame and out of the flow: the frame stays the child its block's rules
 * name (fill-page.css, row-height.css), and nothing moves when this goes.
 */
function OverFrame({ children }: { children: ReactNode }) {
  const own = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState<{
    top: number;
    left: number;
    width: number;
    height: number;
  }>();
  useLayoutEffect(() => {
    // The frame comes right after this, and its own ref is not set yet.
    const under = own.current?.nextElementSibling;
    if (!(under instanceof HTMLElement)) return;
    const measure = () => {
      setAt({
        top: under.offsetTop,
        left: under.offsetLeft,
        width: under.offsetWidth,
        height: under.offsetHeight,
      });
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    // The box around it too: what stands above the frame may come later.
    const watch = new ResizeObserver(measure);
    watch.observe(under);
    if (under.parentElement !== null) watch.observe(under.parentElement);
    return () => {
      watch.disconnect();
    };
  }, []);
  return (
    <div
      ref={own}
      data-over-frame=""
      className="frame-cover"
      // Before any rule of a page that gives each part a margin.
      style={{ ...at, margin: 0 }}
    >
      {children}
    </div>
  );
}

/** Where the drawing stands on the page: its own frame inside the block's. */
function drawingRect(
  outer: HTMLElement | null,
  inner: HTMLElement | undefined,
): DOMRect | null {
  if (outer === null || !outer.isConnected) return null;
  const at = outer.getBoundingClientRect();
  const own = inner?.getBoundingClientRect();
  return own === undefined
    ? at
    : new DOMRect(at.left + own.left, at.top + own.top, own.width, own.height);
}

/** The brand, the kit's look and its fonts a frame draws with. */
export function useFrameLook() {
  const { data: brand, error: brandError } = useQuery(brandQuery);
  // A kit or a kit block that breaks the rule fails this block alone, not
  // the whole SPA: both are checked here, before the frame draws.
  const look = useMemo(() => {
    try {
      const parsed = parseLook(brand?.kit);
      // Built only for its refusal: the frame builds its own head later,
      // and a refusal there would land past this block's error box.
      frameHead(parsed);
      return parsed;
    } catch (error) {
      return error instanceof Error ? error : new Error(String(error));
    }
  }, [brand?.kit]);
  const fonts = useQuery(
    ownFontsQuery(look instanceof Error ? "" : frameHead(look)),
  );
  return { brand, brandError, look, fonts: fonts.data };
}

/**
 * A built-in block's marks, drawn by its page's script. The block keeps its
 * own frame around them (title, (?), switches, notices, CSV, large view) and
 * hands the script the answer it read and the reader's choices, which the
 * script may change with mb.choose. It reads nothing of its own.
 */
export function DrawnMarks({
  script,
  data,
  ...props
}: BlockProps &
  DrawnChoices &
  DrawnMenus & {
    script: string;
    data: unknown;
    pending?: boolean;
    figures?: DrawnFigures;
    onListening?: (listens: boolean) => void;
  }) {
  const { brand, brandError, look, fonts } = useFrameLook();
  const viewer = usePageViewer(true);
  const signedIn = viewer != null && viewer !== "anonymous";
  const declaredRecords = useMemo(
    () => recordTypesOf(props.inputs),
    [props.inputs],
  );
  const error = brandError ?? (look instanceof Error ? look : null);
  if (error !== null) return <BlockFailure error={error} />;
  if (
    look instanceof Error ||
    brand === undefined ||
    fonts === undefined ||
    viewer === undefined
  )
    return (
      <BlockSkeleton
        what="the drawing"
        shape={shapeOf(props.inputs.block)}
        inputs={props.inputs}
        height={frameHeight(props.inputs.height)}
      />
    );
  return (
    <CustomFrame
      key={viewer ?? "shared"}
      {...props}
      framed
      script={script}
      data={data}
      datasets={NO_DATASETS}
      brand={brand}
      look={look}
      fonts={fonts}
      actions={signedIn ? (props.actions ?? NO_ACTIONS) : NO_ACTIONS}
      records={recordsFor(viewer, declaredRecords)}
    />
  );
}

export default function CustomBlock(props: BlockProps) {
  const previewIdentity = useContext(PreviewIdentity);
  const { brand, brandError, look, fonts } = useFrameLook();
  const block = props.inputs.block;
  const declaredRecords = useMemo(
    () => recordTypesOf(props.inputs),
    [props.inputs],
  );
  const alerts = block === "alerts";
  const records = block === "records";
  // A pivot and a statement read like the metric blocks: from the page
  // read, as a viewer.
  const metrics =
    block === "kpi_tiles" ||
    block === "trend" ||
    block === "notice" ||
    block === "map" ||
    block === "pivot" ||
    block === "profit_and_loss";
  // A drawing that is handed figures waits for who is looking: they are that
  // reader's, and a frame that began before them would start again. One that
  // names no metric is handed none and starts at once.
  const kind = typeof block === "string" ? block : "custom";
  const figured =
    !alerts && !records && drawnRefsOf(kind, props.inputs).length > 0;
  const viewer = usePageViewer(
    alerts ||
      records ||
      metrics ||
      figured ||
      declaredRecords.length > 0 ||
      (props.actions?.length ?? 0) > 0,
  );
  const signedIn = viewer != null && viewer !== "anonymous";
  const hideMemberBlock = (alerts || records) && !signedIn;
  const unresolved = viewer === undefined || (metrics && viewer === null);
  const descriptors = usePageMetricDescriptors(viewer);
  const drawn = usePageDrawnMetrics();
  // A built-in block drawn by a script reads its data from the page read as
  // the block itself would; a custom block reads its own datasets.
  const blockRead = useBlockRead();
  const read = metrics || block === "statement" ? blockRead : undefined;
  const query = customDataQuery(
    props,
    previewIdentity,
    viewer ?? null,
    descriptors,
    read ?? undefined,
  );
  const content = useQuery(
    unresolved || hideMemberBlock || read === null
      ? { ...query, enabled: false }
      : query,
  );
  // What the semantic layer says of the metrics the block names, handed over
  // with no line in the page file and no request: the page read described
  // them for this reader. A block gets the metrics it names itself (a custom
  // block in its `metrics`) and none that another block named. Kept as it is
  // between renders, or the drawing would start again each time.
  const { inputs } = props;
  const figures = useMemo<DrawnFigures | undefined>(
    () => (alerts || records ? undefined : figuresOfBlock(kind, inputs, drawn)),
    [alerts, records, kind, inputs, drawn],
  );
  if (hideMemberBlock) return <NothingDrawn />;
  const waiting = (
    <BlockSkeleton
      what="the custom block"
      shape={shapeOf(block)}
      inputs={inputs}
      height={frameHeight(inputs.height)}
    />
  );
  if (unresolved) return waiting;
  const script = scriptText(props.inputs);
  if (script === undefined)
    return <BlockFailure error={new Error("Custom block script missing")} />;
  const error = content.error ?? brandError;
  if (error !== null) return <BlockFailure error={error} />;
  if (look instanceof Error) return <BlockFailure error={look} />;
  if (content.data === undefined || brand === undefined || fonts === undefined)
    return waiting;
  return (
    <CustomFrame
      key={viewer ?? "shared"}
      {...props}
      script={script}
      figures={figures}
      {...content.data}
      brand={brand}
      look={look}
      fonts={fonts}
      actions={signedIn ? (props.actions ?? NO_ACTIONS) : NO_ACTIONS}
      records={recordsFor(viewer, declaredRecords)}
    />
  );
}
