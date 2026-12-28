import { z } from "zod";
import type { Principal } from "../access/principal.js";
import type { AuditLog } from "../audit/audit-log.js";
import { unavailable } from "../services/query.js";
import type { RateLimiter } from "../services/rate-limit.js";
import { ServiceError } from "../services/service-error.js";
import { ASK_RESOURCE as resource } from "./allowed.js";
import { resolve } from "./build.js";
import { type AskList, metricKey, renderList } from "./list.js";
import type { Reply } from "./reply.js";
import { type AskAnswer, askAnswerShape, shown, unread } from "./service.js";
import type { AskView } from "./view.js";

// The assistant of an open demo (docs/decisions/ask_in_search.md). A demo is
// open without a sign-in, so no model may be asked there. It shows a few
// questions with the answer each gets. No model is asked, nothing a visitor
// types is sent, and nothing is stored or spent. An answer is made as Ask AI
// makes one from a model's reply, from what this reader may see.

export const DEMO_NAME = "Mira";

const REPLY: Reply = {
  outcome: "none",
  whole: true,
  block: null,
  choice: null,
  make: null,
  period: null,
  compare: null,
  values: [],
  missing: [],
  open: [],
};

type Prepared = {
  question: string;
  /** The reply, or null where this reader has not what it needs. */
  reply: (list: AskList) => Reply | null;
};

/** A block of the sample that lists this question under `about:`. */
const onPage = (
  page: string,
  question: string,
  period: Reply["period"] = null,
): Prepared => ({
  question,
  reply: ({ refs }) => {
    const [block] =
      [...refs.blocks].find(
        ([, each]) =>
          each.page.path === page && each.questions.includes(question),
      ) ?? [];
    return block === undefined
      ? null
      : { ...REPLY, outcome: "shown", block, period };
  },
});

/** Questions the sample's own pages answer, and one that no data can. */
export const PREPARED: readonly Prepared[] = [
  onPage("products/overview", "Which categories bring in the most sales?"),
  onPage(
    "management/overview",
    "Which marketing channel grew or shrank the most?",
  ),
  onPage("operations/performance", "Why do customers send things back?"),
  onPage(
    "management/retention",
    "Are more customers coming back over time?",
    "year_to_date",
  ),
  {
    question: "How many orders will we get next month?",
    reply: ({ refs }) => {
      const [metric] =
        [...refs.metrics].find(
          ([, each]) => metricKey(each) === "ecommerce_sales.number_of_orders",
        ) ?? [];
      return metric === undefined
        ? null
        : {
            ...REPLY,
            whole: false,
            missing: [{ code: "no_forecast", metric, field: null }],
            open: [metric],
          };
    },
  },
];

export const preparedShape = z
  .object({
    name: z.string().describe("What the demo calls the assistant."),
    questions: z.array(
      z.object({ question: z.string(), answer: askAnswerShape }),
    ),
  })
  .meta({ id: "AskPrepared" });

/** The prepared questions this reader gets an answer to, each with it. */
export function createPreparedAnswers({
  view,
  audit,
  limiter,
}: {
  view: Pick<AskView, "metricsOf" | "blocksOf">;
  audit: AuditLog;
  limiter: Pick<RateLimiter, "take">;
}) {
  async function read(principal: Principal, requestId: string) {
    const taken = await limiter.take(principal);
    if (!taken.allowed)
      throw new ServiceError(
        429,
        "rate_limited",
        `Rate limited. Retry after ${String(taken.retryAfter)} s.`,
        taken.retryAfter,
      );
    const seen = await view.metricsOf(principal, requestId);
    const { blocks, masking } = await view.blocksOf(principal, seen);
    const list = renderList(blocks, seen.metrics);
    const metrics = new Map(
      seen.metrics.map((each) => [metricKey(each), each]),
    );
    const questions = PREPARED.flatMap(({ question, reply }) => {
      const given = reply(list);
      if (given === null) return [];
      const answer = resolve(given, list, question, unread(new Set()));
      const drawn = list.refs.blocks.get(given.block ?? "")?.metrics ?? [];
      const said: AskAnswer = shown(answer, metrics, drawn);
      return [{ question, answer: said }];
    });
    return { answer: { name: DEMO_NAME, questions }, masking };
  }
  return async (
    principal: Principal,
    requestId: string,
  ): Promise<z.infer<typeof preparedShape>> => {
    const record = (
      decision: "allow" | "deny",
      status: string,
      masking?: Parameters<AuditLog["record"]>[0]["masking"],
    ) =>
      audit
        .record({
          principal,
          requestId,
          action: "ask_prepared",
          resource,
          decision,
          status,
          ...(masking && { masking }),
        })
        .catch((cause: unknown) => {
          throw unavailable(cause);
        });
    const { answer, masking } = await read(principal, requestId).catch(
      async (cause: unknown) => {
        const error =
          cause instanceof ServiceError ? cause : unavailable(cause);
        await record("deny", error.code);
        throw error;
      },
    );
    await record("allow", "ok", masking);
    return answer;
  };
}
export type PreparedAnswers = ReturnType<typeof createPreparedAnswers>;
