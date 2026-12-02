import { ChevronDown } from "lucide-react";
import type { ReactNode } from "react";
import { sentence } from "../../shell/text";
import { words } from "../formula/formula";
import type { Metric } from "./queries";
import { sectionText, sortedMoves, type SectionMetric } from "./sections";

type Label = (key: string) => string | undefined;

/**
 * The first sentence of a section as plain words, for a fold's one-line
 * preview. A `[[key]]` reads as the metric's label, else its key as words.
 * Only paired emphasis and backticks go; a lone `_`, `>` or `#` stays.
 */
export function firstSentence(text: string, label?: Label) {
  const plain = text
    .replace(
      /\[\[([^\]]+)\]\]/gu,
      (_, key: string) => label?.(key) ?? sentence(words(key)),
    )
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1")
    .replace(/(\*\*|__)(?=\S)(.+?)(?<=\S)\1/gu, "$2")
    .replace(/\*(?=\S)([^*]+?)(?<=\S)\*/gu, "$1")
    .replace(
      /(^|[^\p{L}\p{N}_])_(?=\S)([^_]+?)(?<=\S)_(?![\p{L}\p{N}_])/gu,
      "$1$2",
    )
    .replace(/`([^`]+)`/gu, "$1")
    .replace(/^\s*-\s+/gmu, "")
    .replace(/\s+/gu, " ")
    .trim();
  const end = /[.!?](\s|$)/u.exec(plain);
  const line = end ? plain.slice(0, end.index + 1) : plain;
  return line.length > 110 ? `${line.slice(0, 107).trimEnd()}...` : line;
}

/** Why it matters: the first sentence of it, else of Not for; undefined while both are unwritten. */
export function whyPreview(metric: SectionMetric, label?: Label) {
  const text =
    sectionText(metric, "Why it matters") ?? sectionText(metric, "Not for");
  return text === undefined ? undefined : firstSentence(text, label);
}

/** Decisions it drives: the first sentence of Decisions, else of When it moves. */
export function decisionsPreview(metric: SectionMetric, label?: Label) {
  const text =
    sectionText(metric, "Decisions") ?? sectionText(metric, "When it moves");
  return text === undefined ? undefined : firstSentence(text, label);
}

/** "Used in 3, mentioned in 12": the lists that have members, "20+" when a list is cut short; "None" when all are empty. */
export function relatedPreview(
  counts: readonly (readonly [string, number, boolean?])[],
) {
  const parts = counts
    .filter(([, count]) => count > 0)
    .map(([title, count, truncated], index) => {
      const name = index === 0 ? title : title.toLowerCase();
      return `${name} ${String(count)}${truncated === true ? "+" : ""}`;
    });
  return parts.length === 0 ? "None" : parts.join(", ");
}

/** "Orders, Average order value and 3 more": the first two names, then how many are left. */
export function movesPreview(metric: SectionMetric) {
  const names = sortedMoves(metric).map(
    (move) => move.label ?? sentence(move.metric),
  );
  if (names.length === 0) return undefined;
  if (names.length <= 2) return names.join(" and ");
  return `${names.slice(0, 2).join(", ")} and ${String(names.length - 2)} more`;
}

/** "Sales dataset, fct_orders and 4 models": the dataset, the first model, the others counted. */
export function builtFromPreview(
  datasetLabel: string,
  marts: Metric["lineage_summary"]["marts"],
) {
  const first = marts[0];
  if (first === undefined) return `${datasetLabel} dataset`;
  const others = marts.length - 1;
  const rest =
    others === 0
      ? ""
      : ` and ${String(others)} ${others === 1 ? "model" : "models"}`;
  return `${datasetLabel} dataset, ${first.name}${rest}`;
}

const DAY_MONTH = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  timeZone: "UTC",
});

/** "Exclude test orders from net sales, 12 Nov": the newest change; the count is the fold's badge. */
export function changesPreview(changes: {
  count: number;
  latest: { subject: string; at: string } | null;
}) {
  if (changes.count === 0) return "No changes yet";
  return changes.latest === null
    ? "Latest change not recorded"
    : `${changes.latest.subject}, ${DAY_MONTH.format(new Date(changes.latest.at))}`;
}

/**
 * One closed row of the folded list: its title, a one-line preview, a chevron.
 * An unwritten fold previews "Not written yet", so the gap stays visible.
 */
export function Fold({
  title,
  count,
  preview,
  onOpenChange,
  children,
}: {
  title: string;
  count?: number;
  /** Undefined while the fold's content is unwritten. */
  preview: string | undefined;
  /** Called with whether the fold is open, each time the native details toggles. */
  onOpenChange?: (open: boolean) => void;
  children: ReactNode;
}) {
  return (
    <details
      className="fold"
      data-fold={title}
      onToggle={(event) => onOpenChange?.(event.currentTarget.open)}
    >
      <summary>
        <span className="fold-title">
          {title}
          {count !== undefined && count > 0 && (
            <>
              {" "}
              <span className="tab-count">{count}</span>
            </>
          )}
        </span>
        <span
          className={`fold-preview ${preview === undefined ? "text-ink-muted" : "text-ink-secondary"}`}
        >
          {preview ?? "Not written yet"}
        </span>
        <ChevronDown aria-hidden="true" className="fold-chevron" size={16} />
      </summary>
      <div className="fold-body">{children}</div>
    </details>
  );
}

/** A closed disclosure in the side column: a title, a short hint, a chevron. */
export function SideFold({
  title,
  count,
  hint,
  children,
}: {
  title: string;
  count?: number;
  hint: string;
  children: ReactNode;
}) {
  return (
    <section data-side-fold={title}>
      <details className="side-fold">
        <summary>
          <span>
            {title}
            {count !== undefined && (
              <>
                {" "}
                <span className="tab-count">{count}</span>
              </>
            )}
          </span>
          <span className="side-fold-hint">{hint}</span>
          <ChevronDown aria-hidden="true" className="fold-chevron" size={16} />
        </summary>
        <div className="side-fold-body">{children}</div>
      </details>
    </section>
  );
}
