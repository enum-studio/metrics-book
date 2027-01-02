import type { CSSProperties, ReactNode } from "react";
import { BusyReads, useSays, useVacant, type Waits } from "../../shell/states";
import type { Page } from "../data";
import { frameHeight } from "./drawn-marks";
import { inputsOf } from "./types";
import "./skeleton.css";

/** What a waiting block looks like: the outline of what is coming. */
export type SkeletonShape =
  | "tiles"
  | "tile"
  | "table"
  | "trend"
  | "bars"
  | "bridge"
  | "map"
  | "pivot"
  | "statement"
  | "card"
  | "list"
  | "prose"
  | "block";

/** The most of each that a skeleton draws: past a screen's worth it says nothing more. */
const TILES_MOST = 12;
const COLUMNS_MOST = 8;
const ROWS_MOST = 10;

const SHAPES: Readonly<Record<string, SkeletonShape>> = {
  kpi_tiles: "tiles",
  table: "table",
  trend: "trend",
  drivers: "bars",
  bridge: "bridge",
  waterfall: "bridge",
  map: "map",
  pivot: "pivot",
  profit_and_loss: "statement",
  metric_card: "card",
  equation: "tiles",
  metric_list: "list",
  metrics: "list",
  glossary: "list",
  areas: "list",
  naming: "list",
  alerts: "list",
  records: "list",
  prose: "prose",
  notice: "prose",
  statement: "prose",
};
/** The shape a block's name takes; a drawing of the project's own is anything. */
export const shapeOf = (block: unknown): SkeletonShape =>
  typeof block === "string" && Object.hasOwn(SHAPES, block)
    ? (SHAPES[block] ?? "block")
    : "block";

const lengthOf = (value: unknown) => (Array.isArray(value) ? value.length : 0);
const within = (count: number, least: number, most: number) =>
  Math.min(most, Math.max(least, count));

/** How many parts the block's own inputs say are coming, where they say it. */
function partsOf(
  shape: SkeletonShape,
  inputs: Readonly<Record<string, unknown>>,
): { columns: number; rows: number } {
  const size =
    typeof inputs.page_size === "number" ? inputs.page_size : ROWS_MOST;
  switch (shape) {
    case "tiles":
      return {
        columns: within(
          lengthOf(inputs.metrics) + lengthOf(inputs.live),
          1,
          TILES_MOST,
        ),
        rows: 1,
      };
    case "table":
      return {
        // The name of a row, then its columns.
        columns: within(1 + lengthOf(inputs.columns), 3, COLUMNS_MOST),
        rows: within(size, 1, ROWS_MOST),
      };
    case "pivot":
      return { columns: COLUMNS_MOST, rows: 8 };
    case "statement":
      return {
        columns: 2,
        rows: within(lengthOf(inputs.lines), 4, 2 * ROWS_MOST),
      };
    case "bars":
      return { columns: 2, rows: 5 };
    case "bridge":
      return { columns: 7, rows: 1 };
    case "list":
      return { columns: 1, rows: 5 };
    case "prose":
      return { columns: 1, rows: 3 };
    default:
      return { columns: 1, rows: 3 };
  }
}

/** A drawing stands in a frame of this height; any other block in its own. */
const heightOf = (inputs: Readonly<Record<string, unknown>>) =>
  inputs.draw === undefined && inputs.height === undefined
    ? undefined
    : frameHeight(inputs.height);

const times = (count: number, draw: (at: number) => ReactNode) =>
  Array.from({ length: count }, (_, at) => draw(at));

/** One shimmering part, the kit's own loading shape. */
const Bone = ({ as }: { as: string }) => (
  <span className={`mb-loading bone bone-${as}`} />
);

const TileBones = () => (
  <>
    <Bone as="label" />
    <Bone as="value" />
    <Bone as="change" />
  </>
);

function Bones({
  shape,
  columns,
  rows,
}: {
  shape: SkeletonShape;
  columns: number;
  rows: number;
}) {
  switch (shape) {
    case "tiles":
      return (
        <div className="mb-kpi-row">
          {times(columns, (at) => (
            <div key={at} className="mb-kpi">
              <TileBones />
            </div>
          ))}
        </div>
      );
    case "tile":
      return <TileBones />;
    case "table":
    case "pivot":
    case "statement":
      return (
        <div
          className="skeleton-grid"
          style={{ "--columns": columns } as CSSProperties}
        >
          {times(rows + 1, (row) => (
            <div key={row} className="skeleton-row">
              {times(columns, (at) => (
                <Bone key={at} as="cell" />
              ))}
            </div>
          ))}
        </div>
      );
    case "trend":
      return (
        <>
          <Bone as="line" />
          <div className="skeleton-axis">
            {times(5, (at) => (
              <Bone key={at} as="tick" />
            ))}
          </div>
        </>
      );
    case "bars":
      return times(rows, (at) => (
        <div key={at} className="skeleton-bar">
          <Bone as="name" />
          <Bone as="bar" />
        </div>
      ));
    case "bridge":
      return times(columns, (at) => <Bone key={at} as="step" />);
    case "map":
      return <Bone as="map" />;
    case "card":
      return (
        <>
          <Bone as="title" />
          <Bone as="value" />
          <Bone as="text" />
          <Bone as="text" />
        </>
      );
    case "list":
      return times(rows, (at) => (
        <div key={at} className="skeleton-item">
          <Bone as="name" />
          <Bone as="text" />
        </div>
      ));
    case "prose":
      return times(rows, (at) => <Bone key={at} as="text" />);
    case "block":
      return (
        <>
          <Bone as="title" />
          <Bone as="fill" />
        </>
      );
  }
}

/**
 * The outline of a block while it waits, in the size the block will have, so
 * nothing moves when its numbers arrive. To the page, an export and a screen
 * reader it is the loading line it replaces (shell/states.tsx): `data-loading`,
 * a status that says what is loading, and nothing drawn yet.
 *
 * `inputs` are the block's own, for how many tiles, columns and rows are
 * coming. `waits` are its reads: one that waits for a limit says so here.
 */
export function BlockSkeleton({
  what,
  shape,
  inputs = {},
  rows,
  height,
  waits,
}: {
  what: string;
  shape: SkeletonShape;
  inputs?: Readonly<Record<string, unknown>>;
  /** How many rows or lines, where the caller knows better than the inputs. */
  rows?: number;
  /** The block's height in pixels, or "fill" for that of the box around it. */
  height?: number | "fill";
  waits?: Waits;
}) {
  useVacant();
  useSays("waiting");
  const parts = partsOf(shape, inputs);
  return (
    <div
      data-loading
      data-skeleton={shape}
      role="status"
      className="block-skeleton"
      style={{
        blockSize: height === "fill" ? "100%" : (height ?? heightOf(inputs)),
      }}
    >
      <span className="sr-only">Loading {what}</span>
      <div aria-hidden="true" className="skeleton-bones">
        <Bones
          shape={shape}
          columns={parts.columns}
          rows={rows ?? parts.rows}
        />
      </div>
      {waits !== undefined && <BusyReads waits={waits} />}
    </div>
  );
}

/** How many of a page's blocks stand in for it: about the first screen. */
const BLOCKS_MOST = 4;
const UNKNOWN_PAGE: readonly (readonly [string, unknown])[] = [
  ["kpi_tiles", { metrics: [1, 2, 3, 4] }],
  ["trend", {}],
  ["table", {}],
];

/**
 * A whole page that waits: its first blocks once its file is known, and before
 * that the form most pages have. A guide is text.
 */
export function PageSkeleton({
  page,
  guide = false,
}: {
  page?: Page | undefined;
  guide?: boolean;
}) {
  useVacant();
  useSays("waiting");
  const named =
    page?.sections.flatMap((section) =>
      section.blocks.flatMap((block) => Object.entries<unknown>(block)),
    ) ?? [];
  const blocks =
    named.length > 0
      ? named.slice(0, BLOCKS_MOST)
      : guide
        ? [["prose", {}] as const]
        : UNKNOWN_PAGE;
  return (
    <div
      data-loading
      data-skeleton="page"
      role="status"
      className="page-skeleton"
    >
      <span className="sr-only">Loading the page</span>
      <div aria-hidden="true" className="page-skeleton-blocks">
        {page === undefined && (
          <div className="block-skeleton" data-skeleton="heading">
            <Bone as="title" />
          </div>
        )}
        {blocks.map(([name, given], at) => {
          const shape = shapeOf(name);
          const inputs = inputsOf(given);
          const parts = partsOf(shape, inputs);
          return (
            <div
              key={at}
              className="block-skeleton"
              data-skeleton={shape}
              style={{ blockSize: heightOf(inputs) }}
            >
              <div className="skeleton-bones">
                <Bones shape={shape} {...parts} />
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
