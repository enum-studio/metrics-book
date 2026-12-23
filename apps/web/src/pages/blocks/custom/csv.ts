import type { PageFilters } from "../../filters";
import { forbidden } from "../../../reports/host";
import { csvText, statementCsv, tileCsv, trendCsv } from "../csv";

/** A block's file: one an address already holds, or one written from its rows. */
export type BlockFile = { href: string } | { text: string };

/** A drawn block's file, from the answer its script draws; null where it has none. */
export function drawnCsv(
  block: unknown,
  data: unknown,
  { whole, days }: Pick<PageFilters, "whole" | "days"> = {},
): BlockFile | null {
  const completeTo = whole?.end;
  // Each case reads what `customDataQuery` gave the script for that block,
  // which is what the block's own file is written from.
  switch (block) {
    case "map":
      return held((data as readonly unknown[])[0]);
    case "pivot": {
      // With several metrics only the script knows which one it shows.
      const [only, ...others] = data as readonly {
        parts: { cells?: unknown };
      }[];
      return others.length === 0 ? held(only?.parts.cells) : null;
    }
    case "trend":
      return {
        text: trendCsv(data as Parameters<typeof trendCsv>[0], completeTo),
      };
    case "kpi_tiles":
      return {
        text: tileCsv(
          data as Parameters<typeof tileCsv>[0],
          // A tile whose source is behind ends on a day of its own.
          days?.late === undefined ? completeTo : undefined,
        ),
      };
    case "profit_and_loss":
      return {
        text: statementCsv(
          data as Parameters<typeof statementCsv>[0],
          completeTo,
        ),
      };
    default:
      return null;
  }
}

function held(answer: unknown): BlockFile | null {
  const csv = (answer as { csv?: unknown } | undefined)?.csv;
  return typeof csv === "string" ? { href: csv } : null;
}

const MAX_CELLS = 1_000_000;
const MAX_CHARACTERS = 50_000_000;

const scalar = (value: unknown) =>
  value === null || ["string", "number", "boolean"].includes(typeof value);

/** The rows a custom block's script hands over as `mb.csv`, written by the host. */
export function scriptCsv(request: unknown): string {
  const rows =
    Array.isArray(request) &&
    request.every((row) => Array.isArray(row) && row.every(scalar))
      ? (request as unknown[][])
      : null;
  const cells = rows?.flat();
  if (
    cells === undefined ||
    cells.length > MAX_CELLS ||
    cells.reduce<number>((total, value) => total + String(value).length, 0) >
      MAX_CHARACTERS
  )
    // The SDK hands a script the message of this error alone.
    throw forbidden(
      "mb.csv takes up to a million cells and 50 million characters: an array of rows, the first the headings, each cell text, a number, true, false or null",
    );
  return csvText(rows ?? []);
}
