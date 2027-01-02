import { formatValue, type NumberBrand } from "@metrics-book/charts";
import {
  bottomLine,
  ratioChange,
  statementChange,
  statementLines,
  statementShare,
  statementValues,
  stepToDate,
} from "@metrics-book/charts/profit-and-loss";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ChevronRight } from "lucide-react";
import { use, useId, useMemo, type ReactNode } from "react";
import { calendarDate } from "../../../shell/dates";
import { Explained, type Meaning } from "../../../shell/explained";
import { brandQuery } from "../../../shell/brand";
import { readable } from "../../../shell/text";
import { KindLink, targetOf, useUi } from "../../../shell/ui";
import { changeUntil } from "../../ends-apart";
import type { PageFilters } from "../../filters";
import { useMeanings, type Meanings } from "../../meanings";
import { useBlockView } from "../../block-choices";
import { useBlockRead } from "../../page-read";
import { usePageMetricDescriptors, usePageViewer } from "../../viewer";
import { BlockToolsHint } from "../../hint";
import { BlockReach } from "../../reach";
import { ColumnParts, FileLayout } from "../column-parts";
import { statementCsv } from "../csv";
import { DownloadText, useCsvOffered } from "../download-csv";
import { LargeBlock, LargeViewButton, useLargeView } from "../large-view";
import { NO_VALUE_MARK, NoValue } from "../no-value";
import { BlockEmpty, BlockFailure } from "../state";
import type { BlockProps } from "../types";
import { statementQuery, type LineView, type StatementData } from "./data";
import "./profit-and-loss.css";
import { BlockSkeleton } from "../skeleton";

/**
 * A profit and loss statement: governed metrics as lines, added and taken
 * off down to the bottom line, with subtotals, nested lines that fold, one
 * column per month of the period, the period's total, each line's share of
 * the base line and its change on the comparison period.
 */
export default function ProfitAndLoss(props: BlockProps) {
  const { inputs, filters, parameter } = props;
  const viewer = usePageViewer(true);
  const descriptors = usePageMetricDescriptors(viewer);
  const meanings = useMeanings(viewer);
  const read = useBlockRead();
  const large = useLargeView();
  // The lines the reader folded, the same in the block and its large view.
  const [folds, setFolds] = useBlockView("profit_and_loss", "folded");
  const brand = useQuery(brandQuery);
  const offersCsv = useCsvOffered(inputs);
  const query = statementQuery(
    inputs,
    filters,
    parameter,
    descriptors,
    viewer ?? undefined,
    read ?? undefined,
  );
  const answer = useQuery(
    viewer == null || read === null ? { ...query, enabled: false } : query,
  );
  if (statementLines(inputs).length === 0)
    return (
      <BlockFailure
        error={
          new Error(
            "The statement needs lines, each a metric or a labelled group of lines. Run mb check.",
          )
        }
      />
    );
  const error = answer.error ?? brand.error ?? null;
  const { data } = answer;
  const { data: numbers } = brand;
  const statement = (whole: boolean) => {
    if (error) return <BlockFailure error={error} />;
    if (!data || !numbers)
      return (
        <BlockSkeleton what="the statement" shape="statement" inputs={inputs} />
      );
    if (
      data.withheld.length === 0 &&
      data.current.every((value) => value === null)
    )
      return <BlockEmpty filtered nothing />;
    return (
      <Statement
        data={data}
        brand={numbers}
        short={inputs.amounts === "short"}
        filters={filters}
        folded={
          new Set(
            folds !== undefined
              ? [folds].flat().map(Number)
              : inputs.expanded === false
                ? groupsOf(data).map((line) => line.index)
                : [],
          )
        }
        fold={(lines) => {
          setFolds([...lines].map(String));
        }}
        meanings={meanings}
        tools={
          offersCsv || (!whole && large.offered) ? (
            <>
              <BlockReach />
              <DownloadText
                name="Profit and loss.csv"
                text={
                  offersCsv
                    ? () => statementCsv(data, filters.whole?.end)
                    : undefined
                }
              />
              {!whole && large.offered && (
                <>
                  <BlockToolsHint />
                  <LargeViewButton large={large} />
                </>
              )}
            </>
          ) : undefined
        }
      />
    );
  };
  return (
    <LargeBlock large={large} title="Profit and loss">
      {statement}
    </LargeBlock>
  );
}

/** The lines that hold others, which fold. */
const groupsOf = (data: StatementData) =>
  data.lines.filter((line) => line.children.length > 0);

/** A statement's minus is the true minus sign, as wide as a digit, not a hyphen. */
const minus = (text: string) => text.replace("-", "\u2212");

/**
 * A cell's amount in whole units once it reaches a thousand; the exact amount
 * is its title. A short statement (`amounts: short`) writes a million with two
 * decimals and a thousand with one, 13.58M and 56.7K, where the brand's
 * language has a short form for the size: otherwise whole units.
 */
function amount(
  value: number,
  format: string | null,
  brand: NumberBrand,
  short = false,
) {
  const exact = minus(formatValue(value, format, brand));
  if (Math.abs(value) < 1000) return { text: exact, exact };
  const digits = Math.abs(value) >= 1_000_000 ? 2 : 1;
  const written =
    short && hasShortForm(value, brand.locale)
      ? capitals(
          formatValue(value, format, {
            ...brand,
            notation: "compact",
            minimumFractionDigits: digits,
            maximumFractionDigits: digits,
          }),
          brand.locale,
        )
      : formatValue(value, format, {
          ...brand,
          minimumFractionDigits: 0,
          maximumFractionDigits: 0,
        });
  return { text: minus(written), exact };
}

/** English writes the short forms K, M and B, where en-GB has k, m and bn. */
const capitals = (text: string, locale: string) =>
  locale.startsWith("en")
    ? text
        .replace(/(\d)k(?![a-z])/g, "$1K")
        .replace(/(\d)m(?![a-z])/g, "$1M")
        .replace(/(\d)bn(?![a-z])/g, "$1B")
    : text;

/** Whether the language has a word or letter for a number of this size. */
const hasShortForm = (value: number, locale: string) =>
  new Intl.NumberFormat(locale, { notation: "compact" })
    .formatToParts(value)
    .some(({ type }) => type === "compact");

function Amount({
  value,
  format,
  brand,
  short,
}: {
  value: number | null;
  format: string | null;
  brand: NumberBrand;
  short: boolean;
}) {
  if (value === null) return <NoValue className="mb-pl-none" />;
  const { text, exact } = amount(value, format, brand, short);
  // An amount that rounds to nothing prints as nil, as a statement writes it,
  // never as "-€0.00".
  if (!/[1-9]/.test(text))
    return (
      <span className="mb-pl-none" aria-label="Nil">
        <span aria-hidden="true">{NO_VALUE_MARK}</span>
      </span>
    );
  return <span title={text === exact ? undefined : exact}>{text}</span>;
}

const LINE_WITHHELD = "You may not see this number.";
const GROUP_WITHHELD = "This total includes a number you may not see.";

const percent = (value: number, brand: NumberBrand) =>
  minus(formatValue(value, "0.0%", brand));

export function Statement({
  data,
  brand,
  filters,
  folded,
  fold,
  meanings,
  tools,
  short = false,
}: {
  data: StatementData;
  brand: NumberBrand;
  /** Amounts in millions and thousands, 13.58M and 56.7K (`amounts: short`). */
  short?: boolean;
  filters: Pick<PageFilters, "compare" | "range" | "whole">;
  folded: ReadonlySet<number>;
  fold: (folded: ReadonlySet<number>) => void;
  meanings?: Meanings;
  /** What stands at the end of the row of controls. */
  tools?: ReactNode;
}) {
  const id = useId();
  const file = use(FileLayout);
  const { lines } = data;
  const groups = groupsOf(data);
  const shown = useMemo(() => {
    const withheld = new Set(data.withheld);
    const values = (raw: (index: number) => number | null) =>
      statementValues(lines, raw, withheld);
    const current = values((i) => data.current[i] ?? null);
    const comparison =
      data.comparison === null
        ? null
        : values((i) => data.comparison?.[i] ?? null);
    // What the comparison is set against: complete days, where the total holds more.
    const base =
      data.whole == null ? current : values((i) => data.whole?.[i] ?? null);
    const steps = data.steps.map((_, column) =>
      values((i) => data.cells[i]?.[column] ?? null),
    );
    return { current, comparison, base, steps, withheld };
  }, [data, lines]);
  const base = lines.find((line) => line.base);
  const bottom = bottomLine(lines);
  const visible = lines.filter((line) => {
    for (let at = line.parent; at !== null; at = lines[at]?.parent ?? null)
      if (folded.has(at)) return false;
    return true;
  });
  const toggle = (index: number) => {
    const next = new Set(folded);
    if (next.has(index)) next.delete(index);
    else next.add(index);
    fold(next);
  };
  const allOpen = folded.size === 0;
  const stepNames = data.steps.map((step) =>
    calendarDate(step, data.grain === "month" ? "month" : "day"),
  );
  // The share and the change, which stand after the Total.
  const closing =
    (base === undefined ? 0 : 1) + (shown.comparison === null ? 0 : 1);
  const compareName =
    filters.compare === "prior_year" ? "vs last year" : "vs previous period";
  const until = changeUntil(filters, brand.locale);
  return (
    <div className="mb-pl-block" data-file={file ? "" : undefined}>
      {(groups.length > 0 || tools !== undefined) && (
        <div data-tools className="mb-pl-tools">
          {groups.length > 0 && (
            <button
              type="button"
              className="mb-button"
              aria-controls={`${id}-table`}
              onClick={() => {
                fold(
                  allOpen
                    ? new Set(groups.map((line) => line.index))
                    : new Set(),
                );
              }}
            >
              {allOpen ? "Collapse all" : "Expand all"}
            </button>
          )}
          {tools !== undefined && (
            <div className="ml-auto flex items-center gap-2">{tools}</div>
          )}
        </div>
      )}
      <ColumnParts
        columns={stepNames}
        closing={closing}
        draw={({ from, to, last, split }) => {
          // Each part has its own ids, as a page may hold several.
          const at = from === 0 ? id : `${id}-${String(from)}`;
          return (
            <div className="mb-pl-frame">
              <div
                className="mb-pl"
                role="region"
                aria-label="Profit and loss"
                tabIndex={0}
              >
                {/* Roles spelled out: a phone draws the rows as a list, and some
              browsers drop a table's roles when its display changes. */}
                <table id={`${at}-table`} role="table">
                  <thead role="rowgroup">
                    <tr role="row">
                      <th
                        scope="col"
                        role="columnheader"
                        className="mb-pl-corner"
                      >
                        <span className="mb-pl-sr">Line</span>
                      </th>
                      {data.steps.slice(from, to).map((step) => (
                        <th
                          scope="col"
                          role="columnheader"
                          key={step}
                          data-step
                        >
                          {calendarDate(
                            step,
                            data.grain === "month" ? "month" : "day",
                          )}
                          {stepToDate(step, filters.range, data.grain) && (
                            <span className="mb-pl-to-date">to date</span>
                          )}
                        </th>
                      ))}
                      <th scope="col" role="columnheader" data-total>
                        {split ? `Total, all ${data.grain}s` : "Total"}
                      </th>
                      {last && base !== undefined && (
                        <th scope="col" role="columnheader" data-share>
                          % of {base.name.toLowerCase()}
                        </th>
                      )}
                      {last && shown.comparison !== null && (
                        <th scope="col" role="columnheader" data-change>
                          {compareName}
                          {until !== undefined && `, ${until}`}
                        </th>
                      )}
                    </tr>
                  </thead>
                  <tbody role="rowgroup">
                    {visible.map((line) => (
                      <Row
                        key={line.index}
                        id={at}
                        line={line}
                        meaning={
                          line.ref === null
                            ? undefined
                            : meanings?.metric(
                                line.ref.dataset,
                                line.ref.metric,
                                readable(line.ref.metric),
                              )
                        }
                        lines={lines}
                        kind={
                          line.kind !== "line"
                            ? line.kind
                            : line.index === bottom
                              ? "bottom"
                              : line.total
                                ? "total"
                                : line.children.length > 0
                                  ? "group"
                                  : "line"
                        }
                        width={2 + (to - from) + (last ? closing : 0)}
                        withheld={shown.withheld.has(line.index)}
                        open={!folded.has(line.index)}
                        toggle={() => {
                          toggle(line.index);
                        }}
                        steps={shown.steps
                          .slice(from, to)
                          .map((column) => column[line.index] ?? null)}
                        current={shown.current[line.index] ?? null}
                        comparison={shown.comparison?.[line.index] ?? null}
                        changing={shown.base[line.index] ?? null}
                        compares={last && shown.comparison !== null}
                        share={
                          !last || base === undefined
                            ? undefined
                            : statementShare(
                                shown.current[line.index] ?? null,
                                shown.current[base.index] ?? null,
                              )
                        }
                        compareName={compareName}
                        brand={brand}
                        short={short}
                      />
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          );
        }}
      />
    </div>
  );
}

function Row({
  id,
  line,
  meaning,
  lines,
  kind,
  width,
  withheld,
  open,
  toggle,
  steps,
  current,
  comparison,
  changing,
  compares,
  share,
  compareName,
  brand,
  short,
}: {
  id: string;
  line: LineView;
  /** What the line's metric is, where it has one this reader may see. */
  meaning: Meaning | undefined;
  lines: readonly LineView[];
  kind: "line" | "group" | "total" | "bottom" | "ratio" | "section";
  /** How many columns the table has, for a band across all of them. */
  width: number;
  /** The line, or one it sums, is withheld from this reader. */
  withheld: boolean;
  open: boolean;
  toggle: () => void;
  steps: (number | null)[];
  current: number | null;
  comparison: number | null;
  /** The value the change is worked out from: `current`, or its complete days'. */
  changing: number | null;
  compares: boolean;
  share: number | null | undefined;
  compareName: string;
  brand: NumberBrand;
  short: boolean;
}) {
  const ui = useUi();
  if (kind === "section")
    return (
      <tr id={`${id}-line-${String(line.index)}`} role="row" data-row="section">
        <th scope="rowgroup" role="rowheader" colSpan={width}>
          <span className="mb-pl-section">{line.name}</span>
        </th>
      </tr>
    );
  // A group without a metric shows its lines' sum in their format.
  const format =
    line.format ??
    line.children
      .map((child) => lines[child]?.format ?? null)
      .find((each) => each !== null) ??
    null;
  const ratio = kind === "ratio";
  const answer = ratio
    ? ratioChange(changing, comparison, line.lowerIsBetter)
    : statementChange(changing, comparison, line.effective);
  // A change that rounds to nothing at one decimal reads as flat, with no
  // arrow and no colour: "0.0" in red would claim a move it cannot show.
  const change =
    answer.change !== null && Math.abs(answer.change) < 0.0005
      ? 0
      : answer.change;
  const better = change === 0 ? null : answer.better;
  const name =
    line.ref === null ? (
      <span>{line.name}</span>
    ) : (
      <KindLink
        kind="metric"
        values={{ dataset: line.ref.dataset, name: line.ref.metric }}
        className="mb-pl-link"
        render={(content) => (
          <Link
            to="/catalog/metrics/$dataset/$metric"
            params={{
              dataset: line.ref?.dataset ?? "",
              metric: line.ref?.metric ?? "",
            }}
            title={meaning === undefined ? line.about : undefined}
            className="mb-pl-link"
          >
            {content}
          </Link>
        )}
      >
        <Explained
          meaning={meaning}
          // Without a page to open, the name is there to be read alone.
          alone={
            targetOf(ui, "metric", {
              dataset: line.ref.dataset,
              name: line.ref.metric,
            }).kind === "none"
          }
        >
          {line.name}
        </Explained>
      </KindLink>
    );
  return (
    <tr
      id={`${id}-line-${String(line.index)}`}
      role="row"
      data-row={kind}
      data-depth={line.depth}
    >
      <th scope="row" role="rowheader">
        <span className="mb-pl-label">
          {line.children.length > 0 ? (
            <button
              type="button"
              className="mb-pl-fold"
              aria-expanded={open}
              aria-controls={line.children
                .map((child) => `${id}-line-${String(child)}`)
                .join(" ")}
              aria-label={`${open ? "Fold" : "Unfold"} ${line.name}`}
              onClick={toggle}
            >
              <ChevronRight aria-hidden size={14} />
            </button>
          ) : (
            <span className="mb-pl-fold-space" aria-hidden />
          )}
          {name}
          {withheld && (
            <span
              className="badge"
              data-line-withheld
              data-mb-sealed=""
              title={line.ref === null ? GROUP_WITHHELD : LINE_WITHHELD}
            >
              Not visible to you
            </span>
          )}
        </span>
      </th>
      {steps.map((value, column) => (
        <td key={column} role="cell" data-step>
          <Amount value={value} format={format} brand={brand} short={short} />
        </td>
      ))}
      <td role="cell" data-total>
        <Amount value={current} format={format} brand={brand} short={short} />
      </td>
      {share !== undefined && (
        <td role="cell" data-share>
          {ratio ? null : share === null ? (
            <NoValue className="mb-pl-none" />
          ) : (
            percent(share, brand)
          )}
        </td>
      )}
      {compares && (
        <td
          role="cell"
          data-change
          data-verdict={better === null ? "flat" : better ? "better" : "worse"}
          title={
            comparison === null
              ? undefined
              : `${compareName}: ${formatValue(comparison, format, brand)}`
          }
        >
          {change === null ? (
            <span className="mb-pl-none" aria-label="No change">
              <span aria-hidden="true">-</span>
            </span>
          ) : (
            <>
              <span aria-hidden>
                {change > 0 ? "↑ " : change < 0 ? "↓ " : ""}
              </span>
              {ratio
                ? `${formatValue(Math.abs(change) * 100, "0.0", brand)} pp`
                : percent(Math.abs(change), brand)}
              <span className="mb-pl-sr">
                {change > 0 ? " up" : change < 0 ? " down" : ""}
                {ratio ? " points" : ""}
                {better === null ? "" : better ? ", better" : ", worse"}
              </span>
            </>
          )}
        </td>
      )}
    </tr>
  );
}
