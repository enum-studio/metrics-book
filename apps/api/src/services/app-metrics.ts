import type { ProjectApp } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import type { Logger } from "../log.js";
import type { CatalogService } from "./catalog.js";

/** A metric's or field's name in words, where the catalog gives it none. */
export const inWords = (name: string) => {
  const words = name.slice(name.lastIndexOf(".") + 1).replaceAll("_", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
};

/** The value of a metric's `<key>:` tag, such as its unit or direction. */
export const tagValue = (tags: readonly string[], key: string) =>
  tags.find((tag) => tag.startsWith(`${key}:`))?.slice(key.length + 1) ?? null;

/** One metric of an app's reads, as the shell words it for `mb.format`, `mb.change` and `mb.metricName`. */
export type AppMetric = {
  dataset: string;
  name: string;
  label: string;
  short_name?: string;
  /** The sentence our card shows. */
  text: string;
  format: string | null;
  unit: string | null;
  /** Which way is good: `higher_is_better`, `lower_is_better` or nothing said. */
  direction: string | null;
};

/**
 * Each app as the menu shows it, with the metrics of the reads the person holds,
 * in the words a drawn block is given (`drawnMetrics`): a metric they may not
 * see is left out, and nothing says so. One catalog lookup for all the apps,
 * and none where no app has a read of a metric.
 */
export async function withAppMetrics<
  Shown extends {
    name: string;
    reads: readonly string[];
    paused?: unknown;
  },
>(
  shown: readonly Shown[],
  /** The project's apps, for the metrics their reads name. */
  project: readonly ProjectApp[],
  principal: Principal,
  catalog: Pick<CatalogService, "drawnMetrics">,
  logger?: Logger,
): Promise<(Shown & { metrics: AppMetric[] })[]> {
  const declared = new Map(project.map((app) => [app.name, app]));
  const asked = shown.map((app) => {
    const reads = declared.get(app.name)?.reads ?? {};
    // A paused app's frame is not drawn.
    const held = app.paused === undefined ? app.reads : [];
    return new Map(
      held.flatMap((name) =>
        (reads[name]?.metrics ?? []).map(
          ({ dataset, metric }) =>
            [`${dataset}.${metric}`, { dataset, metric }] as const,
        ),
      ),
    );
  });
  const keys = [...new Set(asked.flatMap((each) => [...each.keys()]))].sort();
  const words =
    keys.length === 0
      ? {}
      : await catalog.drawnMetrics(principal, keys).catch((error: unknown) => {
          // Not decided: the menu comes without them, never with metrics
          // nobody has ruled on.
          logger?.warn("an app's metric words are not decided", {
            error: error instanceof Error ? error.message : "failed",
          });
          return {};
        });
  return shown.map((app, index) => ({
    ...app,
    metrics: [...(asked[index] ?? [])].flatMap(([key, { dataset, metric }]) => {
      const said = Object.hasOwn(words, key) ? words[key] : undefined;
      if (said === undefined) return [];
      return [
        {
          dataset,
          name: metric,
          label: said.label ?? inWords(metric),
          ...(said.short_name !== undefined && {
            short_name: said.short_name,
          }),
          text: said.text,
          format: said.format,
          unit: tagValue(said.tags, "unit"),
          direction: tagValue(said.tags, "direction"),
        },
      ];
    }),
  }));
}
