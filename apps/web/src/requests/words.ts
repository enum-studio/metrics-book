import { spelled } from "../reports/unseen";
import { dayHeading } from "../shell/dates";
import type { AssistantRequest } from "./data";

type AskedBy = AssistantRequest["asked_by"];

/** Its name, where any mark that is still in it is written out. */
export const nameOf = ({ name }: AskedBy) => spelled(name);

/** Who vouches for the name: the host that serves its registration, or nobody. */
export const vouched = ({ kind, host, not_checked }: AskedBy) =>
  kind === "cli"
    ? "command line"
    : (host ?? (not_checked ? "name not checked" : null));

const clock = (value: string) =>
  new Intl.DateTimeFormat("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(value));
/** "tomorrow", "today" or the day, by the reader's own clock. */
function day(value: string, now: Date) {
  const next = new Date(now);
  next.setDate(next.getDate() + 1);
  return dayHeading(value, next) === "Today"
    ? "tomorrow"
    : dayHeading(value, now).replace(/^[TY]/u, (first) => first.toLowerCase());
}
/** "14:02 tomorrow". */
export const untilWords = (value: string, now = new Date()) =>
  `${clock(value)} ${day(value, now)}`;
/** "Tomorrow 14:02", as a due stands in a list. */
export const dueWords = (value: string, now = new Date()) =>
  `${day(value, now).replace(/^[ty]/u, (first) => first.toUpperCase())} ${clock(value)}`;

/** "Total" is "total" inside a sentence, and "VAT" stays. */
export const inside = (words: string) =>
  /^\p{Lu}\p{Lu}/u.test(words)
    ? words
    : words.charAt(0).toLowerCase() + words.slice(1);

/** What changed since it was asked for, in one sentence, or undefined where nothing did. */
export function changedWords(
  {
    changed,
    action_changed,
  }: Pick<NonNullable<AssistantRequest["shown"]>, "changed" | "action_changed">,
  asker: string,
): string | undefined {
  const after = `changed after ${asker} asked. Check it before you answer.`;
  if (action_changed) return `What this does ${after}`;
  const [first, second, ...more] = changed.map((each) => spelled(inside(each)));
  if (first === undefined) return undefined;
  if (second === undefined) return `The ${first} ${after}`;
  return more.length === 0
    ? `The ${first} and the ${second} ${after}`
    : `The ${first} and ${String(more.length + 1)} more ${after}`;
}
