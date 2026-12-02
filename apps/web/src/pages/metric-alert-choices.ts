import { inputsOf, metricRef, metricRefs } from "./blocks/types";
import type { Page } from "./data";

export function pageAlertChoices(page: Page) {
  const names = new Set<string>();
  const areas = new Set<string>();
  const addMetric = ({
    dataset,
    metric,
  }: {
    dataset: string;
    metric: string;
  }) => {
    names.add(`${dataset}.${metric}`);
  };

  for (const { blocks } of page.sections) {
    for (const block of blocks) {
      for (const [kind, definition] of Object.entries(block)) {
        const inputs = inputsOf(definition);
        const metric = metricRef(inputs.metric);
        if (metric) addMetric(metric);
        metricRefs(inputs.metrics).forEach(addMetric);
        metricRefs(inputs.columns).forEach(addMetric);

        if (kind !== "metrics" || typeof inputs.area !== "string") continue;
        const area = page.areas?.find(({ name }) => name === inputs.area);
        if (area?.metrics) area.metrics.forEach(addMetric);
        else if (area) areas.add(area.name);
      }
    }
  }
  return { names: [...names], areas: [...areas] };
}
