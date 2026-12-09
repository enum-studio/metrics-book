import type { ScenarioError } from "@metrics-book/charts/scenario";
import { ServiceError } from "./service-error.js";

/**
 * A scenario's model or evaluation problem as the refusal a reader gets: the
 * block field it belongs to, the rule and a fix. The one conversion the page
 * read and the Markdown export share.
 */
export function scenarioRefusal(error: ScenarioError): ServiceError {
  return new ServiceError(400, "invalid_query", error.message, undefined, {
    field: error.field,
    ...(error.detail ?? {
      rule: "A scenario formula reads only names declared above it.",
      suggestion: "Run mb check to see the formula's fix.",
    }),
  });
}
