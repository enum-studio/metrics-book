import { onlyForPeople, runResources, runsOf } from "../access/action-runs.js";
import {
  type AccessResource,
  type Authorizer,
  DuplicateResource,
} from "../access/authorize.js";
import type { ReportVisibility } from "./reports.js";
import {
  type CatalogAction,
  type CatalogPage,
  type PageCatalog,
  pageResourcesOf,
} from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import { type DatasetCatalog, unavailable } from "./query.js";

/** Cerbos refuses a check with more resources than this (its default limit). */
export const CHUNK = 50;

/** One decision per resource, asked in batches of CHUNK all at once; Cerbos failing rejects. */
export async function authorizeInChunks(
  authorizer: Authorizer,
  principal: Principal,
  action: Parameters<Authorizer["authorize"]>[1],
  resources: AccessResource[],
): Promise<boolean[]> {
  const batches: AccessResource[][] = [];
  for (let start = 0; start < resources.length; start += CHUNK)
    batches.push(resources.slice(start, start + CHUNK));
  const decisions = await Promise.all(
    batches.map((batch) => authorizer.authorize(principal, action, batch)),
  );
  return decisions.flat();
}

/**
 * Which of these actions the caller may run, their data and their rows aside. An
 * action with a choice from a read is theirs only with that read, looked up in `all`,
 * every action of the project: one that is not there is offered to nobody. A press is
 * held to it whatever this says.
 */
export const mayRunEach = async (
  ...asked: Parameters<typeof runQuestions>
): Promise<boolean[]> => runQuestions(...asked)();

/**
 * The questions of `mayRunEach`, asked once the answer is called: an action that cannot
 * be asked about throws here, before anything beside it was asked.
 */
export function runQuestions(
  authorizer: Authorizer,
  principal: Principal,
  actions: readonly CatalogAction[],
  all: readonly CatalogAction[],
): () => Promise<boolean[]> {
  // Two operations may ask for one permission, and Cerbos takes each id once. The
  // project's own actions are asked apart, since an app's are asked something else.
  // An assistant is asked about each action by name, so where two share a
  // permission the second goes in a batch of its own.
  const byName = authorizer.forAssistant?.(principal) === true;
  const batches: {
    runs: ReturnType<typeof runsOf>;
    same: Map<string, AccessResource>;
  }[] = [];
  const wanted = actions.map((action) => {
    if (onlyForPeople(principal, action)) return undefined;
    const reads: CatalogAction[] = [];
    for (const { options_from: from } of action.fields) {
      if (from === undefined) continue;
      const read = all.find((each) => each.name === from.action);
      if (read === undefined || onlyForPeople(principal, read))
        return undefined;
      reads.push(read);
    }
    return [action, ...reads].flatMap((each) => {
      const runs = runsOf(each);
      return runResources(each, principal).map((resource) => {
        const key = `${resource.kind}\0${resource.id}`;
        let batch = batches.find((other) => {
          const held = other.same.get(key);
          return (
            other.runs === runs &&
            (!byName ||
              held === undefined ||
              held.asking?.action?.name === resource.asking?.action?.name)
          );
        });
        if (batch === undefined) {
          batch = { runs, same: new Map() };
          batches.push(batch);
        }
        batch.same.set(key, resource);
        return { same: batch.same, key };
      });
    });
  });
  return async () => {
    const allowed = new Map(
      await Promise.all(
        batches.map(async ({ runs, same }) => {
          const decisions = await authorizeInChunks(
            authorizer,
            principal,
            runs,
            [...same.values()],
          );
          const yes = [...same.keys()].filter(
            (_, index) => decisions[index] === true,
          );
          return [same, new Set(yes)] as const;
        }),
      ),
    );
    return wanted.map(
      (each) =>
        each?.every(({ same, key }) => allowed.get(same)?.has(key) === true) ===
        true,
    );
  };
}

/**
 * One decision per group of resources, true only when Cerbos allows the
 * action on every resource in it. A page's group is the page and, for a sub
 * page, its parent (`pageResourcesOf`).
 */
export async function authorizeEach(
  authorizer: Authorizer,
  principal: Principal,
  action: string,
  groups: readonly AccessResource[][],
): Promise<boolean[]> {
  // A parent shared by several sub pages is asked about once: Cerbos takes
  // each kind and id once in a batch.
  const key = (resource: AccessResource) => `${resource.kind}\0${resource.id}`;
  const unique = new Map(
    groups.flat().map((resource) => [key(resource), resource]),
  );
  const decisions = await authorizeInChunks(authorizer, principal, action, [
    ...unique.values(),
  ]);
  const allowed = new Map(
    [...unique.keys()].map((name, index) => [name, decisions[index] === true]),
  );
  return groups.map(
    (group) =>
      group.length > 0 &&
      group.every((resource) => allowed.get(key(resource)) === true),
  );
}

/**
 * The datasets principal may describe, sorted. A request asks this once and
 * hands the list to everything that filters (the dataset list, search,
 * lineage), so one request has one answer. It asks Cerbos about every dataset
 * in batches of CHUNK, all at once; a dataset the catalog cannot give attributes for is not
 * listed. Cerbos, or the catalog, failing answers 503 and never a list.
 */
export async function visibleDatasets(
  authorizer: Authorizer,
  catalog: DatasetCatalog,
  principal: Principal,
  action = "describe",
): Promise<string[]> {
  const scope = principal.page_export;
  const permitted =
    scope === undefined
      ? undefined
      : new Set(
          action === "query"
            ? [
                ...scope.query_datasets,
                ...Object.values(scope.record_sources).flat(),
              ]
            : scope.catalog_datasets,
        );
  const names = catalog
    .names()
    .filter((name) => !permitted || permitted.has(name));
  try {
    // A repeat would list a dataset twice: Cerbos refuses one inside a batch
    // but cannot see one across batches.
    if (new Set(names).size !== names.length) throw new DuplicateResource();
    const batches: string[][] = [];
    for (let start = 0; start < names.length; start += CHUNK)
      batches.push(names.slice(start, start + CHUNK));
    // Submit together rather than serially multiplying batch latency. Each
    // batch has its own bounded queue wait and call deadline; any failure refuses the list.
    const visible = await Promise.all(
      batches.map(async (batch) => {
        const asked: AccessResource[] = [];
        for (const name of batch) {
          const attr = await catalog.attributes(name);
          if (attr !== null) asked.push({ kind: "dataset", id: name, attr });
        }
        const allowed = await authorizer.authorize(principal, action, asked);
        return asked
          .filter((_, index) => allowed[index] === true)
          .map((resource) => resource.id);
      }),
    );
    const result = visible.flat().sort();
    if (action === "describe") await principal.observePreviewCatalog?.(result);
    return result;
  } catch (error) {
    // As decide does: whatever stopped the answer, the dataset is not visible.
    throw unavailable(error);
  }
}

/**
 * The pages the caller may open, a sub page only with its parent: the same
 * decision as opening each. A print or preview lists none, as it lists no
 * report. Cerbos failing answers 503 and never a list.
 */
export async function visiblePages(
  authorizer: Authorizer,
  catalog: Pick<PageCatalog, "shell" | "pages">,
  principal: Principal,
): Promise<CatalogPage[]> {
  if (principal.page_export || principal.observePreviewCatalog) return [];
  try {
    const decisions = await authorizeEach(
      authorizer,
      principal,
      "view",
      catalog.pages.map(pageResourcesOf(catalog)),
    );
    return catalog.pages.filter((_, index) => decisions[index] === true);
  } catch (cause) {
    // Whatever stopped the answer, no page is visible.
    throw unavailable(cause);
  }
}

/** Both lists are decided once before a catalog snapshot is read. */
export type CatalogVisibility = readonly [
  datasets: string[],
  reports: string[],
];
export async function visibleCatalog(
  authorizer: Authorizer,
  catalog: DatasetCatalog,
  reports: ReportVisibility | undefined,
  principal: Principal,
): Promise<CatalogVisibility> {
  if (principal.page_export || principal.observePreviewCatalog)
    return [await visibleDatasets(authorizer, catalog, principal), []];
  if (reports === undefined)
    throw unavailable(new Error("report visibility is not configured"));
  return Promise.all([
    visibleDatasets(authorizer, catalog, principal),
    reports.visibleReportIds(principal),
  ]);
}

type AskedOf = {
  entity?: string | undefined;
  fields?: readonly { of?: string | undefined }[] | undefined;
};

/** The entities an action's datasets are asked for: its own, and each a row is picked from. */
export const entitiesOf = ({ entity, fields = [] }: AskedOf): string[] =>
  [entity, ...fields.map(({ of }) => of)].filter((each) => each !== undefined);

/**
 * The declared actions a principal is offered, as every screen is: Cerbos
 * allows `run` on the action, and they may `query` every dataset that holds its
 * entity and the rows it picks. `entities` are the entities that pass the
 * second. Running one is decided again, on the record it names.
 */
export function offeredActions<T extends AskedOf>(
  actions: readonly T[],
  decisions: readonly boolean[],
  entities: ReadonlySet<string>,
): T[] {
  // One about nothing the warehouse holds has no entity to see.
  return actions.filter(
    (action, index) =>
      decisions[index] === true &&
      entitiesOf(action).every((entity) => entities.has(entity)),
  );
}

/** The entities whose every dataset is queryable; one in no dataset is not. */
export function queryableEntities(
  memberships: readonly { entity: string; datasets: readonly string[] }[],
  queryable: ReadonlySet<string>,
): Set<string> {
  return new Set(
    memberships
      .filter(
        ({ datasets }) =>
          datasets.length > 0 && datasets.every((name) => queryable.has(name)),
      )
      .map(({ entity }) => entity),
  );
}

/**
 * Which of these pages the person may open, an entity page by its path as the
 * page file has it. Every link to a page that an answer holds asks this one
 * question first: a path a reader may not open is itself something they are not
 * told. Cerbos failing answers 503 and never a page.
 */
export function openPages(
  authorizer: Authorizer,
  catalog: Pick<PageCatalog, "pages" | "shell">,
) {
  const resourcesOf = pageResourcesOf(catalog);
  return async (
    principal: Principal,
    paths: readonly string[],
  ): Promise<ReadonlySet<string>> => {
    const asked = catalog.pages.filter(({ path }) => paths.includes(path));
    if (asked.length === 0) return new Set();
    const allowed = await authorizeEach(
      authorizer,
      principal,
      "view",
      asked.map(resourcesOf),
    ).catch((cause: unknown) => {
      throw unavailable(cause);
    });
    return new Set(
      asked.filter((_, index) => allowed[index]).map(({ path }) => path),
    );
  };
}
