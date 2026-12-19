import { stringify } from "yaml";
import { z } from "zod";
import {
  alertCondition,
  alertMaxMessages,
  namedAlertRecipient,
  sharedAlertName,
} from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import type { CatalogService } from "./catalog.js";
import { notFound, ServiceError } from "./service-error.js";

const projectName = z.string().regex(/^[a-z][a-z0-9_]{0,127}$/u);
export const alertRuleDraftInput = z.strictObject({
  name: projectName
    .pipe(sharedAlertName)
    .describe("Rule name, which becomes alerts/<name>.yml."),
  metric: z
    .string()
    .min(1)
    .max(200)
    .describe("Metric name or id from get_metric."),
  when: alertCondition.refine(
    (condition) => !("change" in condition) || condition.change.length <= 64,
    "Use a signed percentage of at most 64 characters.",
  ),
  grain: z
    .enum(["day", "week", "month"])
    .describe("Metric period to evaluate."),
  severity: z.enum(["info", "warning", "critical"]).default("warning"),
  notify_me: z
    .boolean()
    .optional()
    .describe("Also select the signed-in person."),
  notify: z
    .array(z.union([projectName, namedAlertRecipient]))
    .max(16)
    .refine(
      (roles) => new Set(roles).size === roles.length,
      "Choose each recipient once.",
    )
    .optional()
    .describe(
      "Choose owner for the metric business owner, project role names or person:<id> for active people.",
    ),
  max_messages: alertMaxMessages
    .nullable()
    .optional()
    .describe(
      "At most count emails and count Slack messages per day, week or month to each person or channel. The inbox keeps every value. Omit for no limit.",
    ),
});
type AlertRuleDraftInput = z.infer<typeof alertRuleDraftInput>;

export async function draftAlertRule(
  catalog: Pick<CatalogService, "getMetric">,
  principal: Principal,
  input: AlertRuleDraftInput,
) {
  if (principal.kind !== "person" || principal.impersonation)
    throw new ServiceError(
      403,
      "forbidden",
      "Use your own MCP sign-in to draft an alert.",
    );
  const metric = await catalog.getMetric(principal, { name: input.metric });
  const dataset = projectName.safeParse(metric.dataset);
  const measure = projectName.safeParse(metric.name);
  if (
    !dataset.success ||
    !measure.success ||
    metric.id !== `metric:${dataset.data}.${measure.data}`
  )
    throw notFound("metric_not_found");

  const path = `alerts/${input.name}.yml`;
  const notify = [
    ...new Set([
      ...(input.notify ?? (input.notify_me ? [] : ["owner"])),
      ...(input.notify_me
        ? [namedAlertRecipient.parse(`person:${principal.id}`)]
        : []),
    ]),
  ];
  if (notify.length === 0 || notify.length > 16)
    throw new ServiceError(
      400,
      "invalid_body",
      "Select between one and sixteen recipients.",
      undefined,
      { field: "notify" },
    );
  const yaml = stringify({
    metric: `${dataset.data}.${measure.data}`,
    when: input.when,
    grain: input.grain,
    severity: input.severity,
    notify,
    ...(input.max_messages && { max_messages: input.max_messages }),
  });
  return {
    status: "draft",
    path,
    yaml,
    activation_steps: [
      `In the project's Git checkout, add ${path}. Review any existing file at that path before replacing it.`,
      ...("outside" in input.when
        ? [
            "Set the metric's expected range in semantic/metric_values.yml if it is missing.",
          ]
        : []),
      "Run mb check from the project root to validate the declaration and project references.",
      "Submit the change for review and deploy the reviewed project.",
      `After deployment, an administrator can preview impact without sending notifications with mb alerts test ${input.name} --dry-run --json.`,
      "Recipients can choose delivery channels in Settings > Notifications.",
    ],
  };
}
