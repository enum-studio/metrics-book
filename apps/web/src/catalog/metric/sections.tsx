import { METRIC_LINK } from "@metrics-book/charts";
import type { ReactNode } from "react";
import { sentence } from "../../shell/text";
import { words } from "../formula/formula";
import type { Metric } from "./queries";
import { MetricLink } from "./sheet-link";

import "./sections.css";

/** What the metric's section writers can fill; the same list for the page and the sheet. */
export type SectionMetric = Pick<
  Metric,
  | "definition"
  | "question"
  | "formula"
  | "documentation"
  | "moves_with"
  | "use_instead"
>;

export type SectionName =
  | "Question"
  | "Decision"
  | "Left out"
  | "Watch out"
  | "Use instead"
  | "When it moves"
  | "Short name"
  | "Also called"
  | "Read it by";

/** The words a section holds, or undefined while it is unwritten. */
export function sectionText(metric: SectionMetric, name: SectionName) {
  const text = metric.documentation?.[name];
  const written = name === "Question" ? (metric.question ?? text) : text;
  return written === undefined || written.trim() === "" ? undefined : written;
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

/** A line about one metric: its link, then a colon. A build made before project format 7 links it as `[[key]]`. */
const ABOUT_ONE = new RegExp(
  String.raw`^\s*(?:[-*+] )?(?:\[\[[^\]]+\]\]|${METRIC_LINK}):`,
  "u",
);

/**
 * What is said to check first when the metric moves: the section without its
 * lines about one metric each, which are read as data (`moves_with`).
 */
export function checkFirst(metric: SectionMetric) {
  const text = (sectionText(metric, "When it moves") ?? "")
    .split("\n")
    .filter((line) => !ABOUT_ONE.test(line))
    .join("\n")
    .trim();
  return text === "" ? undefined : text;
}

/**
 * The points of a section written as a list, each as markdown; a section of
 * plain text is one point. Its first sentence holds the point, so it stands out
 * where it is short and the writer has not marked anything there.
 */
export function pointsOf(text: string): string[] {
  const points: string[] = [];
  for (const line of text.split("\n")) {
    const item = /^[-*+] +(.*)$/u.exec(line);
    const last = points.length - 1;
    if (item !== null || last < 0) points.push(item?.[1] ?? line);
    else points[last] = `${points[last] ?? ""}\n${line.replace(/^ {2}/u, "")}`;
  }
  return points
    .map((point) => point.trim())
    .filter((point) => point !== "")
    .map((point) =>
      point.replace(
        /^([^*_`\n]{1,80}?[.!?])(?=\s|$)/u,
        // A full stop inside a link's words ends no sentence.
        (first) => (/\[[^\]]*$/u.test(first) ? first : `**${first}**`),
      ),
    );
}

/**
 * The side facts that the Quality tab names while they are empty: each is true
 * when the metric has it.
 */
export type SideFactsPresent = {
  businessOwner: boolean;
  importance: boolean;
  tier: boolean;
  betterWhen: boolean;
};

/**
 * The sections the standard asks for (docs/standards/naming.md), each with
 * whether it is written; the side facts are listed apart as `notSet`. Left out
 * and Short name are not asked for: many metrics have nothing to say there.
 */
export function completeness(metric: SectionMetric, facts?: SideFactsPresent) {
  const sections = [
    { name: "Definition", written: present(metric.definition) },
    { name: "Question", written: present(metric.question) },
    // A withheld Formula is written: it is this reader who may not see it.
    {
      name: "Formula",
      written:
        present(metric.formula) ||
        ("definition_hidden" in metric && metric.definition_hidden === true),
    },
    ...(["Decision", "Watch out", "Use instead"] as const).map((name) => ({
      name,
      written: sectionText(metric, name) !== undefined,
    })),
    {
      name: "When it moves",
      written:
        checkFirst(metric) !== undefined ||
        (metric.moves_with ?? []).length > 0,
    },
    ...(["Also called", "Read it by"] as const).map((name) => ({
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

/** On the Quality tab: how many sections are written, and which are not. */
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
      className="mt-6 rounded-card border border-border bg-sunken p-4"
    >
      <p>
        <strong>
          {written} of {sections.length} sections written
        </strong>
      </p>
      <p className="mt-1 text-meta text-ink-secondary">
        {missing.length === 0
          ? "Every section the standard asks for is written."
          : `Not written yet: ${missing.map((section) => section.name).join(", ")}.`}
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
    <p className="first-letter:uppercase">
      {text.split(",").map((dimension, index) => (
        <span key={dimension} title={dimension.trim()}>
          {index > 0 && ", "}
          {words(dimension.trim())}
        </span>
      ))}
    </p>
  );
}

const capital = (text: string) =>
  text.replace(/^\p{Ll}/u, (letter) => letter.toUpperCase());

type Named = { dataset: string; metric: string; label: string | null };
export type NameOf = (metric: Named) => string;
const fullName: NameOf = (metric) => metric.label ?? sentence(metric.metric);

/** Points as rows apart by a line, as every list on the page reads. */
export function Points({
  text,
  markdown,
}: {
  text: string;
  markdown: (text: string) => ReactNode;
}) {
  return (
    <ul className="metric-rows">
      {pointsOf(text).map((point) => (
        <li key={point}>{markdown(point)}</li>
      ))}
    </ul>
  );
}

const MOVES_SHOWN = 5;

/** What to check first, then the metrics this one moves with, each with why. */
export function WhenItMoves({
  metric,
  markdown,
  nameOf = fullName,
}: {
  metric: SectionMetric;
  markdown: (text: string) => ReactNode;
  nameOf?: NameOf | undefined;
}) {
  const first = checkFirst(metric);
  const moves = sortedMoves(metric);
  const row = (move: (typeof moves)[number]) => (
    <li key={`${move.dataset}.${move.metric}`}>
      <MetricLink
        dataset={move.dataset}
        metric={move.metric}
        title={move.label ?? move.metric}
        className="link"
      >
        {nameOf(move)}
      </MetricLink>{" "}
      <span className="text-meta text-ink-muted">
        {sentence(move.direction)}
      </span>
      <div className="text-ink-secondary">{markdown(capital(move.reason))}</div>
    </li>
  );
  return (
    <div data-moves-with className="space-y-3">
      {first !== undefined && <div>{markdown(first)}</div>}
      {moves.length > 0 && (
        <ul className="metric-rows">{moves.slice(0, MOVES_SHOWN).map(row)}</ul>
      )}
      {moves.length > MOVES_SHOWN && (
        <details>
          <summary className="cursor-pointer text-meta text-ink-secondary">
            {moves.length - MOVES_SHOWN} more
          </summary>
          <ul className="metric-rows mt-3">
            {moves.slice(MOVES_SHOWN).map(row)}
          </ul>
        </details>
      )}
    </div>
  );
}

/** The metrics to read for a nearby question, each with what it shows. */
export function UseInstead({
  metric,
  markdown,
  nameOf = fullName,
  numberOf,
}: {
  metric: SectionMetric;
  markdown: (text: string) => ReactNode;
  nameOf?: NameOf | undefined;
  /** What the other metric reads now, where the page has read it. */
  numberOf?: (index: number) => ReactNode;
}) {
  return (
    <ul className="metric-rows" data-use-instead>
      {(metric.use_instead ?? []).map((other, index) => (
        <li
          key={`${other.dataset}.${other.metric}`}
          className={numberOf === undefined ? undefined : "metric-instead"}
        >
          <MetricLink
            dataset={other.dataset}
            metric={other.metric}
            title={other.label ?? other.metric}
            className="link"
          >
            {nameOf(other)}
          </MetricLink>
          <div className="text-ink-secondary">
            {markdown(capital(other.reason))}
          </div>
          {numberOf && (
            <span className="look-numbers text-ink-secondary tabular-nums">
              {numberOf(index)}
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}

/** What a section of the sheet holds, or undefined where nothing is written. */
function sheetBody(
  name: SectionName,
  metric: SectionMetric,
  markdown: (text: string) => ReactNode,
  nameOf?: NameOf,
): ReactNode {
  if (name === "Use instead")
    return (metric.use_instead ?? []).length === 0 ? undefined : (
      <UseInstead metric={metric} markdown={markdown} nameOf={nameOf} />
    );
  if (name === "When it moves")
    return checkFirst(metric) === undefined &&
      (metric.moves_with ?? []).length === 0 ? undefined : (
      <WhenItMoves metric={metric} markdown={markdown} nameOf={nameOf} />
    );
  const text = sectionText(metric, name);
  if (text === undefined) return undefined;
  if (name === "Watch out") return <Points text={text} markdown={markdown} />;
  if (name === "Read it by") return <ReadItBy text={text} />;
  return markdown(text);
}

/** How a section is headed where a reader meets it: the page, the sheet and the card. */
export const SECTION_TITLES: Partial<Record<SectionName, string>> = {
  Question: "The question it answers",
  Decision: "What it helps decide",
  "Use instead": "Looking for another number?",
  "When it moves": "When it moves, look at",
  "Read it by": "Split it by",
};

/** A metric's sections in the sheet, in the page's order. An unwritten one is left out. */
export function SheetSections({
  metric,
  markdown,
  nameOf,
}: {
  metric: SectionMetric;
  markdown: (text: string) => ReactNode;
  nameOf?: NameOf | undefined;
}) {
  return (
    <>
      {(
        [
          "Question",
          "Decision",
          "Left out",
          "Watch out",
          "When it moves",
          "Use instead",
          "Read it by",
          "Also called",
        ] as const
      ).map((name) => {
        const body = sheetBody(name, metric, markdown, nameOf);
        const title = SECTION_TITLES[name] ?? name;
        return body === undefined ? null : (
          <section
            key={name}
            aria-label={title}
            className="min-w-0 break-words"
          >
            <h3 className="mb-2 text-meta text-ink-secondary">{title}</h3>
            <div className="max-w-(--measure)">{body}</div>
          </section>
        );
      })}
    </>
  );
}
