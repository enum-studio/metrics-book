import { z } from "zod";
import { fieldWords } from "./action-words.js";
import { RECORD_CODES } from "./codes.js";
import { ServiceError } from "./service-error.js";

type RecordRefusalCode = (typeof RECORD_CODES)[number];

const STATUS: Record<RecordRefusalCode, 400 | 403 | 404 | 409> = {
  "records.field_unknown": 400,
  "records.field_required": 400,
  "records.field_type": 400,
  "records.field_too_long": 400,
  "records.field_out_of_range": 400,
  "records.field_scale": 400,
  "records.choice_unknown": 400,
  "records.choice_count": 400,
  "records.choice_repeated": 400,
  "records.person_unknown": 400,
  "records.type_retired": 409,
  "records.type_unknown": 404,
  "records.target_invalid": 400,
  "records.record_unknown": 404,
  "records.edit_own": 403,
  "records.edit_none": 403,
  "records.follow_up_action_required": 403,
  "records.period_taken": 409,
  "records.split_and_total": 409,
  "records.split_conflict": 409,
  "records.split_value_case": 409,
  "records.period_overlaps": 409,
  "records.period_closed": 409,
  "records.period_closed_has_target": 409,
  "records.days_incomplete": 409,
  "records.replace_uncovered": 409,
};

const SUGGESTION: Record<RecordRefusalCode, string> = {
  "records.split_value_case": "Use the spelling of the existing split value.",
  "records.split_and_total":
    "Hide the existing total or split records before changing the budget level.",
  "records.split_conflict":
    "Use the existing split dimension, or hide its records before changing dimension.",
  "records.field_unknown": "Send only the fields the record type declares.",
  "records.field_required": "Send a value for every required field.",
  "records.field_type": "Send the value as the field's declared type.",
  "records.field_too_long": "Shorten the text to the field's maximum.",
  "records.field_out_of_range": "Send a number within the field's limits.",
  "records.field_scale":
    "Send a number with no more decimals than the field declares.",
  "records.choice_unknown": "Send one of the field's options.",
  "records.choice_count": "Send as many choices as the field takes.",
  "records.choice_repeated": "Send each choice once.",
  "records.person_unknown": "Send the id of a person who can sign in.",
  "records.type_retired":
    "Write to a record type the project declares; this one was removed.",
  "records.type_unknown": "Write to a record type the project declares.",
  "records.target_invalid":
    "Attach the record the way its type declares: an entity key, or a metric and a date.",
  "records.record_unknown": "List the type's records and use an id it returns.",
  "records.edit_own": "Ask the record's author to change it.",
  "records.edit_none": "Write a new record instead.",
  "records.follow_up_action_required":
    "Open the follow-up in Inbox and submit an explanation.",
  "records.period_taken":
    "Edit the record that holds this period, whose id is the value, instead of adding one.",
  "records.period_overlaps":
    "Use the grain of the record that holds the overlapping period, whose id is the value, or send replace: true with periods that cover it whole.",
  "records.period_closed":
    "Fill a closed period that has no target with backfill: true (mb budgets set --backfill). A closed target that exists changes only in a pull request that names the metric in expected_changes.",
  "records.period_closed_has_target":
    "Leave that closed period out: a closed target does not change. Backfill the periods that have none, or change this one in a pull request that names the metric in expected_changes.",
  "records.days_incomplete":
    "Send a value for every day of the month in one write; a day with no target to reach takes 0.",
  "records.replace_uncovered":
    "Send periods that cover the replaced record's whole period, or split it into months first.",
};

/** What record_refuse says of a refusal, as DETAIL. */
export const refusalDetail = z.strictObject({
  code: z.enum(RECORD_CODES),
  field: z.string().nullable(),
  value: z.json(),
  rule: z.string(),
  suggestion: z.string().optional(),
});

/** How many letters lie between two names, to offer the nearest one. */
export function editDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++)
      current[j] = Math.min(
        (previous[j] ?? 0) + 1,
        (current[j - 1] ?? 0) + 1,
        (previous[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    previous = current;
  }
  return previous[b.length] ?? 0;
}

/** The refusal of a field or a record, in the words every door gives. */
export function recordRefusal(
  type: string,
  detail: z.infer<typeof refusalDetail>,
  nearest: string | null = null,
  /** The sentence for a person, where one is made for it (action-words.ts). */
  message?: string,
): never {
  throw new ServiceError(
    STATUS[detail.code],
    detail.code,
    message ??
      `${detail.field === null ? type : fieldWords(detail.field)}: ${detail.rule}`,
    undefined,
    {
      field: detail.field ?? undefined,
      value:
        detail.value === null
          ? undefined
          : typeof detail.value === "object"
            ? JSON.stringify(detail.value)
            : detail.value,
      rule: detail.rule,
      suggestion:
        nearest === null
          ? (detail.suggestion ?? SUGGESTION[detail.code])
          : `Send "${nearest}", the nearest option.`,
    },
  );
}
