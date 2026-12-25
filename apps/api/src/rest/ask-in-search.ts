import { Hono, type Context } from "hono";
import { z } from "zod";
import { answer, credentialRefusal, describeAdmin } from "../admin/routes.js";
import type { AppEnv } from "../app.js";
import {
  askAnswerShape,
  askQuestionInput,
  askRatingInput,
  askReadInput,
  type Ask,
} from "../ask/service.js";
import {
  askLimitChangeInput,
  askLimitsShape,
  askOwnUseShape,
  type AskLimits,
} from "../ask/limits.js";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import { LIMITS_WRITE_SCOPE } from "../auth/scopes.js";
import {
  bufferedQueryResponse,
  withQueryResponse,
} from "../http/query-response.js";
import { callers } from "./validation.js";

// Who may call these: the limits, a person's own browser session or the CLI
// (createAskLimits in ask/limits.ts decides); asking, a browser session alone
// (createAsk in ask/service.ts). Mounted only where a project turns Ask AI on,
// so elsewhere they answer 404.
callers("own_sign_in", "get_ask_use", "get_ask_limits", "set_ask_limits");
callers("session", "ask", "read_ask_block", "rate_ask");

const NDJSON = "application/x-ndjson";
const rated = z.object({ rated: z.literal(true) }).meta({ id: "AskRated" });

export function askInSearchRoutes(
  authenticate: Authenticate,
  resource: Resource,
  limits: AskLimits,
  crossSite: (c: Context) => Response | null,
  ask: Ask,
) {
  const routes = new Hono<AppEnv>();
  const handle =
    (
      work: (
        principal: Awaited<ReturnType<Authenticate>>,
        c: Context<AppEnv>,
      ) => Promise<object>,
    ) =>
    async (c: Context<AppEnv>) => {
      const principal = await authenticate(c, resource);
      return (
        credentialRefusal(c, principal) ??
        crossSite(c) ??
        answer(c, async () =>
          c.json(await work(principal, c), 200, {
            "cache-control": "no-store",
          }),
        )
      );
    };
  routes.get(
    "/ask-in-search/use",
    describeAdmin(
      "get_ask_use",
      "Get your own use of Ask AI this month",
      200,
      handle((principal, c) => limits.ownUse(principal, c.get("requestId"))),
      { response: askOwnUseShape },
    ),
  );
  routes.get(
    "/ask-in-search/limits",
    describeAdmin(
      "get_ask_limits",
      "Get the limits of AI spend and what has been spent",
      200,
      handle((principal, c) => limits.get(principal, c.get("requestId"))),
      { response: askLimitsShape },
    ),
  );
  routes.put(
    "/ask-in-search/limits",
    describeAdmin(
      "set_ask_limits",
      "Change the limits of AI spend",
      200,
      handle(async (principal, c) =>
        limits.set(
          principal,
          c.get("requestId"),
          await c.req.json().catch(() => undefined),
        ),
      ),
      {
        response: askLimitsShape,
        body: askLimitChangeInput,
        scope: LIMITS_WRITE_SCOPE,
      },
    ),
  );
  routes.post(
    "/ask-in-search/ask",
    describeAdmin(
      "ask",
      "Ask a question and get the block that answers it",
      200,
      handle(async (principal, c) =>
        ask.ask(
          principal,
          await c.req.json().catch(() => undefined),
          c.get("requestId"),
        ),
      ),
      { response: askAnswerShape, body: askQuestionInput },
    ),
  );
  routes.post(
    "/ask-in-search/ask/read",
    describeAdmin(
      "read_ask_block",
      "Read the data of a new block",
      200,
      async (c: Context<AppEnv>) => {
        const principal = await authenticate(c, resource);
        const refused = credentialRefusal(c, principal) ?? crossSite(c);
        if (refused !== null) return refused;
        return withQueryResponse(c.env, c.req.raw.signal, (responseSignal) =>
          answer(c, async () => {
            const requestId = c.get("requestId");
            const { reader, path, input } = await ask.read(
              principal,
              await c.req.json().catch(() => undefined),
              requestId,
            );
            const started = await reader.start(
              principal,
              path,
              input,
              requestId,
            );
            const lines: string[] = [];
            await started.run((line) => {
              lines.push(`${JSON.stringify(line)}\n`);
            }, responseSignal ?? c.req.raw.signal);
            return bufferedQueryResponse(Buffer.from(lines.join("")), {
              "content-type": NDJSON,
              "cache-control": "no-store",
            });
          }),
        );
      },
      {
        response: z
          .string()
          .describe(
            "The block's parts, a JSON object a line, as a page read streams them.",
          ),
        mediaType: NDJSON,
        body: askReadInput,
      },
    ),
  );
  routes.post(
    "/ask-in-search/:id/rating",
    describeAdmin(
      "rate_ask",
      "Say whether your answer was right",
      200,
      handle(async (principal, c) => {
        await ask.rate(
          principal,
          c.req.param("id") ?? "",
          await c.req.json().catch(() => undefined),
          c.get("requestId"),
        );
        return { rated: true };
      }),
      { response: rated, body: askRatingInput },
    ),
  );
  return routes;
}
