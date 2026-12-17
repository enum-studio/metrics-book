import { z } from "zod";
import { WEEK_STARTS } from "../brand/load.js";
import type { QueryTransforms } from "../semantic/query-input.js";

/**
 * The options an anfra data app's SDK sends in a query's input beside its
 * filters. The api runs every query in UTC, in the project's week start and as
 * of now (the compile key depends on all three), so none of them is a setting
 * a caller chooses. A caller may send the value the api already uses, which
 * changes nothing, and gets a refusal for any other.
 */
export const queryOptionFields = {
  timezone: z
    .string()
    .max(64)
    .optional()
    .describe(
      "The time zone the SDK sends. Queries run in UTC: send UTC (or Etc/UTC) or leave it out; another zone is refused.",
    ),
  weekStartDay: z
    .enum(WEEK_STARTS)
    .optional()
    .describe(
      "The week start the SDK sends. Queries use the project's own week start: send that day or leave it out; another day is refused.",
    ),
  seeds: z
    .strictObject({ referenceTime: z.string().max(64).optional() })
    .optional()
    .describe(
      "The seeds the SDK sends back to replay a query. The api counts relative dates from today in UTC: leave seeds out; a reference time is refused.",
    ),
};

/** Names of UTC in the IANA database, which anfra treats as the same zone. */
const UTC_ZONES: ReadonlySet<string> = new Set([
  "UTC",
  "Etc/UTC",
  "Etc/UCT",
  "UCT",
  "Etc/Universal",
  "Universal",
  "Etc/Zulu",
  "Zulu",
]);

export interface OptionRefusal {
  readonly field: string;
  readonly value: string;
  readonly rule: string;
  readonly suggestion: string;
}

type Given = Partial<{
  [Key in keyof typeof queryOptionFields]: z.infer<
    (typeof queryOptionFields)[Key]
  >;
}> &
  QueryTransforms;

/**
 * The input without the SDK's options, or the first option that asks for
 * something the api does not do. The result is what the strict query shape
 * admits, so row rules, masking and the compile key see no option.
 */
export function governedInput(
  given: Given | undefined,
  weekStarts: string,
): { input: QueryTransforms | undefined } | { refusal: OptionRefusal } {
  if (given === undefined) return { input: undefined };
  const { timezone, weekStartDay, seeds, ...input } = given;
  if (timezone !== undefined && !UTC_ZONES.has(timezone))
    return {
      refusal: {
        field: "input.timezone",
        value: timezone,
        rule: "Queries run in UTC, and a caller does not change the zone.",
        suggestion:
          "Leave timezone out or send UTC. In an anfra app, set query.default.input.timezone to UTC.",
      },
    };
  if (weekStartDay !== undefined && weekStartDay !== weekStarts)
    return {
      refusal: {
        field: "input.weekStartDay",
        value: weekStartDay,
        rule: `Weeks start on the project's own day, ${weekStarts}.`,
        suggestion: `Send ${weekStarts} or leave weekStartDay out. In an anfra app, set query.default.input.weekStartDay to ${weekStarts}.`,
      },
    };
  if (seeds?.referenceTime !== undefined)
    return {
      refusal: {
        field: "input.seeds.referenceTime",
        value: seeds.referenceTime,
        rule: "The api counts relative dates from the day it runs the query, in UTC.",
        suggestion: "Leave seeds out of the input.",
      },
    };
  return { input };
}
