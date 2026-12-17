import type { Meaning } from "../shell/explained";
import type { Metric } from "./metric/queries";

/**
 * What a field a metric splits by is. `name` is a key of its Values block or
 * the field itself; a bare field is one of the metric's own dataset.
 */
export function breakdownMeaning(
  metric: Pick<Metric, "split_by_descriptions" | "values" | "dataset">,
  name: string,
  shown: string,
): Meaning | undefined {
  const field = metric.values?.breakdowns[name] ?? name;
  const found =
    metric.split_by_descriptions?.[
      field.includes(".") ? field : `${metric.dataset ?? ""}.${field}`
    ];
  return found && { name: found.label ?? shown, text: found.text };
}
