import { randomInt } from "node:crypto";
import type { Pool } from "pg";
import { z } from "zod";
import { runResources, runsOf } from "../access/action-runs.js";
import { questionOf } from "../access/action-decide.js";
import { type Door, openQuestion } from "../access/action-question.js";
import type { Authorizer, Plan } from "../access/authorize.js";
import { grantShape } from "../access/database-access.js";
import {
  type CatalogAction,
  type PageCatalog,
  rolesNamed,
} from "../access/page-catalog.js";
import {
  isUpper,
  mustCompare,
  type PlainLimit,
  readConditions,
  sameAsAny,
  settled,
  tighter,
} from "../access/plan-limits.js";
import {
  type AssignedValue,
  assignedTexts,
  EVERYONE,
  type Principal,
} from "../access/principal.js";
import { createActionDecision, startsFromRow } from "./action-decision.js";
import {
  limitsOf,
  pressAt,
  summedFields,
  unitIn,
} from "./action-limits-shown.js";
import { actionBinding } from "./action-send.js";
import {
  againstOwn,
  capWords,
  columnText,
  limitWords,
  MORE_RULES,
  mostWords,
  notAllowed,
  oneOf,
  ownWords,
  personText,
  serviceName,
  spanWords,
} from "./action-words.js";
import type { ReadPool } from "./catalog.js";
import type { DatasetCatalog } from "./query.js";
import { publishedRowPolicies } from "./row-scope.js";

/**
 * Who may do what with the project's actions, for whoever manages access. It
 * reads no policy file: Cerbos is asked what it leaves open, and what it answers
 * is put in words (action-words.ts). What cannot be read says "more rules apply".
 */

const shared = {
  action: z.string(),
  label: z.string(),
  services: z
    .array(z.string())
    .describe("The services it calls, by name. Empty for one on a record."),
};
const roleLine = z.object({
  role: z
    .string()
    .describe("`everyone` with `everyone: true` is every signed-in person."),
  everyone: z.boolean(),
  people: z
    .number()
    .int()
    .describe("How many people hold it now. Suspended people do not count."),
  on: z
    .string()
    .describe('Which rows: "Own markets, status is open", or "Every row".'),
  each_time: z.string().describe('How much one press takes: "1,000 DKK".'),
  in_total: z
    .array(z.object({ amount: z.string(), span: z.string().nullable() }))
    .min(1)
    .describe(
      'Each running total: `amount` "5,000 DKK" and `span` "in 7 days". One entry without a span says that there is no limit, or that more rules apply.',
    ),
  more_rules: z
    .boolean()
    .describe(
      "Something else decides too, which the columns do not say, or somebody who holds the role may more or less than they say.",
    ),
  reads_data: z
    .boolean()
    .nullable()
    .describe(
      "Whether the role alone may query what the action is about. False: whoever runs it needs another role that may. Null where it depends on a metric.",
    ),
});
type RoleLine = z.infer<typeof roleLine>;
export const actionRightsTable = z
  .object({
    actions: z.array(z.object({ ...shared, roles: z.array(roleLine) })),
  })
  .meta({ id: "ActionRights" });
type ActionRightsTable = z.infer<typeof actionRightsTable>;

export const heldActionRights = z.object({
  door: z
    .literal("browser")
    .describe("The door the reading is for. A policy may say less by another."),
  actions: z.array(
    z.object({
      ...shared,
      allowed: z.boolean(),
      through: z
        .array(z.string())
        .describe(
          "Their roles that the action names. Empty where not allowed.",
        ),
      everyone: z
        .boolean()
        .describe("The action is for every signed-in person, whatever role."),
      text: z
        .string()
        .describe("What they may do with it now, or why they may not."),
      more_rules: z.boolean(),
    }),
  ),
});
type HeldActionRights = z.infer<typeof heldActionRights>;
export const personActions = z
  .object({
    id: z.string(),
    email: z.string(),
    title: z.string().nullable(),
    suspended: z.boolean(),
    roles: z.array(z.string()),
    attributes: grantShape.shape.attributes,
    ...heldActionRights.shape,
  })
  .meta({ id: "PersonActionRights" });

/** Most holders of a role that are asked about; past it, more rules apply. */
export const HOLDER_LIMIT = 500;
/**
 * About how many questions one table asks about real people, whatever it holds.
 * Whoever is left then was not asked about, and the lines say that more rules apply.
 */
const HOLDER_QUESTIONS = 2_000;
/** Half of the questions Cerbos takes at once, which every request shares. */
export const RIGHTS_ASKING = 4;
/** How many reads wait while another runs. */
export const RIGHTS_WAITING = 10;
/** How long a finished table answers whoever asks next. */
const KEPT_MS = 30_000;

/** Runs at most so many at once; the rest wait their turn. */
function atMost(max: number) {
  let running = 0;
  const waiting: (() => void)[] = [];
  return async <T>(work: () => Promise<T>): Promise<T> => {
    if (running < max) running += 1;
    else
      await new Promise<void>((resolve) => {
        waiting.push(resolve);
      });
    try {
      return await work();
    } finally {
      const next = waiting.shift();
      if (next === undefined) running -= 1;
      else next();
    }
  };
}

/** The authorizer, asked at most RIGHTS_ASKING questions at once. */
function inTurns(authorizer: Authorizer): Authorizer {
  const turn = atMost(RIGHTS_ASKING);
  const { ask, plan, decide } = authorizer;
  return {
    ...authorizer,
    authorize: (...asked) => turn(() => authorizer.authorize(...asked)),
    ...(ask && { ask: (question) => turn(() => ask(question)) }),
    ...(plan && { plan: (question) => turn(() => plan(question)) }),
    ...(decide && { decide: (...asked) => turn(() => decide(...asked)) }),
  };
}

function batchesOf<T>(items: readonly T[]): T[][] {
  const batches: T[][] = [];
  for (let start = 0; start < items.length; start += RIGHTS_ASKING)
    batches.push(items.slice(start, start + RIGHTS_ASKING));
  return batches;
}
/** Does the work for each, RIGHTS_ASKING at once. */
export async function inBatches<T, R>(
  items: readonly T[],
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const done: R[] = [];
  for (const batch of batchesOf(items))
    done.push(...(await Promise.all(batch.map(work))));
  return done;
}

/** Somebody a policy is asked about. */
type Who = {
  id: string;
  email: string | null;
  roles: readonly string[];
  attributes: Readonly<Record<string, AssignedValue>>;
};
/** What stands in a condition in place of a value: the person's own. */
type Own = { of: "attribute"; name: string } | { of: "email" | "id" };
type Condition = PlainLimit & { own?: Own };

const nameOf = (subject: string) => subject.slice(subject.indexOf(".") + 1);
const sortedValues = (value: PlainLimit["value"] | readonly string[]) =>
  JSON.stringify([...new Set([value].flat())].sort());
/** One condition as text. A list of one value and that value are the same. */
const literal = (
  subject: string,
  op: PlainLimit["op"],
  value: PlainLimit["value"] | readonly string[],
) => `${subject} ${op === "==" ? "in" : op} ${sortedValues(value)}`;
const keyOf = ({ subject, op, value, own }: Condition) =>
  own === undefined
    ? literal(subject, op, value)
    : `${subject} ${op} own ${JSON.stringify(own)}`;

function ownValue(own: Own, who: Who) {
  if (own.of !== "attribute") return who[own.of] ?? undefined;
  return Object.hasOwn(who.attributes, own.name)
    ? who.attributes[own.name]
    : undefined;
}

/** The condition with this person's values in it; undefined where they have none. */
function heldTo(condition: Condition, who: Who): string | undefined {
  const { subject, op, own } = condition;
  if (own === undefined) return keyOf(condition);
  const value = ownValue(own, who);
  return value === undefined ? undefined : literal(subject, op, value);
}

/** Somebody nobody is, and every text that is theirs alone. */
type StandIn = Who & { email: string; marks: readonly string[] };

/**
 * Two people nobody is, who were given something under every name. A condition
 * that both meet as the same words is the policy's. So nothing that can be worked
 * out from the one may equal what the other gives: their texts share no letter
 * and no length, their lists differ in length, and where a number of the one is
 * the larger of two, the other's is the smaller.
 */
function standIns(
  names: ReadonlyMap<string, "number" | "texts">,
  role: string,
): [least: StandIn, most: StandIn] {
  const one = (
    letters: string,
    length: number,
    listed: number,
    number: (at: number) => number,
  ): StandIn => {
    const marks: string[] = [];
    const text = () => {
      const mark = Array.from({ length }, () =>
        letters.charAt(randomInt(letters.length)),
      ).join("");
      marks.push(mark);
      return mark;
    };
    return {
      id: text(),
      email: `${text()}@${text()}.${text()}`,
      roles: [role],
      attributes: Object.fromEntries(
        [...names].map(([name, kind], at) => [
          name,
          kind === "number"
            ? number(at + 1)
            : // Never one, since a list of one may come back as its value.
              Array.from({ length: listed }, text),
        ]),
      ),
      marks,
    };
  };
  return [
    one("abcdefghijklm", 24, 2, (at) => at * 1.3e-7),
    one("nopqrstuvwxyz", 31, 3, (at) => 7e14 - at * 3),
  ];
}

/** A condition of a stand-in, with their values turned back into names. */
function named(limit: PlainLimit, who: StandIn) {
  const { value } = limit;
  const own = ([{ of: "email" }, { of: "id" }] as Own[])
    .concat(
      Object.keys(who.attributes).map((name) => ({ of: "attribute", name })),
    )
    .find((each) => {
      const held = ownValue(each, who);
      return (
        held !== undefined &&
        Array.isArray(held) === Array.isArray(value) &&
        sortedValues(held) === sortedValues(value)
      );
    });
  if (own !== undefined) return { ...limit, own };
  // A value worked out from theirs belongs to nobody, and no answer holds it.
  const text = JSON.stringify(value);
  return who.marks.some((mark) => text.includes(mark)) ? undefined : limit;
}

/** What holds for every one who holds the role, and whether anything else does. */
type RoleReading = { conditions: Condition[]; more: boolean };

const isList = ({ op }: { op: PlainLimit["op"] }) => op === "in" || op === "==";

/** Whether a condition lets through nothing that the other does not. */
function within(tight: Condition, loose: Condition): boolean {
  if (tight.subject !== loose.subject) return false;
  if (keyOf(tight) === keyOf(loose)) return true;
  if (tight.own !== undefined || loose.own !== undefined) return false;
  if (isList(tight) && isList(loose)) {
    const of = [loose.value].flat();
    return [tight.value].flat().every((each) => of.includes(each));
  }
  const bound = ({ op }: Condition) => /[<>]/u.test(op);
  return (
    bound(tight) &&
    bound(loose) &&
    isUpper(tight) === isUpper(loose) &&
    !tighter(loose, tight)
  );
}

/** Whether whoever has reading `a` may do all that `b` allows. */
const atLeast = (a: RoleReading, b: RoleReading) =>
  !a.more &&
  !b.more &&
  a.conditions.every((loose) =>
    b.conditions.some((tight) => within(tight, loose)),
  );

/** The role that may do the most first; by name where neither may do more. */
export function byReach<T extends { role: string; reading: RoleReading }>(
  lines: readonly T[],
): T[] {
  const left = [...lines].sort((a, b) =>
    a.role < b.role ? -1 : a.role > b.role ? 1 : 0,
  );
  const more = (a: T, b: T) =>
    atLeast(a.reading, b.reading) && !atLeast(b.reading, a.reading);
  const sorted: T[] = [];
  while (left.length > 0) {
    const next = left.findIndex((each) => !left.some((o) => more(o, each)));
    sorted.push(...left.splice(Math.max(0, next), 1));
  }
  return sorted;
}

const DOOR_VIA = {
  browser: "browser",
  assistant: "mcp",
  cli: "cli",
  api: "api",
} as const satisfies Record<Door, Principal["via"]>;
/** The client a request by the door names, where the door alone does not say one. */
const DOOR_CLIENT: Partial<Record<Door, string>> = { api: "another" };
const asPerson = (
  who: Omit<Who, "email">,
  door: Door = "browser",
): Principal => ({
  kind: "person",
  id: who.id,
  roles: [...who.roles],
  attributes: { ...who.attributes },
  via: DOOR_VIA[door],
  client_id: DOOR_CLIENT[door] ?? null,
});

export function createActionRights(deps: {
  pool: Pick<Pool, "query"> & ReadPool;
  authorizer: Authorizer;
  catalog: DatasetCatalog;
  pages: Pick<PageCatalog, "actions" | "connections" | "record_types">;
  /** How long a finished table is kept. */
  keptMs?: number;
  holderQuestions?: number;
}) {
  const { pool, catalog, pages } = deps;
  const { keptMs = KEPT_MS, holderQuestions = HOLDER_QUESTIONS } = deps;
  const authorizer = inTurns(deps.authorizer);
  // What a press and a person's own limits are decided with. No row is named
  // here, so it queries nothing.
  const decision = createActionDecision({
    pool,
    authorizer,
    catalog,
    queries: undefined,
  });
  const types = new Map(pages.record_types.map((type) => [type.name, type]));
  const typeOf = ({ target }: CatalogAction) =>
    "records" in target ? types.get(target.records) : undefined;
  const servicesOf = ({ target }: CatalogAction) =>
    "app" in target
      ? [target.label]
      : ("connections" in target
          ? target.connections
          : "connection" in target
            ? [target.connection]
            : []
        ).map((name) => serviceName(pages.connections, name));

  /** The row rules on what the action is about, and whether they are published. */
  async function rowRules(action: CatalogAction, datasets: readonly string[]) {
    if (!startsFromRow(action, typeOf(action)) || datasets.length === 0)
      return { rules: [], known: true };
    const published = await publishedRowPolicies(pool, catalog, datasets);
    return {
      rules: datasets.flatMap((name) => catalog.rowRules?.(name) ?? []),
      known: [...published.values()].every(({ matches }) => matches),
    };
  }
  /** The fields a send holds to the person's own values. */
  const heldFields = (action: CatalogAction) =>
    "records" in action.target
      ? []
      : action.fields.flatMap(({ name, within: attribute }) =>
          attribute === undefined ? [] : [{ name, attribute }],
        );

  const openFor = (
    action: CatalogAction,
    policy: string,
    who: Who,
    door?: Door,
  ) =>
    questionOf(
      { principal: asPerson(who, door), action, type: typeOf(action) },
      policy,
      {},
      {},
      () => Promise.resolve(who.email),
    );
  async function planFor(
    action: CatalogAction,
    policy: string,
    who: Who,
    door?: Door,
  ): Promise<Plan> {
    // An authorizer that cannot be asked gives no basis to say anything.
    if (authorizer.plan === undefined)
      throw new Error("the authorizer takes no open question");
    return authorizer.plan(
      openQuestion(await openFor(action, policy, who, door), false),
    );
  }

  /** What is left to ask about real people, for one table. */
  type Budget = { left: number };
  /** The questions about the holders of one action's roles, each asked once. */
  function holdersOf(action: CatalogAction, budget: Budget) {
    const kept = new Map<string, Promise<unknown>>();
    const once = <T>(key: string, work: () => Promise<T>): Promise<T> => {
      const before = kept.get(key);
      if (before !== undefined) return before as Promise<T>;
      budget.left -= 1;
      const asked = work();
      kept.set(key, asked);
      return asked;
    };
    const others = rolesNamed(action);
    /** The holder with one of the action's roles, whose others have own lines. */
    const alone = (holder: Who, role: string): Who => ({
      ...holder,
      roles:
        action.roles === EVERYONE
          ? holder.roles
          : [role, ...holder.roles.filter((each) => !others.includes(each))],
    });
    const plan = (policy: string, holder: Who, role: string) =>
      once(JSON.stringify([holder.id, role]), () =>
        planFor(action, policy, alone(holder, role)),
      );
    return {
      alone,
      plan,
      /** Whether the shared policy lets them run it, as the roles they hold. */
      runs: (holder: Who) =>
        once(JSON.stringify([holder.id]), async () => {
          if (authorizer.decide === undefined)
            throw new Error("the authorizer gives no decision");
          for (const resource of runResources(action))
            for (const asked of runsOf(action)[resource.kind] ?? []) {
              const { allowed } = await authorizer.decide(
                asPerson(holder),
                asked,
                resource,
              );
              if (!allowed) return false;
            }
          return true;
        }),
      /** Whether several of the action's roles give together what each gives. */
      async addsUp(policy: string, holder: Who): Promise<boolean> {
        const held = others.filter((role) => holder.roles.includes(role));
        if (held.length < 2) return true;
        const [together, ...each] = await Promise.all([
          once(JSON.stringify([holder.id, null]), () =>
            planFor(action, policy, holder),
          ),
          ...held.map((role) => plan(policy, holder, role)),
        ]);
        return sameAsAny(together, each);
      },
    };
  }
  type Holders = ReturnType<typeof holdersOf>;

  /**
   * What the action's policy says to two stand-ins who hold the role alone, by
   * every door. What is the same for both is what the policy says.
   */
  async function standInReading(
    action: CatalogAction,
    policy: string,
    [least, most]: readonly [StandIn, StandIn],
  ): Promise<RoleReading> {
    const asked = [
      { who: most, door: "browser" },
      { who: least, door: "browser" },
      { who: most, door: "assistant" },
      { who: most, door: "cli" },
      { who: most, door: "api" },
    ] as const;
    const readings = await inBatches(asked, async ({ who, door }) => {
      const read = readConditions(
        await planFor(action, policy, who, door),
        summedFields(action),
      );
      const conditions = read.limits.map((each) => named(each, who));
      return {
        denied: !read.allowed,
        more: read.more || conditions.includes(undefined),
        conditions: conditions.filter((each) => each !== undefined),
      };
    });
    const [first] = readings;
    if (first === undefined || first.denied)
      return { conditions: [], more: true };
    const stated = new Set(first.conditions.map(keyOf)).size;
    let more = false;
    let kept: Condition[] = first.conditions;
    for (const each of readings) {
      const keys = new Set(each.conditions.map(keyOf));
      more ||= each.more || each.denied || keys.size !== stated;
      // A no by one door, or to a small number, limits nothing of the others.
      if (each.denied) continue;
      const same = kept.filter((condition) => keys.has(keyOf(condition)));
      more ||= same.length < kept.length;
      kept = same;
    }
    // Each number is put to Cerbos: a yes at it, and a no one step past it. The
    // fields' own bounds are left out, since a stand-in's number is outside them.
    const unbounded: CatalogAction = {
      ...action,
      fields: action.fields.map((field) => {
        const open = { ...field };
        delete open.min;
        delete open.max;
        return open;
      }),
    };
    for (const who of [least, most]) {
      const proven = await limitsOf(
        authorizer,
        unbounded,
        await openFor(action, policy, who),
        { rowKnown: false, rowMissing: false },
      );
      more ||= proven.more;
      if (proven.allowed && proven.limits.length === 0 && kept.length > 0)
        return { conditions: [], more: true };
    }
    return { conditions: kept, more };
  }

  /**
   * Whether no press of somebody who lacks a value passes, as the words say. Each
   * press must meet a condition on it, and one that meets the rest is refused.
   */
  async function refusedWithout(
    action: CatalogAction,
    policy: string,
    who: Who,
    plan: Plan,
    stated: readonly Condition[],
    least: StandIn,
  ): Promise<boolean> {
    const needed = stated.some(
      (condition) =>
        condition.own !== undefined &&
        heldTo(condition, who) === undefined &&
        mustCompare(
          plan,
          condition,
          condition.own.of === "attribute"
            ? condition.own.name
            : condition.own.of,
        ),
    );
    if (!needed) return false;
    if (authorizer.ask === undefined)
      throw new Error("the authorizer takes no whole question");
    const limits = stated.map(({ subject, op, value, own }) => ({
      subject,
      op,
      value: own === undefined ? value : (ownValue(own, least) ?? value),
    })) as PlainLimit[];
    const { allowed } = await authorizer.ask(
      pressAt(
        action,
        await openFor(action, policy, who),
        settled(limits) ?? limits,
      ),
    );
    return !allowed;
  }

  /**
   * What the action's policy says of a role: what it says to the stand-ins, and
   * then to everyone who holds it. A rule that names one value, such as a region,
   * answers a stand-in as if it were not there, so a condition stands only where
   * it holds for each of them. Where nobody holds the role such a rule cannot
   * show, and the line says that more rules apply.
   */
  async function readingOf(
    action: CatalogAction,
    role: string,
    names: ReadonlyMap<string, "number" | "texts">,
    holders: readonly Who[],
    asked: Holders,
    budget: Budget,
  ): Promise<RoleReading> {
    const { policy } = action;
    const both = standIns(names, role);
    const [least] = both;
    const { conditions: all, ...said } =
      policy === undefined
        ? { conditions: [], more: authorizer.sharedReadsMore === true }
        : await standInReading(action, policy, both);
    let kept = all;
    // What the permission's own policy decides on is in none of these words.
    const narrowed =
      "app" in action.target && action.target.policy !== undefined;
    let more =
      said.more ||
      narrowed ||
      holders.length === 0 ||
      holders.length > HOLDER_LIMIT;
    for (const batch of batchesOf(holders.slice(0, HOLDER_LIMIT))) {
      // Nobody who is left can change the line.
      if (more && kept.length === 0) break;
      if (budget.left <= 0) {
        more = true;
        break;
      }
      // These two say only whether more rules apply.
      const unsure = !more;
      const real = await Promise.all(
        batch.map(async (holder) => ({
          who: asked.alone(holder, role),
          fits:
            !unsure ||
            ((await asked.runs(holder)) &&
              (policy === undefined || (await asked.addsUp(policy, holder)))),
          plan:
            policy === undefined
              ? undefined
              : await asked.plan(policy, holder, role),
        })),
      );
      for (const { who, fits, plan } of real) {
        more ||= !fits;
        if (plan === undefined || policy === undefined) continue;
        const read = readConditions(plan, summedFields(action));
        const theirWords = all.map((condition) => heldTo(condition, who));
        // Whoever was not given the value is refused, as the words say.
        if (theirWords.includes(undefined)) {
          if (!read.allowed) continue;
          if (read.more) {
            budget.left -= 1;
            if (await refusedWithout(action, policy, who, plan, all, least))
              continue;
          }
        }
        if (!read.allowed) {
          more = true;
          continue;
        }
        const theirs = new Set(
          read.limits.map(({ subject, op, value }) =>
            literal(subject, op, value),
          ),
        );
        more ||=
          read.more || [...theirs].some((each) => !theirWords.includes(each));
        const same = kept.filter((condition) =>
          theirs.has(heldTo(condition, who) ?? ""),
        );
        more ||= same.length < kept.length;
        kept = same;
      }
    }
    // Of the policy's own figures the tightest is what holds.
    const fixed = settled(kept.filter(({ own }) => own === undefined));
    return fixed === null
      ? { conditions: [], more: true }
      : {
          conditions: [
            ...kept.filter(({ own }) => own !== undefined),
            ...fixed,
          ],
          more,
        };
  }

  /** The three columns of a role's line. */
  function columns(
    action: CatalogAction,
    { conditions, more }: RoleReading,
    rowAttributes: readonly string[],
  ): Pick<RoleLine, "on" | "each_time" | "in_total" | "more_rules"> {
    const on = [
      ...rowAttributes,
      ...heldFields(action).map(({ attribute }) => attribute),
    ].map(ownWords);
    const each: string[] = [];
    const inTotal: RoleLine["in_total"] = [];
    const numbers = action.fields.filter(({ type }) => type === "number");
    /** Named where the action has several numbers. */
    const sized = (name: string, size: string) =>
      numbers.length > 1 ? `${name.replaceAll("_", " ")} ${size}` : size;
    const sums = summedFields(action);
    /** The action's own most of each number. */
    const ownMost = new Map<string, PlainLimit>(
      numbers.flatMap(({ name, max }) =>
        max === undefined
          ? []
          : [
              [
                `fields.${name}`,
                { subject: `fields.${name}`, op: "<=" as const, value: max },
              ] as const,
            ],
      ),
    );
    // A figure of the policy above it is never reached, so it is not said.
    const stated = conditions.flatMap((condition): Condition[] => {
      const most = ownMost.get(condition.subject);
      if (most === undefined) return [condition];
      if (condition.own === undefined && isList(condition)) {
        const taken = [condition.value]
          .flat()
          .filter((each) => Number(each) <= Number(most.value));
        const [only] = taken;
        return only === undefined
          ? [condition]
          : [
              taken.length === 1
                ? { ...condition, op: "==", value: only }
                : { ...condition, op: "in", value: taken },
            ];
      }
      return within(condition, most) || !within(most, condition)
        ? [condition]
        : [];
    });
    for (const condition of stated) {
      const { subject, op, own } = condition;
      const name = nameOf(subject);
      const attribute = own?.of === "attribute" ? own.name : null;
      if (subject.startsWith("totals.")) {
        const total = action.totals?.[name];
        if (total === undefined) continue;
        const field = sums.get(name);
        inTotal.push({
          amount: capWords(
            total,
            {
              ...condition,
              ...(field === undefined
                ? { unit: null, column: null }
                : unitIn(action, field, null)),
            },
            attribute,
          ),
          span: spanWords(total.within),
        });
        continue;
      }
      const isField = subject.startsWith("fields.");
      if (own !== undefined) {
        if (attribute !== null && op === "in") on.push(ownWords(attribute));
        else if (attribute !== null && isField && isUpper(condition))
          each.push(
            sized(name, `${op === "<" ? "under " : ""}${ownWords(attribute)}`),
          );
        else (isField ? each : on).push(againstOwn(name, op, attribute));
        continue;
      }
      const limit = {
        ...condition,
        ...(isField
          ? unitIn(action, name, null)
          : { unit: null, column: null }),
      };
      const size = isField ? mostWords(limit) : undefined;
      (isField ? each : on).push(
        size === undefined ? limitWords(name, limit) : sized(name, size),
      );
    }
    // The action's own most holds as well, and says something where it is lower.
    for (const own of ownMost.values()) {
      // A list names every value a press takes, so a most beside it would read
      // as one more.
      const named = stated.some(
        (condition) =>
          condition.subject === own.subject &&
          condition.own === undefined &&
          isList(condition),
      );
      if (named || stated.some((condition) => within(condition, own))) continue;
      const name = nameOf(own.subject);
      const size = mostWords({ ...own, ...unitIn(action, name, null) });
      if (size !== undefined) each.push(sized(name, size));
    }
    if (numbers.length === 0) each.unshift(oneOf(action.entity));
    const silent = on.length > 0 && each.length > 0 && inTotal.length > 0;
    return {
      on: columnText(
        // Said once: a column with nothing else in it says it already.
        silent && more ? [...on, MORE_RULES] : on,
        startsFromRow(action, typeOf(action)) ? "Every row" : "No limit",
        more,
      ),
      each_time: columnText(each, "No limit", more),
      in_total:
        inTotal.length > 0
          ? inTotal
          : [{ amount: columnText([], "No limit", more), span: null }],
      more_rules: more,
    };
  }

  async function readTable(): Promise<ActionRightsTable> {
    const { rows } = await pool.query<{
      id: string;
      email: string | null;
      access: unknown;
    }>(
      `select u.id, case when u.email_verified_at_sign_in then u.email end as email,
              access_person(u.id) as access
         from "user" u where not coalesce(u.banned, false) order by u.id`,
    );
    const people = rows
      .map(({ id, email, access }): Who => ({
        id,
        email,
        ...grantShape.parse(access),
      }))
      .filter(({ roles }) => roles.length > 0);
    // Every name a value was given under, or that the project reads one by.
    const names = new Map<string, "number" | "texts">(
      [
        ...catalog
          .names()
          .flatMap((name) =>
            (catalog.rowRules?.(name) ?? []).map(({ attribute }) => attribute),
          ),
        ...pages.actions.flatMap((action) =>
          heldFields(action).map(({ attribute }) => attribute),
        ),
      ].map((name) => [name, "texts"]),
    );
    for (const { attributes } of people)
      for (const [name, value] of Object.entries(attributes))
        if (typeof value === "number") names.set(name, "number");
        else if (!names.has(name)) names.set(name, "texts");

    const actions: ActionRightsTable["actions"] = [];
    const budget: Budget = { left: holderQuestions };
    for (const action of pages.actions) {
      const type = typeOf(action);
      const everyone = action.roles === EVERYONE;
      const asked = holdersOf(action, budget);
      const lines = [];
      for (const role of everyone ? [EVERYONE] : new Set(rolesNamed(action))) {
        const holders = everyone
          ? people
          : people.filter(({ roles }) => roles.includes(role));
        const [, alone] = standIns(names, role);
        const ran = await decision.mayRun(
          {
            principal: asPerson(alone),
            action,
            type,
          },
          {},
        );
        const { rules, known } = await rowRules(action, ran.datasets);
        const read = await readingOf(
          action,
          role,
          names,
          holders,
          asked,
          budget,
        );
        const reading = {
          ...read,
          // Without its metric nobody knows which rows it is about.
          more: read.more || !ran.run || !known || type?.attach !== undefined,
        };
        lines.push({
          role,
          everyone,
          people: holders.length,
          reading,
          rowAttributes: [...new Set(rules.map(({ attribute }) => attribute))],
          reads_data: type?.attach === undefined ? ran.all : null,
        });
      }
      actions.push({
        action: action.name,
        label: action.label,
        services: servicesOf(action),
        roles: byReach(lines).map(({ reading, rowAttributes, ...line }) => ({
          ...line,
          ...columns(action, reading, rowAttributes),
        })),
      });
    }
    return { actions };
  }

  /** One action for one person: what `GET /api/v1/actions/{name}` tells them. */
  async function forPerson(
    principal: Principal,
    requestId: string,
    action: CatalogAction,
  ): Promise<Omit<HeldActionRights["actions"][number], keyof typeof shared>> {
    const everyone = action.roles === EVERYONE;
    const roles = rolesNamed(action);
    const through = roles.filter((role) => principal.roles.includes(role));
    const no = (text: string) => ({
      allowed: false,
      through: [],
      everyone,
      text,
      more_rules: false,
    });
    const type = typeOf(action);
    if (principal.roles.length === 0) return no(notAllowed.noRole);
    if (
      !("records" in action.target) &&
      actionBinding(pages.connections, action) === undefined
    )
      return no(notAllowed.unread);
    const asked = { principal, requestId, action, type };
    const ran = await decision.mayRun(asked, {});
    if (!ran.run)
      return no(
        everyone || through.length > 0
          ? notAllowed.policy
          : notAllowed.roles(roles),
      );
    const yes = (text: string, more_rules: boolean) => ({
      allowed: true,
      through,
      everyone,
      text,
      more_rules,
    });
    // Their own limits ask for the metric too: which rows depends on it.
    if (type?.attach !== undefined)
      return yes(personText({ on: [], each: [], total: [] }, true), true);
    if (!ran.all) return no(notAllowed.data);
    const { rules, known } = await rowRules(action, ran.datasets);
    const own = [
      ...rules.map(({ field, attribute }) => ({
        name: nameOf(field),
        attribute,
      })),
      ...heldFields(action),
    ].map((each) => ({
      ...each,
      values: [...assignedTexts(principal.attributes, each.attribute)],
    }));
    const missing = own.filter(({ values }) => values.length === 0);
    if (missing.length > 0)
      return no(
        notAllowed.without([
          ...new Set(missing.map(({ attribute }) => attribute)),
        ]),
      );
    const most = await decision.mayAtMost(asked, ran.datasets, {});
    if (most === null) return no(notAllowed.data);
    const { answer, said } = most;
    if (!answer.allowed)
      return no(
        said.full.length > 0 ? notAllowed.usedUp(said.full) : notAllowed.rule,
      );
    const more = answer.more_rules || !known;
    return yes(
      personText(
        {
          ...said,
          on: [
            ...said.on,
            ...own.map(({ name, values }) =>
              limitWords(name, {
                op: values.length === 1 ? "==" : "in",
                value: values,
                unit: null,
                column: null,
              }),
            ),
          ],
        },
        more,
      ),
      more,
    );
  }

  let running: Promise<ActionRightsTable> | undefined;
  let finished: { table: ActionRightsTable; at: number } | undefined;
  let turn: Promise<unknown> = Promise.resolve();
  let waiting = 0;
  /** One read at a time, since each asks Cerbos many questions. */
  function inTurn<T>(work: () => Promise<T>): Promise<T> | null {
    if (waiting > RIGHTS_WAITING) return null;
    waiting += 1;
    const mine = turn.then(work).finally(() => {
      waiting -= 1;
    });
    turn = mine.catch(() => undefined);
    return mine;
  }
  return {
    /** How many actions the table lists, with nothing asked. */
    count: () => pages.actions.length,
    /** Every action with a line for each role, as of at most KEPT_MS ago; null when the line is full. */
    table: (): Promise<ActionRightsTable> | null => {
      if (running !== undefined) return running;
      if (finished !== undefined && performance.now() - finished.at < keptMs)
        return Promise.resolve(finished.table);
      finished = undefined;
      const mine = inTurn(async () => {
        // People and roles are read as it starts, so its age counts from here.
        const at = performance.now();
        const table = await readTable();
        finished = { table, at };
        return table;
      });
      if (mine === null) return null;
      running = mine.finally(() => {
        running = undefined;
      });
      return running;
    },
    /** What one person may do with each action; null when the line is full. */
    held: (
      person: Pick<Who, "id" | "roles" | "attributes">,
      requestId: string,
    ): Promise<HeldActionRights> | null =>
      inTurn(async () => {
        const principal = asPerson(person);
        return {
          door: "browser" as const,
          actions: await inBatches(pages.actions, async (action) => ({
            action: action.name,
            label: action.label,
            services: servicesOf(action),
            ...(await forPerson(principal, requestId, action)),
          })),
        };
      }),
  };
}
export type ActionRightsReader = ReturnType<typeof createActionRights>;
