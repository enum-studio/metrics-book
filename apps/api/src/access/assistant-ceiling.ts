import type { Assistant } from "./action-question.js";
import type { AccessResource, AttributeValue } from "./authorize.js";
import { withoutLabelTags } from "./labels.js";

/**
 * What a project lets assistants do at most, for access/policies/assistant.yaml
 * (docs/specs/2026-12-23-what-an-assistant-may-do.md). `look` reads and `ask`
 * changes something.
 */
export type Level = "look" | "ask";

/** One thing and one action, as Cerbos is asked about it for an assistant. */
export type CeilingQuestion = {
  resource: {
    kind: "assistant";
    id: string;
    attr: Record<string, AttributeValue>;
  };
  action: Level;
};

/** What the action does, where its question says: `asking`, or else `submit` in attr. */
const doesOf = ({ asking, attr }: AccessResource): string =>
  asking?.does ?? (typeof attr.does === "string" ? attr.does : "");
/** A permission of an app says itself whether it writes. */
const writes = ({ attr }: AccessResource): Level =>
  attr.writes === false ? "look" : "ask";
const actionLevel = (resource: AccessResource): Level =>
  doesOf(resource) === "read" ? "look" : writes(resource);

type LevelOf = Level | ((resource: AccessResource) => Level);

/**
 * The level each question is about. A kind that is not here is a type error, and an
 * action that is not here is `ask`, so what nobody has judged is never taken for a read.
 */
export const LEVELS: Record<
  AccessResource["kind"],
  Readonly<Record<string, LevelOf>>
> = {
  dataset: { describe: "look", query: "look" },
  report: { view: "look" },
  page: { view: "look", export: "look" },
  policy_tag: { unmask: "look" },
  metric: { assign_owner: "ask" },
  record_type: { read: "look", write: "ask", backfill: "ask" },
  action: { run: actionLevel, submit: actionLevel },
  app: { open: "look" },
  app_permission: { hold: writes },
  app_service: { read: "look", list_people: "look", set_work: "ask" },
  team_alert: {
    view: "look",
    mute: "ask",
    create: "ask",
    update: "ask",
    pause: "ask",
    resume: "ask",
    delete: "ask",
  },
  sync: { preview: "look", send: "ask" },
  secret: { open: "look", list: "look", hint: "look" },
  // A person's own browser alone asks it (ask/allowed.ts), so no assistant gets here. It
  // spends the project's money, so it is no look if that ever changes.
  ask_in_search: { use: "ask" },
  ops: {
    read: "look",
    queue: "ask",
    rollback: "ask",
    run: "ask",
    discard: "ask",
  },
  admin: {
    read_access: "look",
    read_audit: "look",
    test_alerts: "look",
    manage_access: "ask",
    manage_credentials: "ask",
    revoke_connection: "ask",
    impersonate: "ask",
  },
};

export function levelOf(resource: AccessResource, action: string): Level {
  const levels = LEVELS[resource.kind];
  const level = Object.hasOwn(levels, action) ? levels[action] : undefined;
  return typeof level === "function" ? level(resource) : (level ?? "ask");
}

/** The policy tags of a tag itself, and what a dataset is tagged with. A label is neither. */
function tagsOf({ kind, id, attr }: AccessResource): AttributeValue[] {
  if (kind === "policy_tag") return [id];
  return Array.isArray(attr.tags) ? withoutLabelTags(attr.tags) : [];
}

/**
 * The second question about an assistant. It is asked beside the one about the thing
 * itself, as the same person with the same roles and values, and both must say yes.
 * Every attribute is always there, empty where it does not apply, because Cerbos
 * evaluates strictly: a rule on `app` would otherwise fail for a dataset.
 */
export function ceilingQuestion(
  { client }: Assistant,
  resource: AccessResource,
  action: string,
): CeilingQuestion {
  const { kind, id, attr, asking } = resource;
  const forAction = asking?.action;
  // As the project writes it: a page's id is `page:<path>`.
  const name = id.startsWith(`${kind}:`) ? id.slice(kind.length + 1) : id;
  // Two actions may ask one app permission, or write one record type.
  const other =
    forAction === undefined
      ? // A read of an app asks for the permission it takes, which is asked by itself too.
        asking?.level === undefined
        ? ""
        : `:level:${asking.level}`
      : kind === "action" && forAction.name === name
        ? ""
        : `:for:${forAction.name}`;
  return {
    resource: {
      kind: "assistant",
      // Neither a kind nor an action has a colon, so no two questions share an id.
      id: `${kind}:${id}:${action}${other}`,
      attr: {
        // The thing's own, also where an action asks: a rule about it holds then too.
        kind,
        name,
        // The action the question is for, so one rule about it holds on each. A
        // permission's own policy is asked as an action too, and is none.
        action:
          forAction?.name ??
          (kind === "action" && attr.permission === undefined ? name : ""),
        app:
          typeof attr.app === "string" && attr.app !== ""
            ? attr.app
            : (forAction?.app ?? ""),
        does: doesOf(resource),
        tags: tagsOf(resource),
        // What the action's or the read's own file says, "" where it says nothing.
        level: asking?.level ?? "",
        client,
      },
    },
    action: levelOf(resource, action),
  };
}
