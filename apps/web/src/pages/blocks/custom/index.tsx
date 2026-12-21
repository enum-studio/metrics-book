import type { NumberBrand } from "@metrics-book/charts";
import { useQuery } from "@tanstack/react-query";
import { useContext, useEffect, useMemo, useRef, useState } from "react";
import {
  ownFontsQuery,
  withOwnFonts,
  type OwnFonts,
} from "../../../reports/fonts";
import { useActionConfirm, useOpenPage } from "../../../reports/action-confirm";
import { mountReport, type Datasets } from "../../../reports/host";
import { brandQuery } from "../../../shell/brand";
import { Loading, NothingDrawn } from "../../../shell/states";
import { BlockFailure } from "../state";
import {
  usePageMetricDescriptors,
  usePageViewer,
  type PageViewer,
} from "../../viewer";
import { scopedInput, type BlockProps } from "../types";
import { BlockToolsHint } from "../../hint";
import { DownloadText, useCsvOffered } from "../download-csv";
import { DownloadMenu } from "../download-menu";
import { drawnCsv } from "./csv";
import { PreviewFrame, PreviewIdentity } from "../../preview-context";
import { blockPlugin, scriptInputs } from "./bridge";
import { PageDefinition } from "../../definition-context";
import { useBlockRead } from "../../page-read";
import { usePageValueNames } from "../../value-names";
import { customDataQuery } from "./data";
import { frameHead, NO_LOOK, parseLook, type FrameLook } from "./look";

export function blockDefinition(
  script: string,
  look: FrameLook = NO_LOOK,
): string {
  const source = JSON.stringify(script).replaceAll("<", "\\u003c");
  // The theme carries colours only, and the sandbox cannot load the app's
  // fonts, so without a fallback every block draws in the browser's serif.
  // The script runs in the frame's global scope, so nothing else may name
  // anything there: a script with a name already taken is refused whole.
  return `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;background:var(--anfra-color-bg);color:var(--anfra-color-fg);font:var(--anfra-type-body,400 13px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif)}svg{max-width:100%}</style>${frameHead(look)}</head><body><script>(() => {const drawing = document.createElement('script'); drawing.textContent = ${source}; document.body.append(drawing);})()</script></body></html>`;
}

/** The block's `height` input; a drawing without one keeps 320 px. */
const frameHeight = (height: unknown) =>
  typeof height === "number" ? height : 320;

const NO_FONTS: OwnFonts = {};
const NO_ACTIONS: never[] = [];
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
  ...props
}: BlockProps & {
  script: string;
  data: unknown;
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
  // What a custom block's script offers with `mb.csv`.
  const [written, setWritten] = useState<string>();
  const offersCsv = useCsvOffered(props.inputs);
  const file = useMemo(() => {
    if (!offersCsv) return null;
    // The host's own file wins; a script's rows fill in where it has none.
    return (
      drawnCsv(props.inputs.block, data) ??
      (written === undefined ? null : { text: written })
    );
  }, [offersCsv, props.inputs.block, written, data]);
  const mounted = useRef<ReturnType<typeof mountReport>>(undefined);
  const shared = useMemo(
    () => ({
      filters: props.filters,
      parameter: props.parameter,
      width: props.width,
      inputs: scriptInputs(props.inputs),
      // A saved image, PDF or slide has no one to operate an inner scroller.
      snapshot: framePath === "/report-preview-frame",
    }),
    [props.filters, props.parameter, props.width, props.inputs, framePath],
  );
  const names = usePageValueNames();
  const open = useOpenPage();
  const readable = useContext(PageDefinition)?.actions;
  const { confirm, dialog } = useActionConfirm(readable ?? NO_ACTIONS);
  // The page's answer holds only the actions this reader may run.
  const offered = useMemo(
    () => actions.filter((name) => readable?.some((one) => one.name === name)),
    [actions, readable],
  );
  const scheme = useRef(props.theme);
  scheme.current = props.theme;
  useEffect(() => {
    if (!loaded) return;
    setError(undefined);
    setWritten(undefined);
    let drawn = false;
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
            shared,
            data,
            actions,
            Object.keys(datasets),
            open,
            confirm,
            { records, offered, csv: setWritten },
          ),
        ],
        queryInput: (dataset) => ({
          ...scopedInput(shared.filters.input, shared.parameter),
          conditions: [
            ...shared.filters.input.conditions,
            ...(dateConditions?.[dataset] ?? []),
          ],
        }),
        onFailure() {
          // A fault after the block has drawn leaves the drawing standing.
          if (!drawn) setError(new Error("Custom block script failed"));
        },
        onSettled(state) {
          if (state === "passed") drawn = true;
          frame.current?.setAttribute("data-custom-settled", state);
          // Loading until it has drawn, which an export checks (pages/settled.ts).
          frame.current?.toggleAttribute("data-loading", state === "pending");
        },
      },
      undefined,
      names,
    );
    // Named for a screen reader without `title`, which a browser also shows as
    // a tooltip over whatever the frame is under.
    const drawing = mounted.current.frame;
    drawing.setAttribute("aria-label", name);
    drawing.removeAttribute("title");
    return () => {
      mounted.current?.unmount();
      mounted.current = undefined;
    };
  }, [
    loaded,
    name,
    script,
    look,
    fonts,
    datasets,
    shared,
    data,
    actions,
    brand,
    dateConditions,
    open,
    confirm,
    names,
    records,
    offered,
  ]);
  useEffect(() => {
    mounted.current?.setTheme(props.theme);
  }, [props.theme, loaded]);
  return (
    <>
      {error && <BlockFailure error={error} />}
      {dialog}
      {/* A drawing has no row of controls of its own. */}
      <div
        data-block-csv=""
        data-tools
        className="flex items-center justify-end gap-2 empty:hidden"
      >
        {error === undefined &&
          (file === null ? (
            <DownloadMenu />
          ) : "href" in file ? (
            <DownloadMenu
              csv={{
                kind: "link",
                href: file.href,
                name: file.href.startsWith("data:") ? `${name}.csv` : "",
              }}
            />
          ) : (
            <DownloadText name={`${name}.csv`} text={() => file.text} />
          ))}
        <BlockToolsHint />
      </div>
      <iframe
        ref={frame}
        hidden={error !== undefined}
        aria-label={name}
        src={framePath}
        data-custom-settled={error ? "failed" : "pending"}
        data-loading={error ? undefined : ""}
        className="block w-full border-0"
        style={{ height: frameHeight(props.inputs.height) }}
        onLoad={() => {
          setLoaded(true);
        }}
      />
    </>
  );
}

export default function CustomBlock(props: BlockProps) {
  const previewIdentity = useContext(PreviewIdentity);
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
  const viewer = usePageViewer(
    alerts ||
      records ||
      metrics ||
      block === "table" ||
      declaredRecords.length > 0 ||
      (props.actions?.length ?? 0) > 0,
  );
  const signedIn = viewer != null && viewer !== "anonymous";
  const hideMemberBlock = (alerts || records) && !signedIn;
  const unresolved = viewer === undefined || (metrics && viewer === null);
  const descriptors = usePageMetricDescriptors(viewer);
  // A built-in block drawn by a script reads its data from the page read as
  // the block itself would; a custom block reads its own datasets.
  const blockRead = useBlockRead();
  const read =
    metrics || block === "statement" || block === "table"
      ? blockRead
      : undefined;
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
  if (hideMemberBlock) return <NothingDrawn />;
  if (unresolved) return <Loading what="the custom block" />;
  const code = props.inputs.code;
  if (
    typeof code !== "object" ||
    code === null ||
    !("text" in code) ||
    typeof code.text !== "string"
  )
    return <BlockFailure error={new Error("Custom block script missing")} />;
  const error = content.error ?? brandError;
  if (error !== null) return <BlockFailure error={error} />;
  if (look instanceof Error) return <BlockFailure error={look} />;
  if (
    content.data === undefined ||
    brand === undefined ||
    fonts.data === undefined
  )
    return <Loading what="the custom block" />;
  return (
    <CustomFrame
      key={viewer ?? "shared"}
      {...props}
      script={code.text}
      {...content.data}
      brand={brand}
      look={look}
      fonts={fonts.data}
      actions={signedIn ? (props.actions ?? NO_ACTIONS) : NO_ACTIONS}
      records={recordsFor(viewer, declaredRecords)}
    />
  );
}
