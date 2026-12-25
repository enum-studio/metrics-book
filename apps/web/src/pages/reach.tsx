import { figureOf } from "@metrics-book/charts/page-queries";
import { FunnelX } from "lucide-react";
import {
  createContext,
  use,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { Hint } from "../shell/hint";
import { sentence } from "../shell/text";
import { useBlockEmpty } from "./blocks/block-csv";
import { PageDefinition } from "./definition-context";
import { HintsDrawn } from "./hint";
import { useUnapplied, type Unapplied } from "./page-read";
import { PreviewIdentity } from "./preview-context";
import "./reach.css";

// What a figure does not follow (`unapplied` on the page read's last line),
// said beside it: a quiet mark on screen, a note under the block where nobody
// can open one.

const either = (names: readonly string[]) =>
  names.length < 2
    ? names.join("")
    : `${names.slice(0, -1).join(", ")} or ${names.at(-1) ?? ""}`;

/**
 * What one metric's entries say, in the words of the page's filters. A filter
 * or a field this reader sees masked has no name here.
 */
function wordsOf(entries: readonly Unapplied[]) {
  const once = (names: string[]) => [...new Set(names)];
  const named = once(
    entries.flatMap((entry) =>
      entry.kind === "filter" && entry.filter !== undefined
        ? [sentence(entry.filter)]
        : [],
    ),
  );
  const unnamed = entries.some(
    (entry) => entry.kind === "filter" && entry.filter === undefined,
  );
  return {
    filters: [
      ...named,
      ...(unnamed
        ? [named.length > 0 ? "another filter" : "one of the page's filters"]
        : []),
    ],
    period: entries.some(({ kind }) => kind === "period"),
    repeats: entries.some(({ kind }) => kind === "rows"),
    rows: once(
      entries.flatMap(({ kind, field }) =>
        kind === "rows" && field !== undefined
          ? [sentence(field.split(".").at(-1) ?? field)]
          : [],
      ),
    ),
  };
}

/** What follows "the same total in every row". */
const unsplit = (rows: readonly string[]) =>
  rows.length > 0 ? `: it does not split by ${either(rows)}.` : ".";

/** The reasons beside a figure, one sentence each. */
export function reachReasons(entries: readonly Unapplied[]): string[] {
  const { filters, period, repeats, rows } = wordsOf(entries);
  return [
    ...filters.map((name) => `Not filtered by ${name}.`),
    ...(period ? ["Not limited to the period."] : []),
    ...(repeats ? [`The same total in every row${unsplit(rows)}`] : []),
  ];
}

/** The same with the metric's name, on one line. */
export function reachLine(name: string, entries: readonly Unapplied[]) {
  const { filters, period, repeats, rows } = wordsOf(entries);
  const not = [
    ...(filters.length > 0 ? [`not filtered by ${either(filters)}`] : []),
    ...(period ? ["not limited to the period"] : []),
  ].join(" and ");
  return [
    ...(not === "" ? [] : [`${name} is ${not}.`]),
    ...(repeats
      ? [`${name} shows the same total in every row${unsplit(rows)}`]
      : []),
  ].join(" ");
}

const NONE: readonly Unapplied[] = [];

/** Whether a reader can open a mark here, as they can a (?). */
const useOpens = () =>
  useContext(HintsDrawn) && useContext(PreviewIdentity) === undefined;

/** The entries of the block being drawn that a mark can say; none on a file, whose note says them. */
export function useReach(): (
  dataset: string | undefined,
  metric: string,
) => readonly Unapplied[] {
  const entries = useUnapplied();
  const opens = useOpens();
  return useCallback(
    (dataset, metric) =>
      opens
        ? entries.filter(
            (entry) => entry.metric === metric && entry.dataset === dataset,
          )
        : NONE,
    [entries, opens],
  );
}

type Place = {
  /** After the words it marks, or hung before them. */
  side: "before" | "after";
  /** First in a row of the block's controls. */
  inTools?: boolean;
  /** A copy of what a screen reader has elsewhere: a finger's, not the keyboard's. */
  repeated?: boolean;
};

function Mark({
  lines,
  said,
  side,
  inTools = false,
  repeated = false,
}: Place & { lines: readonly string[]; said: string }) {
  return (
    <span
      className="reach-mark"
      data-reach
      data-side={side}
      data-in-tools={inTools ? "" : undefined}
    >
      <Hint
        about={said}
        icon={<FunnelX size={12} strokeWidth={1.75} aria-hidden="true" />}
        tabIndex={repeated ? -1 : undefined}
        // Its name, `said`, is all of it: the lines say the same again.
        description={null}
      >
        {lines.map((line) => (
          <span key={line} className="block">
            {line}
          </span>
        ))}
      </Hint>
    </span>
  );
}

/** The mark beside one figure; nothing when it follows all of its page. */
export function ReachMark({
  name,
  entries,
  ...place
}: Place & {
  /** The metric's name as the block shows it. */
  name: string;
  entries: readonly Unapplied[];
}) {
  if (entries.length === 0) return null;
  return (
    <Mark
      lines={reachReasons(entries)}
      said={reachLine(name, entries)}
      {...place}
    />
  );
}

/** The mark after a tile's name, which stands in the tile's link. */
export function TileReach({
  name,
  entries,
}: {
  name: string;
  entries: readonly Unapplied[];
}) {
  if (entries.length === 0) return null;
  return (
    <div className="reach-tile">
      <span data-kpi-label className="mb-kpi-label">
        <span data-name={name} />
        <ReachMark name={name} entries={entries} side="after" />
      </span>
    </div>
  );
}

/** The names a block's file gives this metric, one for each place it stands in. */
function labelsIn(
  value: unknown,
  dataset: string,
  metric: string,
): (string | undefined)[] {
  if (Array.isArray(value))
    return value.flatMap((each: unknown) => labelsIn(each, dataset, metric));
  if (typeof value !== "object" || value === null) return [];
  const figure = figureOf(value);
  const own =
    figure?.metric === metric &&
    (!("dataset" in value) || value.dataset === dataset)
      ? [figure.label]
      : [];
  return [
    ...own,
    ...Object.values(value).flatMap((each: unknown) =>
      labelsIn(each, dataset, metric),
    ),
  ];
}

/** One line for each metric of the block that does not follow all of its page. */
function useReachLines(inputs: unknown): string[] {
  const entries = useUnapplied();
  const page = useContext(PageDefinition);
  return useMemo(() => {
    const metrics = new Map<string, Unapplied[]>();
    for (const entry of entries) {
      const key = `${entry.dataset}.${entry.metric}`;
      metrics.set(key, [...(metrics.get(key) ?? []), entry]);
    }
    return [...metrics].flatMap(([key, own]) => {
      const [first] = own;
      if (first === undefined) return [];
      // Two figures of one metric under two names share its governed one.
      const [label, ...others] = new Set(
        labelsIn(inputs, first.dataset, first.metric),
      );
      const name =
        (others.length === 0 ? label : undefined) ??
        page?.drawn_metrics?.items[key]?.short_name ??
        page?.metric_descriptors?.items[key]?.label ??
        sentence(first.metric);
      return [reachLine(name, own)];
    });
  }, [entries, inputs, page]);
}

const Scope = createContext<
  { inputs: unknown; claim: () => () => void } | undefined
>(undefined);

/** Says that the block marks its figures itself, so the page puts no mark at its corner. */
export function useReachClaim() {
  const claim = use(Scope)?.claim;
  // Before the first paint, or the corner's mark would show for a moment.
  useLayoutEffect(() => claim?.(), [claim]);
}

/** The block's one mark, first in its row of controls. */
export function BlockReach({ side = "before" }: { side?: Place["side"] }) {
  useReachClaim();
  const scope = use(Scope);
  return scope === undefined ? null : (
    <BlockMark inputs={scope.inputs} side={side} inTools={side === "before"} />
  );
}

function BlockMark({
  inputs,
  ...place
}: Omit<Place, "repeated"> & { inputs: unknown }) {
  const lines = useReachLines(inputs);
  const opens = useOpens();
  if (!opens || lines.length === 0) return null;
  return <Mark lines={lines} said={lines.join(" ")} {...place} />;
}

function Corner({ inputs }: { inputs: unknown }) {
  const lines = useReachLines(inputs);
  const opens = useOpens();
  if (useBlockEmpty() || !opens || lines.length === 0) return null;
  return (
    <div className="reach-corner">
      <BlockMark inputs={inputs} side="before" />
    </div>
  );
}

/** The reasons in words, where a file or paper shows the block. */
export function ReachNote({ inputs }: { inputs: unknown }) {
  const lines = useReachLines(inputs);
  const opens = useOpens();
  if (useBlockEmpty() || lines.length === 0) return null;
  return (
    <div
      data-reach-note
      className={`reach-note text-meta text-ink-secondary ${opens ? "print-only" : ""}`}
    >
      {lines.map((line) => (
        <p key={line}>{line}</p>
      ))}
    </div>
  );
}

/**
 * Around a block of a page: its mark at the block's corner, unless the block
 * marks its own figures or has a row of controls to put it in, and the note
 * under it. The page draws both, never a drawn block's script.
 */
export function BlockReachScope({
  inputs,
  children,
}: {
  inputs: unknown;
  children: ReactNode;
}) {
  const [claims, setClaims] = useState(0);
  const claim = useCallback(() => {
    setClaims((before) => before + 1);
    return () => {
      setClaims((before) => before - 1);
    };
  }, []);
  const scope = useMemo(() => ({ inputs, claim }), [inputs, claim]);
  return (
    <Scope value={scope}>
      {claims === 0 && <Corner inputs={inputs} />}
      {children}
      <ReachNote inputs={inputs} />
    </Scope>
  );
}
