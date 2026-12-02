export type MetricNotify = readonly ("owner" | "followers")[];

export function metricRecipients(
  owner: string | null,
  followers: readonly string[],
  notify: MetricNotify,
): string[] {
  return [
    ...new Set([
      ...(notify.includes("owner") && owner !== null ? [owner] : []),
      ...(notify.includes("followers") ? followers : []),
    ]),
  ];
}
