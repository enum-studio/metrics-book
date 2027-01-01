import {
  formatValue,
  numberFormat,
  valueTone,
  type NumberBrand,
  type ValueTone,
} from "@metrics-book/charts";
import {
  BREAKDOWN_SHOWN,
  breakdownCategories,
  breakdownColours,
  breakdownForm,
  pivotHeading,
  tileBreakdown,
} from "@metrics-book/charts/page-queries";
import { useQueries } from "@tanstack/react-query";
import { Plus, X } from "lucide-react";
import { createContext, type CSSProperties } from "react";
import { usePageMetricDescriptors, type PageViewer } from "../../viewer";
import { BlockFailure } from "../state";
import { metricRefs, type BlockProps } from "../types";
import { breakdownRead } from "./data";
import { usePageLabelOf } from "../../value-label";
import { usePageNameOf, usePageValueNames } from "../../value-names";
import "./breakdown.css";
import { BlockSkeleton } from "../skeleton";

/**
 * Whether a section's tiles show their breakdowns. The section draws one
 * toggle for all of them; undefined where no section does, such as a block in
 * a person's space, so the block draws its own.
 */
export const SectionBreakdowns = createContext<boolean | undefined>(undefined);

/** The one button that unfolds every breakdown of a section, and folds them again. Its words say the state, so it carries no expanded state beside them. */
export function BreakdownToggle({
  shown,
  of,
  toggle,
}: {
  shown: boolean;
  /** The section's title, read out where a page has several of these. */
  of?: string;
  toggle: () => void;
}) {
  const Icon = shown ? X : Plus;
  return (
    <button
      type="button"
      data-breakdown-toggle
      data-shown={shown ? "" : undefined}
      className={shown ? "mb-button primary" : "mb-button"}
      onClick={toggle}
    >
      <Icon size={14} aria-hidden="true" />
      {shown ? "Hide breakdowns" : "Show breakdowns"}
      {of !== undefined && <span className="sr-only">{` for ${of}`}</span>}
    </button>
  );
}

/** One category of a tile's breakdown, in the place and colour it has on every tile of the block. */
export type Part = {
  category: string;
  value: number | null;
  /** Its colour's place in the palette's categorical list. */
  colour: number;
  /** What the category means where it is a state: its colour then, whatever its place. */
  tone?: ValueTone | undefined;
};

export type TileBreakdownState =
  | { state: "loading" }
  | { state: "failed"; error: unknown }
  | { state: "unsplit"; by: string }
  | { state: "cut"; by: string }
  | { state: "parts"; by: string; parts: Part[] };

/**
 * Every tile's breakdown, by the tile's place in the block; undefined for a
 * tile that names none. Nothing is read until the breakdowns are shown, and
 * what was read stays while the reader folds them.
 */
export function useTileBreakdowns(
  props: BlockProps,
  viewer: PageViewer | null | undefined,
  shown: boolean,
): (TileBreakdownState | undefined)[] {
  const { inputs, filters, parameter } = props;
  const descriptors = usePageMetricDescriptors(viewer);
  const names = usePageValueNames();
  const refs = metricRefs(inputs.metrics);
  const declared = refs.map((_, index) => tileBreakdown(inputs, index));
  const reads = new Map<string, { dataset: string; by: string }>();
  for (const [index, ref] of refs.entries()) {
    const by = declared[index]?.by;
    if (by !== undefined)
      reads.set(`${ref.dataset} ${by}`, { dataset: ref.dataset, by });
  }
  const keys = [...reads.keys()];
  const answers = useQueries({
    queries: [...reads.values()].map((read) => ({
      ...breakdownRead(inputs, read, filters, parameter, viewer, descriptors),
      enabled: shown && viewer != null,
    })),
  });
  const categories = new Map<string, string[]>();
  // A tile over a dataset with row rules comes without the order: the tiles
  // beside it say it, so a category has one place and colour on all of them.
  const orderOf = (by: string) =>
    declared.find((each) => each?.by === by && each.order.length > 0)?.order ??
    [];
  const categoriesOf = (by: string) => {
    let found = categories.get(by);
    if (found === undefined) {
      // Every tile split by this dimension, whatever its dataset, so a
      // category keeps its place and colour from tile to tile.
      const tiles = keys.flatMap((key, at) =>
        reads.get(key)?.by === by
          ? [...(answers[at]?.data?.values() ?? [])]
          : [],
      );
      const ranked = refs
        .map((ref, index) =>
          declared[index]?.by === by
            ? answers[keys.indexOf(`${ref.dataset} ${by}`)]?.data?.get(index)
            : undefined,
        )
        .find((tile) => tile?.splits);
      found = breakdownCategories(
        [...new Set(tiles.flatMap(({ values }) => [...values.keys()]))],
        orderOf(by),
        // The first tile on the page that the dimension splits ranks them.
        (category) => ranked?.values.get(category) ?? 0,
      );
      categories.set(by, found);
    }
    return found;
  };
  return refs.map((ref, index): TileBreakdownState | undefined => {
    const breakdown = declared[index];
    if (breakdown == null) return undefined;
    const answer = answers[keys.indexOf(`${ref.dataset} ${breakdown.by}`)];
    if (answer?.error != null) return { state: "failed", error: answer.error };
    if (answer?.data === undefined) return { state: "loading" };
    const tile = answer.data.get(index);
    const by = breakdown.by;
    if (tile?.splits === false) return { state: "unsplit", by };
    if (tile?.cut) return { state: "cut", by };
    const all = categoriesOf(by);
    const colours = breakdownColours(all, orderOf(by));
    return {
      state: "parts",
      by,
      // A category another tile has and this one lacks keeps its row, so the
      // tiles' rows line up and a missing number reads as missing.
      parts: all.map((category) => ({
        category,
        value: tile?.values.get(category) ?? null,
        colour: colours.get(category) ?? BREAKDOWN_SHOWN,
        tone: valueTone(category, by, names),
      })),
    };
  });
}

/** A palette.css written before the tones existed has the palette's own colours. */
const TONE_FILL = {
  bad: "var(--mb-tone-bad, var(--mb-worse))",
  watch: "var(--mb-tone-watch, var(--mb-cat-4))",
  fine: "var(--mb-tone-fine, var(--mb-better))",
};
const colourOf = ({ colour, tone }: Part) =>
  tone !== undefined
    ? TONE_FILL[tone]
    : colour < BREAKDOWN_SHOWN
      ? `var(--mb-cat-${String(colour + 1)})`
      : "var(--mb-ink-muted)";

const sum = (parts: readonly Part[]) =>
  parts.reduce((total, part) => total + (part.value ?? 0), 0);

/**
 * A tile's number by category, in the form its metric asks for
 * (`breakdownForm`): one bar with each part's share, a meter to 100%, or dots
 * on one line.
 */
export function TileBreakdown({
  breakdown,
  shown,
  label,
  total,
  tags,
  format,
  brand,
}: {
  breakdown: TileBreakdownState;
  shown: boolean;
  /** The tile's own label, which names the list to a screen reader. */
  label: string;
  /** The tile's value over the period: what the parts add up to, when they do. */
  total: number | null;
  tags: readonly string[];
  format: string | null;
  brand: NumberBrand;
}) {
  return (
    <div data-kpi-breakdown data-open={shown ? "" : undefined} inert={!shown}>
      <div className="kpi-breakdown">
        {breakdown.state === "loading" ? (
          shown && <BlockSkeleton what="the breakdown" shape="bars" rows={3} />
        ) : breakdown.state === "failed" ? (
          <BlockFailure error={breakdown.error} />
        ) : breakdown.state === "unsplit" ? (
          <p className="text-meta text-ink-secondary">
            {`This number is not split by ${pivotHeading(breakdown.by).toLowerCase()}.`}
          </p>
        ) : breakdown.state === "cut" ? (
          <p className="text-meta text-ink-secondary">
            {`There are too many values of ${pivotHeading(breakdown.by).toLowerCase()} to show here.`}
          </p>
        ) : (
          <Parts
            parts={breakdown.parts}
            field={breakdown.by}
            label={`${label} by ${pivotHeading(breakdown.by).toLowerCase()}`}
            total={total}
            tags={tags}
            format={format}
            brand={brand}
          />
        )}
      </div>
    </div>
  );
}

function Parts({
  parts,
  field,
  label,
  total,
  tags,
  format,
  brand,
}: {
  parts: readonly Part[];
  /** The dimension the parts are values of. */
  field: string;
  label: string;
  total: number | null;
  tags: readonly string[];
  format: string | null;
  brand: NumberBrand;
}) {
  const values = parts.map((part) => part.value);
  const nameOf = usePageNameOf();
  const labelOf = usePageLabelOf();
  if (values.every((value) => value === null))
    return (
      <p className="text-meta text-ink-secondary">No values in this period.</p>
    );
  const form = breakdownForm(tags, values, total);
  const rows = parts.slice(0, BREAKDOWN_SHOWN);
  const rest = parts.slice(BREAKDOWN_SHOWN);
  const whole = sum(parts);
  const percent = numberFormat(brand.locale, {
    style: "percent",
    maximumFractionDigits: 0,
  });
  const numbers = rows.flatMap(({ value }) => (value === null ? [] : [value]));
  // A meter runs past 100%, so a value over it still fits beside the mark.
  const top =
    form === "meter" ? Math.max(1.1, ...numbers) : Math.max(0, ...numbers);
  const bottom = Math.min(0, ...numbers);
  const along = (value: number) =>
    top === bottom ? 0 : (value - bottom) / (top - bottom);
  return (
    <>
      {form === "stack" && (
        <div className="kpi-parts-bar" aria-hidden="true">
          {rows.map((part) => (
            <span
              key={part.category}
              title={nameOf(part.category, field)}
              style={{
                flexGrow: part.value ?? 0,
                background: colourOf(part),
              }}
            />
          ))}
          {rest.length > 0 && (
            <span
              style={{ flexGrow: sum(rest), background: "var(--mb-ink-muted)" }}
            />
          )}
        </div>
      )}
      <ul className="kpi-parts" data-form={form} aria-label={label}>
        {rows.map((part) => (
          <li key={part.category}>
            <span
              className="kpi-part-swatch"
              style={{ background: colourOf(part) }}
              aria-hidden="true"
            />
            <span
              className="kpi-part-name"
              title={nameOf(part.category, field)}
            >
              {labelOf(part.category, field, { alone: true, marked: true })}
            </span>
            {form !== "stack" && (
              <span
                className="kpi-part-rail"
                aria-hidden="true"
                style={
                  {
                    "--part-colour": colourOf(part),
                    ...(part.value !== null && {
                      "--part-at": along(part.value),
                    }),
                    ...(form === "meter" && { "--part-full": along(1) }),
                  } as CSSProperties
                }
                data-empty={part.value === null ? "" : undefined}
              />
            )}
            <span className="kpi-part-value">
              {part.value === null ? (
                <>
                  <span aria-hidden="true">-</span>
                  <span className="sr-only">No value</span>
                </>
              ) : (
                formatValue(part.value, format, brand)
              )}
              {form === "stack" && part.value !== null && (
                <span className="kpi-part-share">
                  {` · ${percent.format(part.value / whole)}`}
                </span>
              )}
            </span>
          </li>
        ))}
        {rest.length > 0 && (
          <li data-rest>
            <span
              className="kpi-part-swatch"
              style={{ background: "var(--mb-ink-muted)" }}
              aria-hidden="true"
            />
            <span className="kpi-part-name">{`${String(rest.length)} more`}</span>
            {form === "stack" && (
              <span className="kpi-part-value">
                {formatValue(sum(rest), format, brand)}
                <span className="kpi-part-share">
                  {` · ${percent.format(sum(rest) / whole)}`}
                </span>
              </span>
            )}
          </li>
        )}
      </ul>
    </>
  );
}
