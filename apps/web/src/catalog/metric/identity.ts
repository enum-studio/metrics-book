export function isTemplateLibraryId(id: string): boolean {
  return id.startsWith("template:");
}

export function isMetricId(id: string): boolean {
  const kind = isTemplateLibraryId(id) ? id.split("/")[1] : id;
  return kind?.startsWith("metric:") === true;
}

export function qualifiedMetricName(dataset: string, metric: string) {
  return `${dataset.replace("/dataset:", "/metric:")}.${metric}`;
}

export function metricId(dataset: string, metric: string) {
  const name = qualifiedMetricName(dataset, metric);
  return isTemplateLibraryId(dataset) ? name : `metric:${name}`;
}

export function metricParams(id: string) {
  const name = id.replace(/^metric:/, "").replace("/metric:", "/dataset:");
  // A template's version may contain dots before the dataset's name begins.
  const namespace = name.indexOf("/dataset:");
  return splitMetricName(name, namespace === -1 ? 0 : namespace + 1);
}

export function splitMetricName(name: string, start = 0) {
  const split = name.indexOf(".", start);
  return { dataset: name.slice(0, split), metric: name.slice(split + 1) };
}
