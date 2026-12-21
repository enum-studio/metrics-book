import { z } from "zod";
import {
  type CatalogGraph,
  type GraphNode,
  visibilityKey,
} from "./catalog-graph.js";
import { catalogStamp, type CatalogStamp } from "./catalog-shapes.js";
import type { CatalogVisibility } from "./visibility.js";

/** Most models one page of a folder or a model list holds. */
export const MODEL_LIST_LIMIT = 200;
export const MODEL_LIST_DEFAULT = 100;
export const MODEL_FILTERS = ["failing", "not_built", "undocumented"] as const;
export type ModelFilter = (typeof MODEL_FILTERS)[number];

/** What MODELS_STATEMENT answers. */
export type ModelNodeRow = {
  id: string;
  name: string;
  label: string | null;
  layer: string;
  description: string | null;
  template: string | null;
  path: string | null;
  materialization: string | null;
  unique_id: string | null;
  can_describe_all: boolean;
};
/** What MODEL_BUILDS_STATEMENT answers; not asked for a caller who may not see builds. */
export type ModelBuildRow = {
  id: string;
  last_run_at: Date | null;
  last_built_at: Date | null;
  built_in_last_run: boolean | null;
  stopped_in_last_run: boolean;
  passed: number | null;
  failed: number | null;
};
const timestamp = z.iso.datetime();
const health = {
  failing_count: z.number().int().nonnegative(),
  not_built_count: z.number().int().nonnegative(),
  undocumented_count: z.number().int().nonnegative(),
};
export const catalogModel = z.object({
  id: z.string(),
  name: z.string(),
  label: z.string().nullable(),
  /** The first sentence of the description, as the catalog tree shows it. */
  description: z.string().nullable(),
  layer: z.string(),
  materialization: z.string().nullable(),
  from_template: z.boolean(),
  /** The folder the model's file sits in, from the dbt project's root. */
  folder: z.string(),
  /** The model's file from the dbt project's root. */
  file: z.string(),
  /** When the model was last built; null when never or not the caller's to see. */
  last_built_at: timestamp.nullable(),
  /** Whether the last run built it; null without a last run the caller may see. */
  built_in_last_run: z.boolean().nullable(),
  /** The counted tests' results in the model's last build (see COUNTED_TEST). */
  tests: z
    .object({
      passed: z.number().int().nonnegative(),
      failed: z.number().int().nonnegative(),
    })
    .nullable(),
  failing: z.boolean(),
  /**
   * The last run tried the model and it failed or was skipped for a failure
   * before it, or no run ever built it. A model the last run left alone, as
   * a run that builds only what changed does, is not counted.
   */
  not_built: z.boolean(),
  undocumented: z.boolean(),
  /** How many metrics the caller sees read the model. */
  metric_count: z.number().int().nonnegative(),
});
export type CatalogModel = z.infer<typeof catalogModel>;

const projectSummary = z.object({
  model_count: z.number().int().nonnegative(),
  folder_count: z.number().int().nonnegative(),
  package_count: z.number().int().nonnegative(),
  /** Models the caller sees whose file is not the caller's to see: in no folder. */
  unplaced_count: z.number().int().nonnegative(),
  last_run_at: timestamp.nullable(),
  ...health,
});

/** How many folders sit directly in a folder, counting only folders that hold a model the caller sees. */
const folderCount = z.number().int().nonnegative();

const folderSummary = z.object({
  name: z.string(),
  path: z.string(),
  model_count: z.number().int().nonnegative(),
  folder_count: folderCount,
  ...health,
  /** The one layer of every model at or below it, else null. */
  layer: z.string().nullable(),
  /** True for a dbt package's folder (dbt_packages/ or packages/ at the root). */
  package: z.boolean(),
  /**
   * The first paragraph of the folder's README.md as plain text, at most 300
   * characters; null when the folder has no README.
   */
  description: z.string().nullable(),
});

export const modelFolderAnswer = z.object({
  path: z.string(),
  /**
   * The README.md of the folder at `path`, as Markdown: what the project
   * writes to describe the folder. Null for the project's root, for a folder
   * without one, for a folder that holds no model the caller sees, and on a
   * page of models after the first.
   */
  readme: z.string().nullable(),
  model_count: z.number().int().nonnegative(),
  folder_count: folderCount,
  ...health,
  folders: z.array(folderSummary),
  /**
   * Every folder below `path` at any depth, by path, when asked with
   * `descendants=true`: one answer draws the whole folder tree.
   */
  descendants: z.array(folderSummary).optional(),
  models: z.array(catalogModel),
  next_offset: z.number().int().nonnegative().nullable(),
  project: projectSummary,
  catalog: catalogStamp,
});
export type ModelFolderAnswer = z.infer<typeof modelFolderAnswer>;

export const modelListAnswer = z.object({
  models: z.array(catalogModel),
  /** Every model that matched, across all pages. */
  total: z.number().int().nonnegative(),
  next_offset: z.number().int().nonnegative().nullable(),
  catalog: catalogStamp,
});
export type ModelListAnswer = z.infer<typeof modelListAnswer>;

/** The pages of the book that show a metric this model feeds. */
export const modelPagesAnswer = z.object({
  pages: z.array(
    z.object({
      path: z.string(),
      title: z.string(),
      kind: z.enum(["dashboard", "guide"]),
    }),
  ),
});
export type ModelPagesAnswer = z.infer<typeof modelPagesAnswer>;

/** A model the caller sees, with its file when the caller may see it. */
export type PlacedModel = CatalogModel & {
  /** The full description as the caller may read it, for search. */
  text: string;
};

const PACKAGE_ROOTS = new Set(["dbt_packages", "packages"]);
const below = (folder: string, path: string) =>
  path === "" || folder === path || folder.startsWith(`${path}/`);

function healthOf(models: readonly CatalogModel[]) {
  return {
    failing_count: models.filter((model) => model.failing).length,
    not_built_count: models.filter((model) => model.not_built).length,
    undocumented_count: models.filter((model) => model.undocumented).length,
  };
}

/** The folders directly in `path` that hold a model, at any depth below them. */
function childFolders(models: readonly CatalogModel[], path: string) {
  return new Set(
    models
      .filter((model) => model.folder !== path && below(model.folder, path))
      .map(
        (model) =>
          model.folder.slice(path === "" ? 0 : path.length + 1).split("/")[0] ??
          "",
      ),
  );
}

function page<T>(items: readonly T[], offset: number, limit: number) {
  return {
    items: items.slice(offset, offset + limit),
    next_offset: offset + limit < items.length ? offset + limit : null,
  };
}

/** A stored README: the whole text only where the caller asked for that folder. */
export type FolderReadme = { readme: string | null; summary: string | null };

/** A model as the wire carries it, without the text kept for search. */
const bare = (model: PlacedModel): CatalogModel => catalogModel.parse(model);

const byName = (left: CatalogModel, right: CatalogModel) =>
  left.name < right.name
    ? -1
    : left.name > right.name
      ? 1
      : left.id < right.id
        ? -1
        : left.id > right.id
          ? 1
          : 0;

/** A folder's counts from the models at or below it. */
function summary(
  path: string,
  held: readonly CatalogModel[],
  readmes: ReadonlyMap<string, FolderReadme>,
) {
  const layers = new Set(held.map((model) => model.layer));
  const name = path.split("/").at(-1) ?? path;
  return {
    name,
    path,
    model_count: held.length,
    folder_count: childFolders(held, path).size,
    ...healthOf(held),
    layer: layers.size === 1 ? ([...layers][0] ?? null) : null,
    package: !path.includes("/") && PACKAGE_ROOTS.has(name),
    description: readmes.get(path)?.summary ?? null,
  };
}

/**
 * Every folder below `path` that holds a model at any depth, by path. It is
 * not paged: each model adds at most one folder per level of its path, so
 * the list is bounded by the models the caller may see times their path
 * depth, and the route already reads those models in full.
 */
function descendantsOf(
  inside: readonly CatalogModel[],
  path: string,
  readmes: ReadonlyMap<string, FolderReadme>,
) {
  const held = new Map<string, CatalogModel[]>();
  const start = path === "" ? 0 : path.split("/").length;
  for (const model of inside) {
    if (model.folder === path) continue;
    const parts = model.folder.split("/");
    for (let depth = start + 1; depth <= parts.length; depth++) {
      const folder = parts.slice(0, depth).join("/");
      const list = held.get(folder);
      if (list === undefined) held.set(folder, [model]);
      else list.push(model);
    }
  }
  return [...held]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([folder, models]) => summary(folder, models, readmes));
}

/** One folder: its counts, its child folders and a page of its own models. */
export function modelFolder(
  models: readonly PlacedModel[],
  input: {
    path: string;
    offset: number;
    limit: number;
    unplaced: number;
    lastRunAt: string | null;
    descendants?: boolean;
    /** Each model folder's README by its path; a folder shows its own only when it holds a model the caller sees. */
    readmes: ReadonlyMap<string, FolderReadme>;
  },
  catalog: CatalogStamp,
): ModelFolderAnswer {
  const { path } = input;
  const { readmes } = input;
  const inside = models.filter((model) => below(model.folder, path));
  const children = Map.groupBy(
    inside.filter((model) => model.folder !== path),
    (model) =>
      model.folder.slice(path === "" ? 0 : path.length + 1).split("/")[0] ?? "",
  );
  const own = inside.filter((model) => model.folder === path).sort(byName);
  const shown = page(own, input.offset, input.limit);
  const folders = new Set<string>();
  for (const model of models) {
    const parts = model.folder.split("/");
    for (let depth = 1; depth <= parts.length; depth++)
      if (parts[0] !== "") folders.add(parts.slice(0, depth).join("/"));
  }
  return modelFolderAnswer.parse({
    path,
    readme:
      path !== "" && inside.length > 0
        ? (readmes.get(path)?.readme ?? null)
        : null,
    model_count: inside.length,
    folder_count: childFolders(inside, path).size,
    ...healthOf(inside),
    folders: [...children]
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([name, held]) =>
        summary(path === "" ? name : `${path}/${name}`, held, readmes),
      ),
    ...(input.descendants === true && {
      descendants: descendantsOf(inside, path, readmes),
    }),
    models: shown.items.map(bare),
    next_offset: shown.next_offset,
    project: {
      model_count: models.length,
      folder_count: folders.size,
      package_count: [
        ...new Set(
          models
            .map((model) => model.folder.split("/"))
            .filter(([root]) => root !== undefined && PACKAGE_ROOTS.has(root))
            .map(([, name]) => name ?? ""),
        ),
      ].length,
      unplaced_count: input.unplaced,
      last_run_at: input.lastRunAt,
      ...healthOf(models),
    },
    catalog,
  });
}

/** A page of the models at or below `path` that match `q` and `only`, by folder then name. */
export function modelList(
  models: readonly PlacedModel[],
  input: {
    q?: string;
    only?: ModelFilter;
    path?: string;
    offset: number;
    limit: number;
  },
  catalog: CatalogStamp,
): ModelListAnswer {
  const words = input.q?.toLowerCase().split(/\s+/u).filter(Boolean) ?? [];
  const matched = models
    .filter(
      (model) =>
        below(model.folder, input.path ?? "") &&
        (input.only === undefined ||
          (input.only === "failing" && model.failing) ||
          (input.only === "not_built" && model.not_built) ||
          (input.only === "undocumented" && model.undocumented)) &&
        words.every((word) =>
          [model.name, model.label ?? "", model.text, model.file].some(
            (field) => field.toLowerCase().includes(word),
          ),
        ),
    )
    .sort(
      (left, right) =>
        (left.folder < right.folder
          ? -1
          : left.folder > right.folder
            ? 1
            : 0) || byName(left, right),
    );
  const shown = page(matched, input.offset, input.limit);
  return modelListAnswer.parse({
    models: shown.items.map(bare),
    total: matched.length,
    next_offset: shown.next_offset,
    catalog,
  });
}

/**
 * The metrics the caller sees that read each dbt model: through a semantic
 * model that reads it, by the model or one of its fields. The way there goes
 * only through nodes the caller sees, as lineage does. Read from the kept
 * graph, once per visibility.
 */
export function modelMetrics(
  graph: CatalogGraph,
  allowed: CatalogVisibility,
): ReadonlyMap<string, ReadonlySet<GraphNode>> {
  return graph.kept(`metrics by model\u0000${visibilityKey(allowed)}`, () => {
    const visible = graph.visible(allowed);
    const seen = new Set(visible.map((node) => node.id));
    const metrics = new Map(
      visible
        .filter(
          (node) =>
            node.kind === "metric" &&
            !node.hidden &&
            !node.id.startsWith("template:"),
        )
        .map((node) => [node.id, node]),
    );
    const below = (id: string, type: string) =>
      (graph.down.get(id) ?? []).filter((edge) => edge.type === type);
    const read = new Map<string, ReadonlySet<GraphNode>>();
    for (const model of graph.nodes) {
      if (model.kind !== "dbt_model") continue;
      const found = new Set<GraphNode>();
      for (const reads of below(model.id, "reads")) {
        if (reads.level !== "table" || !seen.has(reads.child)) continue;
        for (const owner of [
          reads.child,
          ...below(reads.child, "contains")
            .map((edge) => edge.child)
            .filter((id) => seen.has(id)),
        ])
          for (const uses of below(owner, "uses")) {
            const metric = metrics.get(uses.child);
            if (metric !== undefined) found.add(metric);
          }
      }
      if (found.size > 0) read.set(model.id, found);
    }
    return read;
  });
}

/** How many metrics the caller sees read each dbt model. */
export const metricsByModel = (
  graph: CatalogGraph,
  allowed: CatalogVisibility,
): ReadonlyMap<string, number> =>
  new Map(
    [...modelMetrics(graph, allowed)].map(([id, found]) => [id, found.size]),
  );

/** The caller's placed models from MODELS_STATEMENT rows, and how many it sees but may not place. */
export function placeModels(
  rows: readonly ModelNodeRow[],
  options: {
    /** Each model's build, by id; empty when the caller may not see builds. */
    builds: ReadonlyMap<string, ModelBuildRow>;
    /**
     * The model's file from dbt_project.yml when the caller may see it,
     * else undefined: the catalog tree's rule and path check.
     */
    fileOf: (row: ModelNodeRow) => string | undefined;
    text: (value: string | null, id: string) => string | null;
    /**
     * The model's one-line summary from its stored description, redacted once:
     * never from `text`, which is already redacted.
     */
    summary: (value: string | null, id: string) => string;
    metrics: ReadonlyMap<string, number>;
  },
): { models: PlacedModel[]; unplaced: number; lastRunAt: string | null } {
  const models: PlacedModel[] = [];
  let unplaced = 0;
  let lastRunAt: string | null = null;
  for (const row of rows) {
    const build = options.builds.get(row.id);
    lastRunAt ??= build?.last_run_at?.toISOString() ?? null;
    const file = options.fileOf(row);
    if (file === undefined) {
      unplaced++;
      continue;
    }
    const text = options.text(row.description, row.id) ?? "";
    const description = options.summary(row.description, row.id) || null;
    const tests =
      build === undefined || build.passed === null || build.failed === null
        ? null
        : { passed: build.passed, failed: build.failed };
    models.push({
      id: row.id,
      name: row.name,
      label: row.label,
      description,
      layer: row.layer,
      materialization: row.materialization,
      from_template: row.template !== null,
      folder: file.split("/").slice(0, -1).join("/"),
      file,
      last_built_at: build?.last_built_at?.toISOString() ?? null,
      built_in_last_run: build?.built_in_last_run ?? null,
      tests,
      failing: (tests?.failed ?? 0) > 0,
      // A run inlines an ephemeral model where it is read and builds none.
      not_built:
        build !== undefined &&
        build.last_run_at !== null &&
        row.materialization !== "ephemeral" &&
        (build.stopped_in_last_run || build.last_built_at === null),
      undocumented: text.trim() === "",
      metric_count: options.metrics.get(row.id) ?? 0,
      text,
    });
  }
  return { models, unplaced, lastRunAt };
}
