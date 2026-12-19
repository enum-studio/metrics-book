import { plainThreshold, type ThresholdFormat } from "./alert-rule-summary";
import type { TeamAlert } from "./team-alert-data";
export function changeSentence(
  change: TeamAlert["latest_change"],
  now = Date.now(),
  format: ThresholdFormat = plainThreshold,
) {
  if (!change) return "No changes yet";
  const actor = change.actor.name ?? "Someone";
  const before = change.before;
  const after = change.after;
  let verb = "changed it";
  const named: Partial<Record<string, string>> = {
    create: "created it",
    delete: "deleted it",
    pause: "paused it",
    resume: "resumed it",
  };
  // A withheld entry names only the actor, so it never reads a snapshot.
  const namedVerb = named[change.action];
  if (!change.withheld && namedVerb) verb = namedVerb;
  else if (!change.withheld && before && after) {
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])];
    const changed = keys.filter(
      (key) =>
        JSON.stringify(Reflect.get(before, key)) !==
        JSON.stringify(Reflect.get(after, key)),
    );
    // The API records an enabled-only change as pause or resume, named above.
    if (changed.length === 1 && changed[0] === "label") verb = "renamed it";
    else if (changed.length === 1 && changed[0] === "max_messages")
      verb = after.max_messages
        ? `limited it to ${String(after.max_messages.count)} ${after.max_messages.count === 1 ? "message" : "messages"} a ${after.max_messages.per}`
        : "removed its limit on messages";
    else if (changed.length === 1 && changed[0] === "condition") {
      const oldCondition = before.condition;
      const newCondition = after.condition;
      let thresholds: [string | number, string | number] | undefined;
      if (!oldCondition || !newCondition) thresholds = undefined;
      else if (
        "change" in oldCondition &&
        "change" in newCondition &&
        oldCondition.against === newCondition.against &&
        oldCondition.change[0] === newCondition.change[0]
      )
        thresholds = [
          oldCondition.change.replace(/^[+\-±]/u, ""),
          newCondition.change.replace(/^[+\-±]/u, ""),
        ];
      else if ("above" in oldCondition && "above" in newCondition)
        thresholds = [
          `${format(oldCondition.above)}${oldCondition.at_most === undefined ? "" : ` and at most ${format(oldCondition.at_most)}`}`,
          `${format(newCondition.above)}${newCondition.at_most === undefined ? "" : ` and at most ${format(newCondition.at_most)}`}`,
        ];
      else if ("below" in oldCondition && "below" in newCondition)
        thresholds = [
          `${format(oldCondition.below)}${oldCondition.at_least === undefined ? "" : ` and at least ${format(oldCondition.at_least)}`}`,
          `${format(newCondition.below)}${newCondition.at_least === undefined ? "" : ` and at least ${format(newCondition.at_least)}`}`,
        ];
      if (thresholds)
        verb = `changed the threshold from ${String(thresholds[0])} to ${String(thresholds[1])}`;
    }
  }
  const days = Math.max(
    0,
    Math.floor((now - Date.parse(change.at)) / 86400000),
  );
  const when =
    days === 0
      ? "just now"
      : days === 1
        ? "1 day ago"
        : `${String(days)} days ago`;
  return `${actor} ${verb}, ${when}`;
}
