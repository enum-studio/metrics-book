import type { ReactNode } from "react";
import { sentence } from "../../shell/text";
import { words } from "../formula/formula";
import type { Metric } from "./queries";
import { MetricLink } from "./sheet-link";

/** What the metric's section writers can fill; the same list for the page and the sheet. */
export type SectionMetric = Pick<
  Metric,
  "definition" | "when_to_use" | "formula" | "documentation" | "moves_with"
>;

/** The sections of the standard (docs/standards/naming.md), in the order the sheet shows them. */
export const SHEET_SECTIONS = [
  "Why it matters",
  "When to use",
  "Not for",
  "Not the same as",
  "Decisions",
  "When it moves",
  "Caveats",
  "Read it by",
  "Also called",
] as const;
export type SectionName = (typeof SHEET_SECTIONS)[number];

/** The words a section holds, or undefined while it is unwritten. */
export function sectionText(metric: SectionMetric, name: SectionName) {
  const text =
    name === "When to use" ? metric.when_to_use : metric.documentation?.[name];
  return text === null || text === undefined || text.trim() === ""
    ? undefined
    : text;
}

const IMPORTANCE = { critical: 0, high: 1, medium: 2, low: 3 };

/** The metrics it moves with, most important first: the order the page lists them. */
export function sortedMoves(metric: SectionMetric) {
  return [...(metric.moves_with ?? [])].sort(
    (left, right) =>
      IMPORTANCE[left.importance] - IMPORTANCE[right.importance] ||
      left.metric.localeCompare(right.metric),
  );
}
const present = (text: string | null | undefined) =>
  text !== null && text !== undefined && text.trim() !== "";

/**
 * The side facts that are hidden while empty, so the panel names them instead:
 * each is true when the metric has it.
 */
export type SideFactsPresent = {
  businessOwner: boolean;
  importance: boolean;
  tier: boolean;
  betterWhen: boolean;
};

/** The twelve documentation sections, each with whether it is written; the side facts are listed apart as `notSet`. */
export function completeness(metric: SectionMetric, facts?: SideFactsPresent) {
  const sections = [
    { name: "Definition", written: present(metric.definition) },
    { name: "When to use", written: present(metric.when_to_use) },
    { name: "Formula", written: present(metric.formula) },
    ...(
      [
        "Why it matters",
        "Not for",
        "Not the same as",
        "Caveats",
        "Decisions",
        "When it moves",
      ] as const
    ).map((name) => ({
      name,
      written: sectionText(metric, name) !== undefined,
    })),
    { name: "Moves with", written: (metric.moves_with ?? []).length > 0 },
    ...(["Read it by", "Also called"] as const).map((name) => ({
      name,
      written: sectionText(metric, name) !== undefined,
    })),
  ];
  const sideFacts = facts
    ? [
        { name: "Business owner", set: facts.businessOwner },
        { name: "Importance", set: facts.importance },
        { name: "Tier", set: facts.tier },
        { name: "Better when", set: facts.betterWhen },
      ]
    : [];
  return {
    sections,
    written: sections.filter((section) => section.written).length,
    missing: sections.filter((section) => !section.written),
    notSet: sideFacts.filter((fact) => !fact.set),
  };
}

/** How the completeness line names a section a reader would not parse bare. */
const READABLE: Partial<Record<string, string>> = {
  Definition: "What it measures",
  "Not for": "When not to use",
};

/** One line above the sections: how many are written, and which are not. */
export function Completeness({
  metric,
  facts,
}: {
  metric: SectionMetric;
  facts?: SideFactsPresent;
}) {
  const { sections, written, missing, notSet } = completeness(metric, facts);
  return (
    <section
      aria-label="Documentation completeness"
      data-completeness
      className="rounded-card border border-border bg-sunken p-3"
    >
      <p>
        <strong>
          {written} of {sections.length} sections written
        </strong>
      </p>
      <p className="mt-1 text-meta text-ink-secondary">
        {missing.length === 0
          ? "Every section the standard names is written."
          : `Not written yet: ${missing.map((section) => READABLE[section.name] ?? section.name).join(", ")}.`}
      </p>
      {notSet.length > 0 && (
        <p className="mt-1 text-meta text-ink-secondary">
          {`Not set: ${notSet.map((fact) => fact.name).join(", ")}.`}
        </p>
      )}
    </section>
  );
}

/** The dimension names of a comma-separated "Read it by" line, each spelled out with its key as the title. */
export function ReadItBy({ text }: { text: string }) {
  return (
    <p>
      {text.split(",").map((dimension, index) => (
        <span key={dimension} title={dimension.trim()}>
          {index > 0 && ", "}
          {words(dimension.trim())}
        </span>
      ))}
    </p>
  );
}

/** A section's words as markdown with metric links; Read it by as dimension names. */
function SectionText({
  name,
  text,
  markdown,
}: {
  name: SectionName;
  text: string;
  markdown: (text: string) => ReactNode;
}) {
  if (name === "Read it by") return <ReadItBy text={text} />;
  return <>{markdown(text)}</>;
}

/**
 * One documented section: its heading, then its words or "Not written yet."
 * Never hidden, so the gap shows to the person who can fill it.
 */
export function MetricSection({
  name,
  metric,
  markdown,
  heading = "h3",
  tone,
}: {
  name: SectionName;
  metric: SectionMetric;
  markdown: (text: string) => ReactNode;
  heading?: "h2" | "h3";
  /** "caveat" sets the section apart from the ones around it. */
  tone?: "caveat";
}) {
  const text = sectionText(metric, name);
  const Heading = heading;
  return (
    <section
      aria-label={name}
      data-written={text === undefined ? "no" : "yes"}
      className={`min-w-0 break-words ${tone === "caveat" ? "rounded-card border border-border bg-sunken p-4" : ""}`}
    >
      <Heading
        className={
          heading === "h2"
            ? "section-title mb-2"
            : "text-meta text-ink-secondary mb-2"
        }
      >
        {name}
      </Heading>
      <div className="max-w-(--measure)">
        {text === undefined ? (
          <p className="text-ink-muted">Not written yet.</p>
        ) : (
          <SectionText name={name} text={text} markdown={markdown} />
        )}
      </div>
    </section>
  );
}

/** The metrics this one moves with: each linked, with its direction and the reason. */
export function MovesWith({
  metric,
  markdown,
  heading = "h3",
  untitled = false,
}: {
  metric: SectionMetric;
  markdown: (text: string) => ReactNode;
  heading?: "h2" | "h3";
  /** Inside a fold whose own title already names the section. */
  untitled?: boolean;
}) {
  const moves = sortedMoves(metric);
  const Heading = heading;
  return (
    <section aria-label="Moves with" data-moves-with className="min-w-0">
      {!untitled && (
        <Heading
          className={
            heading === "h2"
              ? "section-title mb-2"
              : "text-meta text-ink-secondary mb-2"
          }
        >
          Moves with{" "}
          {moves.length > 0 && (
            <span className="tab-count">{moves.length}</span>
          )}
        </Heading>
      )}
      {moves.length === 0 ? (
        <p className="text-ink-muted">Not written yet.</p>
      ) : (
        <ul className="divide-y divide-border">
          {moves.map((move) => (
            <li key={`${move.dataset}.${move.metric}`} className="py-2">
              <MetricLink
                dataset={move.dataset}
                metric={move.metric}
                title={move.metric}
                className="link"
              >
                {move.label ?? sentence(move.metric)}
              </MetricLink>{" "}
              <span className="text-meta text-ink-secondary">
                {sentence(move.direction)}
              </span>
              <div className="max-w-(--measure)">
                {markdown(
                  move.reason.replace(/^\p{Ll}/u, (c) => c.toUpperCase()),
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
