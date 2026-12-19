import {
  bufferedQueryResponse,
  withQueryResponse,
} from "../http/query-response.js";
import { CHANNEL_REFUSALS } from "../services/alert-channel-read.js";
import type { createAlertChecks } from "../services/alert-checks.js";
import { jsonBody, callers } from "./validation.js";
import { MASKS } from "../services/masking.js";
import { linkTarget } from "../services/links.js";
import type { Context } from "hono";
import { alertCondition, expectedRange } from "../access/page-catalog.js";
import { Hono } from "hono";
import { z } from "zod";
import { answer } from "../admin/routes.js";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import { alertRuleNames } from "../services/alert-names.js";
import type { createAlertService } from "../services/alerts.js";
import { describe, validate, type RestEnv } from "./validation.js";
// Who may call these: any credential the resource takes
callers("any", "evaluate_alerts", "test_alert");

const input = z.strictObject({ rules: alertRuleNames });
const scalar = z.union([z.string(), z.boolean(), z.null()]);
export const alertsAnswer = z.object({
  alerts: z.array(
    z.object({
      rule: z.string(),
      when: alertCondition,
      expected: expectedRange.optional(),
      format: z.string().nullable(),
      severity: z.enum(["critical", "warning", "info"]),
      /** The rule's labels (labels.yml): they organize, never decide access. */
      labels: z.array(z.string()).optional(),
      metric: z.object({ metric: z.string(), dataset: z.string() }),
      period: z.object({ start: z.iso.date(), end: z.iso.date() }),
      groups: z.array(
        z.object({
          by: z.record(z.string(), scalar),
          value: z.string().nullable(),
          compared: z.string().nullable(),
          change: z.number().nullable(),
          triggered: z.boolean(),
        }),
      ),
      /** Fields a policy tag masks for the caller; a masked metric is null. */
      masked_fields: z
        .array(
          z.object({
            field: z.string(),
            tag: z.string(),
            mask: z.enum(MASKS).optional(),
          }),
        )
        .optional(),
    }),
  ),
});

export function alertRoutes(
  authenticate: Authenticate,
  resource: Resource,
  alerts: Pick<ReturnType<typeof createAlertService>, "evaluate">,
  checks: ReturnType<typeof createAlertChecks> | undefined,
  crossSite: (c: Context) => Response | null,
) {
  const routes = new Hono<RestEnv>();
  routes.get(
    "/alerts",
    async (c, next) => {
      c.set("principal", await authenticate(c, resource));
      return next();
    },
    describe("evaluate_alerts", "Evaluate alert rules", alertsAnswer),
    validate("query", input),
    (c) =>
      withQueryResponse(c.env, c.req.raw.signal, (responseSignal) =>
        answer(c, async () => {
          const alertsAnswer = await alerts.evaluate(
            c.get("principal"),
            c.req.valid("query").rules,
            undefined,
            responseSignal,
          );
          return bufferedQueryResponse(
            Buffer.from(JSON.stringify({ alerts: alertsAnswer })),
            {
              "content-type": "application/json",
              "cache-control": "no-store",
              "x-content-type-options": "nosniff",
            },
          );
        }),
      ),
  );
  if (checks)
    routes.post(
      "/alerts/:rule/test",
      async (c, next) => {
        c.set("principal", await authenticate(c, resource));
        return crossSite(c) ?? next();
      },
      describe(
        "test_alert",
        "Test an alert rule",
        z.object({
          failures: z.number().int().nonnegative(),
          /**
           * Each Slack channel the rule names: whether the alert would be sent
           * there now, or why nothing is. Empty with `as`.
           */
          channels: z.array(
            z.object({
              channel: z.string(),
              would_send: z.boolean(),
              refused: z.enum(CHANNEL_REFUSALS).nullable(),
            }),
          ),
          notifications: z.array(
            z.object({
              recipient: z.string(),
              /** Left out unless the caller may be told an address. */
              email: z.string().optional(),
              rule: z.string(),
              severity: z.string(),
              metric: z.string(),
              period: z.string(),
              group: z.record(z.string(), scalar),
              value: z.string().nullable(),
              change: z.number().nullable(),
              withheld: z.boolean(),
              link: z.string().nullable(),
              link_target: linkTarget,
              follow_up: z.string().nullable(),
            }),
          ),
        }),
      ),
      validate("param", z.object({ rule: z.string().min(1).max(128) })),
      jsonBody("Send a dry-run request.", "Use {dry_run:true}."),
      validate(
        "json",
        z.strictObject({ dry_run: z.literal(true), as: z.email().optional() }),
      ),
      (c) =>
        answer(c, async () =>
          c.json(
            await checks.test(
              c.get("principal"),
              c.get("requestId"),
              c.req.valid("param").rule,
              c.req.valid("json").as,
            ),
          ),
        ),
    );
  return routes;
}
