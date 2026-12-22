import { rowRule, rowJoin } from "../services/row-scope.js";
import { z } from "zod";
import { metricDocumentation } from "../services/catalog-shapes.js";
import sampleTemplates from "./sample-templates.json" with { type: "json" };
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  syncExamples,
  type SyncExamples,
} from "../services/pipeline-catalog.js";
import type { DatasetCatalog } from "../services/query.js";
import { withoutLabelTags } from "./labels.js";
import { loadModelDomains, type ModelDomains } from "./model-domains.js";

/** Where mb build bakes it, root's and mode 0644: a change is a new image. */
export const CATALOG_FILE = "catalog/datasets.json";

/**
 * What a dataset name may be: the one validator, used by this loader at start
 * and by the service on every request, so a name the catalog lists is a name
 * the service accepts. Dot-only names are out: they mean a directory in a URL.
 */
export const NAME = /^(?!\.+$)[\w.-]{1,128}$/;

type Entry = {
  tags: string[];
  template: string | null;
  /** The dataset's declared domain, or null when it has none. */
  domain: string | null;
  restricted: boolean;
  rowRules: z.infer<typeof rowRule>[];
  rowJoins: z.infer<typeof rowJoin>[];
};

/**
 * The datasets the api serves and what the access policies decide on, read once
 * at start from <projectRoot>/catalog/datasets.json (metrics_book.dataset_catalog
 * writes it). anfra 0.18.0 does not give a dataset's tags through show, so this
 * is where they come from. A dataset anfra knows and this file lacks is not
 * served: it answers like a missing one.
 *
 * Each dataset's domain is checked against <projectRoot>/catalog/model_domains.json,
 * the declared domains the build baked: the api refuses to start on a domain
 * it does not declare, or a restricted flag that differs from the declared one.
 * A dataset without a domain is sent with `declared: false`, so only admin
 * reads it (docs/specs/2026-11-29-access-by-domain.md, decision 4). A dataset
 * tagged `sensitivity:` stops the start (`access.sensitivity_tag_retired`).
 */
export function loadDatasetCatalog(
  projectRoot: string,
  requireTemplates = false,
): DatasetCatalog & { syncExamples: SyncExamples; modelDomains: ModelDomains } {
  const modelDomains = loadModelDomains(projectRoot);
  const path = join(projectRoot, CATALOG_FILE);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (cause) {
    throw new Error(
      `${path} cannot be read: mb build writes it into the api image from the project's semantic/ datasets`,
      { cause },
    );
  }
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch (cause) {
    throw new Error(`${path} is not JSON: rebuild the image with mb build`, {
      cause,
    });
  }
  const datasets = new Map<string, Entry>();
  for (const [index, entry] of listed(document, path).entries()) {
    const { name, tags, template, domain, restricted } = entry as Record<
      string,
      unknown
    >;
    if (
      typeof name !== "string" ||
      name === "" ||
      !Array.isArray(tags) ||
      !tags.every((tag) => typeof tag === "string") ||
      !(template === null || typeof template === "string") ||
      !(domain === null || typeof domain === "string") ||
      typeof restricted !== "boolean"
    )
      throw new Error(
        `${path}: dataset ${String(index + 1)} needs a name, a list of tag strings, a template that is a string or null, a domain that is a string or null and a restricted boolean; rebuild the image with mb build`,
      );
    const retired = tags.find(isSensitivityTag);
    if (retired !== undefined)
      throw new Error(
        `access.sensitivity_tag_retired: ${path}: dataset ${name} has the tag ${JSON.stringify(retired)}, which the current policies ignore, so the dataset would open to viewer; remove the tag and put the dataset in a restricted domain in access/domains.yml, run mb check, then mb build`,
      );
    if (domain !== null) {
      const declared = modelDomains.domains.get(domain);
      if (declared === undefined)
        throw new Error(
          `${path}: dataset ${name} names the domain ${JSON.stringify(domain)}, which access/domains.yml does not declare; declare it or tag the dataset with a declared domain, run mb check, then mb build`,
        );
      if (declared.restricted !== restricted)
        throw new Error(
          `${path}: dataset ${name} says its domain ${domain} is ${restricted ? "" : "not "}restricted, but the declared domains say otherwise; rebuild the image with mb build`,
        );
    }
    if (!NAME.test(name))
      throw new Error(
        `${path}: dataset ${String(index + 1)} is named ${JSON.stringify(name)}, which is not a dataset name: 1 to 128 letters, digits, underscores, dots or hyphens, and not only dots`,
      );
    if (datasets.has(name))
      throw new Error(`${path}: dataset ${name} is listed twice`);
    if (
      requireTemplates &&
      (typeof template !== "string" || !sampleTemplates.includes(template))
    )
      throw new Error(
        `${path}: anonymous access requires a shipped sample template label on every dataset; rebuild a checked sample project`,
      );
    const scope = z
      .object({
        row_rules: z.array(rowRule).max(16).optional(),
        row_joins: z.array(rowJoin).max(256).optional(),
      })
      .parse(entry);
    datasets.set(name, {
      // What the policies decide on: a label never reaches them.
      tags: withoutLabelTags(tags),
      template,
      domain,
      restricted,
      rowRules: scope.row_rules ?? [],
      rowJoins: scope.row_joins ?? [],
    });
  }
  if (requireTemplates && datasets.size === 0)
    throw new Error(
      `${path}: anonymous access requires a nonempty template-labelled catalog; rebuild a checked sample project`,
    );
  const generated = z
    .object({
      metrics: z.record(z.string(), metricDocumentation).default({}),
      sync_examples: syncExamples.default([]),
      calendar_replay_version: z.unknown().optional(),
      semantic_source_digest: z
        .string()
        .regex(/^[a-f0-9]{64}$/u)
        .optional(),
      // Each dataset's compile digest (semantic_source.dataset_digests).
      dataset_digests: z
        .record(z.string(), z.string().regex(/^[a-f0-9]{64}$/u))
        .optional(),
      // Every `model.dimension` declared `type: 'text'` (semantic_source
      // text_fields): a value filtered on one is never read as a date.
      text_fields: z.array(z.string()).optional(),
    })
    .parse(document);
  const datasetDigests = new Map(
    Object.entries(generated.dataset_digests ?? {}),
  );
  const textFields = new Set(generated.text_fields ?? []);
  return {
    modelDomains,
    semanticSourceDigest: generated.semantic_source_digest,
    datasetDigest: (dataset) => datasetDigests.get(dataset),
    fixedCalendarSource: generated.calendar_replay_version === 1,
    textField: (field) => textFields.has(field),
    syncExamples: generated.sync_examples,
    metricDocumentation: (dataset, metric) => {
      const found = Object.hasOwn(generated.metrics, metric)
        ? generated.metrics[metric]
        : undefined;
      return found?.dataset === dataset ? structuredClone(found) : null;
    },
    names: () => [...datasets.keys()],
    rowRules: (name) => datasets.get(name)?.rowRules ?? [],
    rowJoins: (name) => datasets.get(name)?.rowJoins ?? [],
    attributes: (dataset) => {
      const found = datasets.get(dataset);
      return Promise.resolve(
        found === undefined
          ? null
          : {
              tags: [...found.tags],
              template: found.template,
              // What the reader rules decide on. A dataset without a domain is
              // not declared and counts as restricted, so only admin reads it.
              domain: found.domain ?? "",
              restricted: found.domain === null || found.restricted,
              declared: found.domain !== null,
            },
      );
    },
  };
}

/**
 * Whether a tag is the retired `sensitivity:<anything>` tag, the key compared
 * trimmed and in any case, as metrics_book.semantic_rules.rules reads it. Older
 * policies closed a dataset on it and current ones ignore it, so the api refuses
 * to start on one rather than open the dataset silently, even when mb check and
 * the build's own refusal were skipped.
 */
export function isSensitivityTag(tag: string): boolean {
  const colon = tag.indexOf(":");
  return (
    colon > 0 && tag.slice(0, colon).trim().toLowerCase() === "sensitivity"
  );
}

function listed(document: unknown, path: string): object[] {
  const datasets =
    typeof document === "object" && document !== null
      ? (document as Record<string, unknown>).datasets
      : undefined;
  if (
    !Array.isArray(datasets) ||
    datasets.some((each) => typeof each !== "object" || each === null)
  )
    throw new Error(
      `${path} must be {"datasets": [...]}, one object per dataset`,
    );
  return datasets as object[];
}
