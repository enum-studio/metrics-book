import { Hono, type MiddlewareHandler } from "hono";
import type { Principal } from "../access/principal.js";
import { answer } from "../admin/routes.js";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import type { CatalogService } from "../services/catalog.js";
import {
  datasetAnswer,
  lineageAnswer,
  metricAnswer,
  termAnswer,
} from "../services/catalog-shapes.js";
import {
  reverseEtlCatalog,
  sourceCatalog,
} from "../services/pipeline-catalog.js";
import {
  periodRefusal,
  sourcesPeriodQuery,
} from "../services/source-period.js";
import { catalogTree } from "../services/catalog-tree.js";
import {
  modelFolderAnswer,
  modelListAnswer,
  modelPagesAnswer,
} from "../services/catalog-models.js";
import { metricNotesOf, type RecordService } from "../services/records.js";
import type { SyncRequests } from "../services/sync-requests.js";
import type { createSearchService } from "../services/search.js";
import { searchAnswer } from "../services/search-shapes.js";
import { labelAnswer, labelsAnswer } from "../services/labels.js";
import {
  policyTagAnswer,
  policyTagsAnswer,
} from "../services/policy-tag-catalog.js";
import {
  catalogTreeQuery,
  describe,
  emptyQuery,
  lineageQuery,
  modelFolderQuery,
  modelListQuery,
  modelNameInput,
  nameInput,
  nodeInput,
  type RestEnv,
  searchInput,
  validate,
  callers,
  invalidInput,
} from "./validation.js";
// Who may call these: any credential the resource takes
callers(
  "any",
  "search",
  "list_catalog_tree",
  "list_model_folder",
  "list_models",
  "list_model_pages",
  "list_catalog_sources",
  "list_catalog_syncs",
  "get_metric",
  "get_dataset",
  "get_term",
  "list_labels",
  "get_label",
  "list_policy_tags",
  "get_policy_tag",
  "trace_lineage",
);

export function catalogRoutes(
  authenticate: Authenticate,
  resource: Resource,
  catalog: CatalogService,
  search: ReturnType<typeof createSearchService>,
  syncRequests?: SyncRequests,
  notes?: Pick<RecordService, "metricNotes">,
) {
  const routes = new Hono<RestEnv>();
  /** The running syncs the caller may read, as the syncs route reads them. */
  const liveSyncNames = (principal: Principal, requestId: string) =>
    syncRequests &&
    (async () =>
      new Set(
        (await syncRequests.list({ principal, requestId })).syncs,
      ) as ReadonlySet<string>);
  const credential: MiddlewareHandler<RestEnv> = async (c, next) => {
    c.set("principal", await authenticate(c, resource));
    return next();
  };
  routes.get(
    "/search",
    credential,
    describe("search", "Search the catalog", searchAnswer),
    validate("query", searchInput),
    (c) =>
      answer(c, async () => {
        const { q, ...options } = c.req.valid("query");
        return c.json(
          await search.search(
            c.get("principal"),
            { query: q, ...options },
            c.req.raw.signal,
          ),
        );
      }),
  );
  routes.get(
    "/catalog/tree",
    credential,
    describe("list_catalog_tree", "Get the catalog tree", catalogTree),
    validate("query", catalogTreeQuery),
    (c) =>
      answer(c, async () =>
        c.json(
          await catalog.catalogTree(c.get("principal"), c.req.valid("query")),
        ),
      ),
  );
  routes.get(
    "/catalog/models/folders",
    credential,
    describe(
      "list_model_folder",
      "List the folders and models of one model folder",
      modelFolderAnswer,
    ),
    validate("query", modelFolderQuery),
    (c) =>
      answer(c, async () =>
        c.json(
          await catalog.modelFolder(c.get("principal"), c.req.valid("query")),
        ),
      ),
  );
  routes.get(
    "/catalog/models",
    credential,
    describe("list_models", "List dbt models", modelListAnswer),
    validate("query", modelListQuery),
    (c) =>
      answer(c, async () =>
        c.json(
          await catalog.listModels(c.get("principal"), c.req.valid("query")),
        ),
      ),
  );
  routes.get(
    "/catalog/models/:name/pages",
    credential,
    describe(
      "list_model_pages",
      "List the pages that show a model's metrics",
      modelPagesAnswer,
    ),
    validate("param", modelNameInput),
    validate("query", emptyQuery),
    (c) =>
      answer(c, async () =>
        c.json(
          await catalog.modelPages(c.get("principal"), c.req.valid("param")),
        ),
      ),
  );
  routes.get(
    "/catalog/sources",
    credential,
    describe("list_catalog_sources", "List data sources", sourceCatalog),
    validate("query", sourcesPeriodQuery),
    (c) =>
      answer(c, async () => {
        const query = c.req.valid("query");
        const refused = periodRefusal(query, Date.now());
        if (refused)
          return invalidInput(
            c,
            refused.field,
            refused.value,
            refused.rule,
            refused.suggestion,
          );
        return c.json(await catalog.catalogSources(c.get("principal"), query));
      }),
  );
  routes.get(
    "/catalog/syncs",
    credential,
    describe(
      "list_catalog_syncs",
      "List syncs in the catalog",
      reverseEtlCatalog,
    ),
    validate("query", emptyQuery),
    (c) =>
      answer(c, async () => {
        const principal = c.get("principal");
        return c.json(
          await catalog.catalogSyncs(
            principal,
            syncRequests &&
              (async () =>
                new Set(
                  (
                    await syncRequests.list({
                      principal,
                      requestId: c.get("requestId"),
                    })
                  ).syncs,
                )),
          ),
        );
      }),
  );
  routes.get(
    "/metrics/:name",
    credential,
    describe("get_metric", "Get a metric", metricAnswer),
    validate("param", nameInput),
    validate("query", emptyQuery),
    (c) =>
      answer(c, async () => {
        const principal = c.get("principal");
        const metric = await catalog.getMetric(
          principal,
          c.req.valid("param"),
          { include: ["trust"] },
        );
        return c.json({
          ...metric,
          ...(await metricNotesOf(
            notes,
            principal,
            metric,
            c.get("requestId"),
          )),
        });
      }),
  );
  routes.get(
    "/datasets/:name",
    credential,
    describe("get_dataset", "Get a dataset", datasetAnswer),
    validate("param", nameInput),
    validate("query", emptyQuery),
    (c) =>
      answer(c, async () =>
        c.json(
          await catalog.getDataset(c.get("principal"), c.req.valid("param")),
        ),
      ),
  );
  routes.get(
    "/terms/:name",
    credential,
    describe("get_term", "Get a glossary term", termAnswer),
    validate("param", nameInput),
    validate("query", emptyQuery),
    (c) =>
      answer(c, async () =>
        c.json(await catalog.getTerm(c.get("principal"), c.req.valid("param"))),
      ),
  );
  routes.get(
    "/labels",
    credential,
    describe("list_labels", "List labels", labelsAnswer),
    validate("query", emptyQuery),
    (c) =>
      answer(c, async () => {
        const principal = c.get("principal");
        return c.json(
          await catalog.listLabels(
            principal,
            liveSyncNames(principal, c.get("requestId")),
          ),
        );
      }),
  );
  routes.get(
    "/labels/:name",
    credential,
    describe("get_label", "Get a label", labelAnswer),
    validate("param", nameInput),
    validate("query", emptyQuery),
    (c) =>
      answer(c, async () => {
        const principal = c.get("principal");
        return c.json(
          await catalog.getLabel(
            principal,
            c.req.valid("param"),
            liveSyncNames(principal, c.get("requestId")),
          ),
        );
      }),
  );
  routes.get(
    "/catalog/policy-tags",
    credential,
    describe("list_policy_tags", "List policy tags", policyTagsAnswer),
    validate("query", emptyQuery),
    (c) =>
      answer(c, async () =>
        c.json(await catalog.listPolicyTags(c.get("principal"))),
      ),
  );
  routes.get(
    "/catalog/policy-tags/:name",
    credential,
    describe("get_policy_tag", "Get a policy tag", policyTagAnswer),
    validate("param", nameInput),
    validate("query", emptyQuery),
    (c) =>
      answer(c, async () =>
        c.json(
          await catalog.getPolicyTag(c.get("principal"), c.req.valid("param")),
        ),
      ),
  );
  routes.get(
    "/lineage/:node",
    credential,
    describe("trace_lineage", "Trace lineage from a node", lineageAnswer),
    validate("param", nodeInput),
    validate("query", lineageQuery),
    (c) =>
      answer(c, async () =>
        c.json(
          await catalog.traceLineage(c.get("principal"), {
            ...c.req.valid("param"),
            ...c.req.valid("query"),
          }),
        ),
      ),
  );
  return routes;
}
