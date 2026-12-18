import { type Context, Hono } from "hono";
import { answer, credentialRefusal, describeAdmin } from "../admin/routes.js";
import type { AppEnv } from "../app.js";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import { OPS_WRITE_SCOPE } from "../auth/oauth.js";
import { callers, invalidInput } from "../rest/validation.js";
import type { OpsChain } from "../services/ops-chain.js";
import { chainStartBody, chainStarted, chainStatus } from "./components.js";
import { opsGuards } from "./job-routes.js";
import { z } from "zod";

// Who may call these (createOpsAction in services/ops-action.ts decides): a person's browser session or the CLI holding ops:write.
callers("person", "ops_start_chain");
// A person's session, the CLI or a service account, never a declared app or a connector.
callers("no_app", "ops_chain");

const statusQuery = z.strictObject({ id: z.tuple([z.uuid()]).optional() });

/** GET and POST /api/v1/ops/chain (docs/specs/2026-12-18-run-now.md, S7). */
export function opsChainRoutes(
  authenticate: Authenticate,
  resource: Resource,
  sessionCookie: string,
  chain: OpsChain,
): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();
  const { credential, context, queueSite, readSite, writeBody } = opsGuards(
    authenticate,
    resource,
    sessionCookie,
  );
  const refused = (c: Context<AppEnv>, error: z.ZodError, rule: string) => {
    const [issue] = error.issues;
    const at =
      issue?.code === "unrecognized_keys" ? issue.keys.slice(0, 1) : [];
    const field = [...(issue?.path ?? []), ...at].join(".");
    return invalidInput(c, field === "" ? "input" : field, null, rule);
  };
  routes.get(
    "/chain",
    credential,
    readSite,
    describeAdmin(
      "ops_chain",
      "Get the newest run of the whole chain",
      200,
      (c) =>
        answer(c, async () => {
          const unknown = credentialRefusal(c, c.get("principal"));
          if (unknown) return unknown;
          const query = statusQuery.safeParse(c.req.queries());
          if (!query.success)
            return refused(c, query.error, "Send no query, or one id.");
          return c.json(await chain.status(context(c), query.data.id?.[0]));
        }),
      {
        response: chainStatus,
        description:
          "Its state, and what starting a run would need confirmed now. With `id`, that one chain request.",
        parameters: [
          {
            in: "query",
            name: "id",
            required: false,
            schema: { type: "string", format: "uuid" },
          },
        ],
      },
    ),
  );
  routes.post(
    "/chain",
    credential,
    queueSite,
    describeAdmin(
      "ops_start_chain",
      "Start a run of the whole chain",
      200,
      (c) =>
        answer(c, async () => {
          const unknown = credentialRefusal(c, c.get("principal"));
          if (unknown) return unknown;
          const input = await writeBody(c);
          if (input instanceof Response) return input;
          if (new URL(c.req.url).search !== "")
            return invalidInput(c, "query", null, "No query is accepted.");
          const body = chainStartBody.safeParse(input.body);
          if (!body.success)
            return refused(
              c,
              body.error,
              "Send {}, or confirm with replaces and rollback_run.",
            );
          return c.json(
            await chain.start(context(c), body.data.confirm ?? {}),
            202,
          );
        }),
      {
        response: chainStarted,
        body: chainStartBody,
        scope: OPS_WRITE_SCOPE,
        accepted: true,
        description:
          "Loads every source, rebuilds the models and publishes the reports, which checks the alert rules and starts the syncs that follow a publish. Answers 202 before it runs. One run is pending or running at a time, and the project limits the runs of a day.",
      },
    ),
  );
  return routes;
}
