import type { Pool } from "pg";
import { z } from "zod";
import type { Authorizer } from "../access/authorize.js";
import type { PageCatalog } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import type { AuditLog } from "../audit/audit-log.js";
import { allowedToAsk, ASK_RESOURCE as resource } from "./allowed.js";
import { createWindowCounter } from "../http/window-counter.js";
import {
  clockDays,
  dataDays as dataDaysShape,
  type DataDaysReader,
} from "../services/clock-days.js";
import type { Logger } from "../log.js";
import type {
  createPageRead,
  PageRead,
  PageReadInput,
} from "../services/page-read.js";
import { pageDatasets } from "../services/pages.js";
import { unavailable } from "../services/query.js";
import { notFound, ServiceError } from "../services/service-error.js";
import { blockOf, type Answer, type Project, resolve } from "./build.js";
import { createAskLedger, type AskLedger } from "./ledger.js";
import { type AskList, LIST_MOST, type ListMetric, metricKey } from "./list.js";
import { narrowList } from "./narrow.js";
import { pageBlock } from "./page-block.js";
import {
  askPrice,
  costMicroUsd,
  holdMicroUsd,
  MOST_OUTPUT_TOKENS,
} from "./prices.js";
import type { AskProvider, ProviderAnswer } from "./provider.js";
import {
  COMPARES,
  INSTRUCTIONS,
  KINDS,
  messageOf,
  PERIODS,
  readReply,
  type Reply,
  REPLY_SCHEMA,
} from "./reply.js";
import type { AskSettings } from "./settings.js";
import type { AskCatalog, AskView } from "./view.js";
import { bannerOf } from "./words.js";

// One question, one answer (docs/specs/2026-12-23-ask-in-search.md, decisions
// 2 to 9). The question's text goes to the provider and nowhere else: no log
// line, error, audit row or table holds it.

/** The longest question (decision 10). */
export const QUESTION_MOST = 500;
const QUESTIONS_A_MINUTE = 5;

const questionInput = z.strictObject({ question: z.string() });
export const askQuestionInput = z
  .strictObject({
    question: z.string().min(1).max(QUESTION_MOST),
  })
  .meta({ id: "AskQuestion" });

const name = z.string().regex(/^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/u);
const readFilter = z.strictObject({
  field: name,
  // No control character: a filter that holds one cannot be written.
  values: z
    .array(
      z
        .string()
        .max(200)
        .regex(/^\P{Cc}+$/u),
    )
    .min(1)
    .max(20),
});
export const askReadInput = z
  .strictObject({
    kind: z.enum(KINDS),
    metrics: z.array(name).min(1).max(6),
    rows: name.nullable(),
    columns: name.nullable(),
    values: z.array(readFilter).max(5),
    period: z.enum(PERIODS).nullable(),
    compare: z.enum(COMPARES).nullable(),
  })
  .meta({ id: "AskSelection" });

export const askRatingInput = z
  .strictObject({ right: z.boolean() })
  .meta({ id: "AskRating" });

const filter = z.object({
  field: z.string(),
  label: z.string(),
  values: z.array(z.string()),
});

export const askAnswerShape = z
  .object({
    outcome: z
      .enum([
        "found",
        "made",
        "none",
        "limit",
        "in_flight",
        "refused",
        "cut_off",
        "unreadable",
        "unavailable",
      ])
      .describe(
        "found: a block a page has. made: a new block. none: the data cannot answer. limit and in_flight: nothing was sent. The rest: the assistant did not answer.",
      ),
    id: z
      .string()
      .optional()
      .describe("What to rate, for found, made and none."),
    page: z.string().optional(),
    place: z.string().optional(),
    key: z
      .string()
      .optional()
      .describe("With page and place, what a link to a found block carries."),
    choice: z.string().nullable().optional(),
    opens: z
      .object({ split: z.string(), key: z.string() })
      .optional()
      .describe(
        "The press that puts a found block on its choice: the split, and the name it goes by in the page's address.",
      ),
    filters: z.array(filter).optional(),
    selection: z
      .object({
        kind: z.enum(KINDS),
        metrics: z.array(z.string()),
        rows: z.string().nullable(),
        columns: z.string().nullable(),
        values: z.array(filter),
      })
      .optional()
      .describe("A new block by names: what the read route is sent."),
    block: z
      .record(z.string(), z.unknown())
      .optional()
      .describe("A new block as the built catalog holds one."),
    page_block: z
      .string()
      .optional()
      .describe(
        "A new block as YAML for a page file. Absent where a page file cannot say it.",
      ),
    days: dataDaysShape
      .optional()
      .describe("The days a new block's figures end on, as a page has them."),
    read_as: z
      .object({
        metrics: z.array(z.string()),
        by: z.array(z.string()),
        dated: z
          .enum(["all", "some", "none"])
          .describe("Which of the metrics have a date the period narrows."),
      })
      .optional()
      .describe(
        "What a found or a made answer shows, by label: its metrics and what splits them.",
      ),
    period: z.enum(PERIODS).nullable().optional(),
    compare: z.enum(COMPARES).nullable().optional(),
    values: z
      .array(
        z.object({
          typed: z.string(),
          field: z.string(),
          value: z.string().nullable(),
          applied: z.boolean(),
        }),
      )
      .optional(),
    banner: z
      .object({ heading: z.string(), lines: z.array(z.string()) })
      .nullable()
      .optional()
      .describe("What is missing, in the app's words."),
    open: z
      .array(z.string())
      .optional()
      .describe("Metrics worth opening, as dataset.metric."),
    limit: z.enum(["person_month", "project_month", "project_day"]).optional(),
    resets_at: z.iso.datetime().optional(),
  })
  .meta({ id: "AskAnswer" });
export type AskAnswer = z.infer<typeof askAnswerShape>;

const invalid = (field: string, rule: string, suggestion: string) =>
  new ServiceError(400, "invalid_body", rule, undefined, {
    field,
    rule,
    suggestion,
  });

/** When the limit that was reached starts again, in UTC. */
function resetsAt(limit: string, now: Date): string {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  return new Date(
    limit === "project_day"
      ? Date.UTC(year, month, now.getUTCDate() + 1)
      : Date.UTC(year, month + 1, 1),
  ).toISOString();
}

/** A project of which no value has been read. */
export const unread = (filterable: ReadonlySet<string>): Project => ({
  filterable,
  values: () => undefined,
});

/**
 * The fields whose values the reply needs: typed ones, and a new trend's
 * lines. A list of values is a query, so a reply that gets no answer whatever
 * the values are (none, a reference that is not on the list, a word the person
 * did not type) needs no field.
 */
function valueFields(reply: Reply, list: AskList, question: string): string[] {
  const { outcome } = resolve(reply, list, question, unread(new Set()));
  if (outcome === "none") return [];
  const { refs } = list;
  const make = reply.outcome === "made" ? reply.make : null;
  const block = refs.blocks.get(reply.block ?? "");
  const metrics =
    make?.metrics ??
    [...refs.metrics].flatMap(([ref, metric]) =>
      block?.metrics.includes(metricKey(metric)) === true ? [ref] : [],
    );
  const named = reply.values.map(({ field }) => field);
  if (make?.kind === "trend" && make.rows !== null) named.push(make.rows);
  return named.flatMap((field) =>
    metrics.flatMap((metric) => refs.splits.get(metric)?.get(field) ?? []),
  );
}

/** What the person gets of an answer: names and the app's own sentences. */
export function shown(
  answer: Answer,
  metrics: ReadonlyMap<string, ListMetric>,
  drawn: readonly string[],
): Omit<AskAnswer, "id"> {
  const banner = bannerOf(answer);
  const { open } = answer;
  if (answer.outcome === "none") return { outcome: "none", banner, open };
  const { by, period, compare, values } = answer;
  const held = drawn.flatMap((key) => metrics.get(key) ?? []);
  const undated = held.filter((each) => each.undated).length;
  const dated: "all" | "some" | "none" =
    undated === 0 ? "all" : undated < held.length ? "some" : "none";
  const read = {
    // A figure withheld from this person is not on their list, so not named.
    read_as: {
      metrics: held.map(({ label }) => label),
      by,
      dated,
    },
    period,
    compare,
    values,
    banner,
    open,
  };
  if (answer.outcome === "found") {
    const { page, place, key, choice, opens, filters } = answer;
    return {
      outcome: "found",
      page,
      place,
      key,
      choice,
      ...(opens && { opens }),
      filters,
      ...read,
    };
  }
  const { selection, block } = answer;
  const yaml = pageBlock(block, selection, metrics);
  return {
    outcome: "made",
    selection,
    block,
    ...(yaml !== null && { page_block: yaml }),
    ...read,
  };
}

type Made = Extract<Answer, { outcome: "made" }>;
type ReadPages = Parameters<typeof createPageRead>[0]["pages"];

export type AskDependencies = {
  pool: Pool;
  authorizer: Authorizer;
  audit: AuditLog;
  logger: Logger;
  pages: PageCatalog;
  view: AskView;
  settings: AskSettings;
  /** Null where the project holds no key: nothing is ever sent. */
  provider: AskProvider | null;
  /** The page read, over the one page this answers. */
  pageRead: (pages: ReadPages) => PageRead;
  /** The days a new block's numbers end on, as a page takes them. */
  days?: DataDaysReader;
  now?: () => Date;
  ledger?: AskLedger;
};

/**
 * What a provider answers before a model runs, and so never bills. A 408 or
 * another 4xx can come from its edge after one ran.
 */
const UNBILLED = new Set([400, 401, 403, 404, 413, 422, 429]);

export function createAsk(deps: AskDependencies) {
  const { pool, authorizer, audit, logger, pages, view, settings } = deps;
  const dataDays = deps.days ?? clockDays(deps.now);
  /**
   * As a page does for its own blocks: the days follow the sources these
   * metrics are read from. Every metric is on the reader's own list.
   */
  const daysOf = ({ block, selection }: Pick<Made, "block" | "selection">) =>
    dataDays.read({
      datasets: new Set(pageDatasets([{ blocks: [block] }])),
      named: selection.metrics,
    });
  const ledger = deps.ledger ?? createAskLedger(pool);
  const price = askPrice(settings);
  const now = deps.now ?? (() => new Date());
  const asked = createWindowCounter(10_000);

  const record = (
    principal: Principal,
    requestId: string,
    action: string,
    decision: "allow" | "deny",
    status: string,
    masking?: Parameters<AuditLog["record"]>[0]["masking"],
  ) =>
    audit
      .record({
        principal,
        requestId,
        action,
        resource,
        decision,
        status,
        ...(masking && { masking }),
      })
      .catch((cause: unknown) => {
        throw unavailable(cause);
      });

  /** `allowedToAsk`, or a refusal before anything is read. */
  async function mayAsk(
    principal: Principal,
    requestId: string,
    action: string,
  ) {
    const allowed = await allowedToAsk(authorizer, principal).catch(
      (cause: unknown) => {
        throw unavailable(cause);
      },
    );
    if (allowed) return;
    await record(principal, requestId, action, "deny", "forbidden");
    throw new ServiceError(
      403,
      "ask_in_search.forbidden",
      "Ask AI is for a person signed in to the app, whom a policy lets use it.",
      undefined,
      {
        field: "permission",
        rule: "ask_in_search/use, from your own browser session",
        suggestion: "Ask an administrator for a policy that lets you use it.",
      },
    );
  }

  function readQuestion(body: unknown): string {
    const read = questionInput.safeParse(body);
    const question = read.success ? read.data.question.trim() : "";
    if (
      question === "" ||
      question.length > QUESTION_MOST ||
      !question.isWellFormed()
    )
      throw invalid(
        "question",
        `a question of 1 to ${String(QUESTION_MOST)} characters`,
        'Send {"question": "..."} with a shorter question.',
      );
    return question;
  }

  async function ask(
    principal: Principal,
    body: unknown,
    requestId: string,
  ): Promise<AskAnswer> {
    await mayAsk(principal, requestId, "ask");
    const question = readQuestion(body);
    if (!asked.count(principal.id, QUESTIONS_A_MINUTE, 60_000)) {
      await record(principal, requestId, "ask", "deny", "rate_limited");
      throw new ServiceError(
        429,
        "rate_limited",
        "Rate limited. Retry after 60 s.",
        60,
      );
    }
    const provider = deps.provider;
    if (provider === null) {
      await record(principal, requestId, "ask", "allow", "unavailable");
      return { outcome: "unavailable" };
    }

    const seen = await view.metricsOf(principal, requestId);
    const { blocks, masking } = await view.blocksOf(principal, seen);
    const list = await narrowList(
      pool,
      question,
      blocks,
      seen.metrics,
      LIST_MOST,
    );
    const message = messageOf(now().toISOString().slice(0, 10), question);
    // Every byte of the request, counted as a token.
    const hold = holdMicroUsd(
      price,
      Buffer.byteLength(
        INSTRUCTIONS + list.text + message + JSON.stringify(REPLY_SCHEMA),
      ),
    );
    const held = await ledger.reserve({
      personId: principal.id,
      provider: settings.provider,
      model: settings.model,
      holdMicroUsd: hold,
      requestId,
    });
    if ("refused" in held) {
      await record(principal, requestId, "ask", "allow", held.refused);
      return held.refused === "in_flight"
        ? { outcome: "in_flight" }
        : {
            outcome: "limit",
            limit: held.refused,
            resets_at: resetsAt(held.refused, now()),
          };
    }
    // On record before anything leaves. Where it cannot be written, nothing is
    // sent and the hold is released.
    await record(principal, requestId, "ask", "allow", "sent", masking).catch(
      async (error: unknown) => {
        await ledger.settle(held.useId, {
          costMicroUsd: 0,
          outcome: "unavailable",
          durationMs: 0,
        });
        throw error;
      },
    );

    const started = performance.now();
    // The call runs to its own deadline and is settled whether or not the
    // caller is still there: it takes no signal of the request's.
    const got: ProviderAnswer = await provider
      .ask({
        instructions: INSTRUCTIONS,
        list: list.text,
        question: message,
        schema: REPLY_SCHEMA,
        maxOutputTokens: MOST_OUTPUT_TOKENS,
      })
      .catch(() => ({ why: "unavailable" }));
    const durationMs = Math.round(performance.now() - started);
    // A request without usage keeps its hold, which counts as spent, unless the
    // provider refused it outright.
    const status = "why" in got ? got.status : undefined;
    const cost = got.usage
      ? costMicroUsd(price, got.usage)
      : status !== undefined && UNBILLED.has(status)
        ? 0
        : null;
    if (cost !== null && cost > hold)
      logger.warn("an Ask AI call cost more than was held for it", {
        request_id: requestId,
        model: got.model ?? settings.model,
        cost_micro_usd: cost,
        hold_micro_usd: hold,
      });

    let answer: Answer | null = null;
    if ("reply" in got) {
      try {
        const reply = readReply(got.reply);
        if (reply !== null)
          answer = resolve(
            reply,
            list,
            question,
            await view.project(
              principal,
              seen,
              valueFields(reply, list, question),
              requestId,
            ),
          );
      } catch (error) {
        // The call is paid for and is settled below. No message is logged: it
        // could quote the reply.
        logger.error("Ask AI could not read a reply", {
          request_id: requestId,
          error: error instanceof Error ? error.name : typeof error,
        });
      }
    } else {
      logger.warn("the Ask AI provider did not answer", {
        request_id: requestId,
        why: got.why,
        ...(status !== undefined && { status }),
      });
    }
    const outcome = "why" in got ? got.why : (answer?.outcome ?? "unreadable");
    await ledger
      .settle(held.useId, {
        model: got.model,
        usage: got.usage,
        costMicroUsd: cost,
        outcome,
        ...(answer &&
          answer.outcome !== "none" && { whole: answer.gaps.length === 0 }),
        durationMs,
      })
      .catch((error: unknown) => {
        // The hold stays, which counts as spent.
        logger.error("Ask AI could not settle a call", {
          request_id: requestId,
          error: error instanceof Error ? error.name : typeof error,
        });
      });
    await record(principal, requestId, "ask", "allow", outcome);
    if (answer === null)
      return {
        outcome: outcome as
          "refused" | "cut_off" | "unreadable" | "unavailable",
      };
    const found = answer;
    const drawn =
      found.outcome === "found"
        ? (blocks.find(
            ({ page, place }) =>
              page.path === found.page && place === found.place,
          )?.metrics ?? [])
        : found.outcome === "made"
          ? found.selection.metrics
          : [];
    const own = new Map(seen.metrics.map((each) => [metricKey(each), each]));
    // The answer is paid for: without its days the app takes the shell's.
    const days =
      found.outcome === "made"
        ? await daysOf(found)
            .then((each) => dataDaysShape.parse(each))
            .catch(() => undefined)
        : undefined;
    return {
      id: held.useId,
      ...shown(found, own, drawn),
      ...(days && { days }),
    };
  }

  /**
   * A new block's data, read as a page's: the selection is built again from
   * what this person may see, and every query of it is decided, narrowed,
   * masked and audited as the page read's is.
   */
  async function read(
    principal: Principal,
    body: unknown,
    requestId: string,
  ): Promise<{ reader: PageRead; input: PageReadInput; path: string }> {
    await mayAsk(principal, requestId, "ask_read");
    const parsed = askReadInput.safeParse(body);
    if (!parsed.success)
      throw invalid(
        String(parsed.error.issues[0]?.path[0] ?? "body"),
        "a selection as an answer of Ask AI gives it",
        "Send the selection, period and compare of a made answer.",
      );
    const { period, compare, ...selection } = parsed.data;
    const seen: AskCatalog = await view.metricsOf(principal, requestId);
    const metrics = new Map(
      seen.metrics.map((each) => [metricKey(each), each]),
    );
    const splits = selection.metrics.flatMap(
      (key) => metrics.get(key)?.splits ?? [],
    );
    const filters = selection.values.flatMap(({ field, values }) => {
      const label = splits.find((each) => each.field === field)?.label;
      return label === undefined ? [] : [{ field, label, values }];
    });
    const named = { ...selection, values: filters };
    // Only a selection that is a block at all reads a field's values.
    const possible =
      filters.length === selection.values.length &&
      blockOf(
        named,
        metrics,
        unread(new Set(filters.map(({ field }) => field))),
      ) !== null;
    const built = possible
      ? blockOf(
          named,
          metrics,
          await view.project(
            principal,
            seen,
            named.kind === "trend" && named.rows !== null ? [named.rows] : [],
            requestId,
          ),
        )
      : null;
    if (built === null) {
      await record(principal, requestId, "ask_read", "deny", "not_a_block");
      throw new ServiceError(
        400,
        "ask_in_search.not_a_block",
        "No block of yours holds this selection.",
        undefined,
        {
          field: "metrics",
          rule: "metrics you may query, of one dataset, split by what they declare",
          suggestion: "Ask the question again and read the answer it gives.",
        },
      );
    }
    await record(principal, requestId, "ask_read", "allow", "ok");

    const shell = pages.shell.filters;
    // A pivot takes no where: its values are filters the project declares.
    const narrowing =
      built.selection.kind === "pivot"
        ? built.selection.values.flatMap((each) => {
            const own = shell.find(
              (declared) => declared.dimension === each.field,
            );
            return own === undefined ? [] : [{ own, values: each.values }];
          })
        : [];
    const definitions = shell.filter(
      (each) =>
        each.kind === "period" ||
        each.kind === "compare" ||
        narrowing.some(({ own }) => own.name === each.name),
    );
    const input: Record<string, string | string[]> = {};
    for (const each of definitions) {
      if (each.kind === "period" && period !== null) input[each.name] = period;
      if (each.kind === "compare" && compare !== null)
        input[each.name] = compare;
    }
    for (const { own, values } of narrowing) input[own.name] = values;
    const days = await daysOf(built);
    const reader = deps.pageRead({
      getPage: () =>
        Promise.resolve({
          days,
          sections: [{ blocks: [built.block] }],
          filter_definitions: definitions,
          filters: definitions.map((each) => each.name),
          parameter: null,
        }),
    });
    return {
      reader,
      path: "ask",
      input: { filters: input, inline_complete: true },
    };
  }

  /** Yes or No, from the person who asked and from nobody else. */
  async function rate(
    principal: Principal,
    useId: string,
    body: unknown,
    requestId: string,
  ): Promise<void> {
    await mayAsk(principal, requestId, "ask_rate");
    const parsed = askRatingInput.safeParse(body);
    if (!parsed.success)
      throw invalid("right", "true or false", 'Send {"right": true}.');
    const rated =
      z.uuid().safeParse(useId).success &&
      (await ledger.rate(useId, principal.id, parsed.data.right));
    if (!rated) throw notFound("ask_question_not_found");
    await record(principal, requestId, "ask_rate", "allow", "ok");
  }

  return { ask, read, rate };
}

export type Ask = ReturnType<typeof createAsk>;
