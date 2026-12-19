import {
  formatValue,
  sentence,
  valueName,
  type NumberBrand,
  type ValueNames,
} from "@metrics-book/charts";
import { z } from "zod";
import { alertMaxMessages } from "../access/page-catalog.js";
import { WEEK_STARTS } from "../brand/load.js";

const alertGroup = z.record(
  z.string(),
  z.union([z.string(), z.boolean(), z.null()]),
);
export const alertGroups = z.array(alertGroup);
type Group = z.infer<typeof alertGroup>;
/**
 * One evaluation of an alert for one person, as `alert_message_queue` stores
 * it: what a message is rendered from and what a later check compares with.
 * The database refuses any other shape.
 */
export const alertMessageState = z.strictObject({
  metric: z.string(),
  severity: z.enum(["critical", "warning", "info"]),
  format: z.string().nullable(),
  withheld: z.boolean(),
  /** All values over the limit; `over` lists the first of them, ranked. */
  over_count: z.number().int().nonnegative(),
  over: z.array(
    z.strictObject({
      group: alertGroup,
      value: z.string(),
      change: z.string().nullable(),
    }),
  ),
  unmasked_tags: z.array(z.string()),
  catalog_sync_id: z.string(),
  semantic_source_digest: z.string(),
  personal_rule_id: z.string().nullable(),
  team_rule_id: z.string().nullable(),
  rule_revision: z.string().nullable(),
  /** The alert's limit, which the database counts before each send; its weeks start as the project's. */
  message_limit: alertMaxMessages
    .extend({ week_starts: z.enum(WEEK_STARTS) })
    .nullable()
    .optional(),
});
export type AlertMessageState = z.infer<typeof alertMessageState>;

type PlainText = { type: "plain_text"; text: string; emoji: false };
type Block =
  | { type: "header"; text: PlainText }
  | { type: "context"; elements: PlainText[] }
  | { type: "section"; fields: PlainText[] }
  | { type: "section"; text: PlainText };
export type SlackPayload = { message: Block[] | null; reply: Block[] | null };
export type EmailPayload = { subject: string; text: string; html: string };

/** How many values a message lists at most. */
const LISTED = 20;
const PER_SECTION = 5;
/** How long a name may be; a header holds 150 characters. */
const NAME = 120;
const HEADER = 150;
const EMAIL_TEXT = 8000;
const EMAIL_HTML = 12_000;
/**
 * The database refuses a payload over 24000 bytes, and the notification lane
 * a request over 32768 once it is ASCII-escaped JSON. A payload whose
 * ASCII-escaped form fits the first leaves the lane room for the address, the
 * link and the request's own keys.
 */
const PAYLOAD = 24_000;

/**
 * The bytes a value takes as ASCII-escaped JSON with a space after each colon
 * and comma, as the lane writes it. The database's jsonb text is never longer.
 */
export function jsonBytes(value: unknown): number {
  if (Array.isArray(value))
    return value.reduce<number>(
      (sum, each, index) => sum + jsonBytes(each) + (index > 0 ? 2 : 0),
      2,
    );
  if (typeof value === "object" && value !== null)
    return Object.entries(value).reduce(
      (sum, [key, each], index) =>
        sum + jsonBytes(key) + 2 + jsonBytes(each) + (index > 0 ? 2 : 0),
      2,
    );
  const text = JSON.stringify(value);
  // One escape, such as \u00e5, for each UTF-16 unit outside ASCII.
  return text.length + 5 * (text.match(/[^\0-\x7f]/g)?.length ?? 0);
}

/**
 * One line of text from data: control characters and line breaks become a
 * space, nothing reads as blank, and a cut never splits a character.
 */
function line(value: string | null, limit: number): string {
  const text = (value ?? "").replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ").trim();
  if (text === "") return "(blank)";
  if (text.length <= limit) return text;
  const kept = text.slice(0, limit - 1);
  return `${kept.replace(/[\ud800-\udbff]$/, "")}…`;
}

/** A period's first day as the inbox writes it, such as 16 Nov 2026. */
const dayName = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  year: "numeric",
  timeZone: "UTC",
});

const plain = (text: string): PlainText => ({
  type: "plain_text",
  text,
  emoji: false,
});

const escaped = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

/** A group's identity, whatever order its fields are stored in. */
const groupKey = (group: Group) =>
  JSON.stringify(
    Object.entries(group).sort(([left], [right]) => (left < right ? -1 : 1)),
  );

/**
 * The payload of one approved alert message. It holds no address, and text
 * from data stands only in `plain_text` objects, in an email's plain text or
 * entity-escaped in its html, so nothing in it can become a link, a mention
 * or formatting. Every number is the evaluation's own, through the metric's
 * format. `told` holds the groups earlier messages of the period carried,
 * whether or not they arrived. With nothing over the limit beside those there
 * is nothing to say, and the answer is null. Otherwise the new values come
 * first, because a message lists twenty at most.
 */
export function renderAlertMessage({
  channel,
  kind,
  state,
  told,
  label,
  period,
  valueNames,
  brand,
}: {
  channel: "slack" | "email";
  kind: "fired" | "changed";
  state: AlertMessageState;
  told: readonly Group[];
  /** The alert's label, or its name. */
  label: string;
  /** The period's first day, as YYYY-MM-DD. */
  period: string;
  valueNames: ValueNames;
  brand: NumberBrand;
}): SlackPayload | EmailPayload | null {
  const known = new Set(told.map(groupKey));
  const gained = state.over.filter(({ group }) => !known.has(groupKey(group)));
  if ((kind === "changed" || told.length > 0) && gained.length === 0)
    return null;
  const reply = channel === "slack" && kind === "changed";
  const total = reply ? gained.length : state.over_count;
  const again = state.over.filter(({ group }) => known.has(groupKey(group)));
  const values = (reply ? gained : [...gained, ...again])
    .slice(0, LISTED)
    .map(({ group, value, change }) => ({
      name: line(
        Object.entries(group)
          .map(([field, member]) =>
            member === null || member === ""
              ? "(blank)"
              : valueName(String(member), field, valueNames),
          )
          // A rule without a breakdown has one value and no group to name.
          .join(", ") || "Value",
        NAME,
      ),
      // With the change that fired, written as the inbox writes it.
      number: line(
        `${formatValue(value, state.format, brand)}${
          change === null
            ? ""
            : ` (${Number(change) > 0 ? "+" : ""}${formatValue(change, "0.00%", brand)})`
        }`,
        NAME,
      ),
    }));
  const title = line(label, HEADER);
  const day = dayName.format(new Date(`${period}T00:00:00Z`));
  const about = [
    // The metric as the inbox names it: its own name, without the dataset's.
    line(sentence(state.metric.split(".").slice(1).join(".")), NAME),
    day,
    `${String(state.over_count)} over the limit (${state.severity})`,
  ];
  const more = (listed: number) =>
    total > listed ? `and ${String(total - listed)} more over the limit.` : "";

  const slack = (listed: number): SlackPayload => {
    const shown = values.slice(0, listed);
    const sections: Block[] = [];
    for (let at = 0; at < shown.length; at += PER_SECTION)
      sections.push({
        type: "section",
        fields: shown
          .slice(at, at + PER_SECTION)
          .flatMap(({ name, number }) => [plain(name), plain(number)]),
      });
    if (more(listed) !== "")
      sections.push({ type: "section", text: plain(more(listed)) });
    return reply
      ? {
          message: null,
          reply: [
            { type: "context", elements: [plain("New over the limit")] },
            ...sections,
          ],
        }
      : {
          message: [
            { type: "header", text: plain(title) },
            { type: "context", elements: about.map(plain) },
            ...sections,
          ],
          reply: null,
        };
  };
  const email = (listed: number): EmailPayload => {
    const shown = values.slice(0, listed);
    const rest = more(listed);
    return {
      subject: `${title}: ${day}`,
      text: [
        title,
        about.join(" | "),
        "",
        ...shown.map(({ name, number }) => `${name}: ${number}`),
        ...(rest === "" ? [] : [rest]),
      ].join("\n"),
      html: [
        `<p><strong>${escaped(title)}</strong></p>`,
        `<p>${escaped(about.join(" | "))}</p>`,
        "<table><tbody>",
        ...shown.map(
          ({ name, number }) =>
            `<tr><td>${escaped(name)}</td><td>${escaped(number)}</td></tr>`,
        ),
        "</tbody></table>",
        ...(rest === "" ? [] : [`<p>${rest}</p>`]),
      ].join(""),
    };
  };
  const fits = (payload: SlackPayload | EmailPayload) =>
    jsonBytes(payload) <= PAYLOAD &&
    (!("html" in payload) ||
      (payload.text.length <= EMAIL_TEXT && payload.html.length <= EMAIL_HTML));
  const render = channel === "slack" ? slack : email;
  let listed = values.length;
  while (listed > 0 && !fits(render(listed))) listed--;
  return render(listed);
}
