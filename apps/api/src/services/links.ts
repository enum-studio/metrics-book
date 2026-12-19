import { z } from "zod";
import { createLogger } from "../log.js";
import {
  fillTemplate,
  LINK_KINDS,
  type LinkKey,
  type LinkKind,
  segment,
  segments,
  served,
  templateProblem,
  type Ui,
} from "./ui-core.js";

export { served };
export type { LinkKey };

/**
 * One resolver for every link to a screen (spec D5): our screen path while
 * the kind's section is served, the project's https template while it is off
 * and shell.yml names one, and null otherwise. Every answer that carries a
 * link also carries `link_target`, the kind and key, so a custom frontend can
 * build its own link instead. Templates are filled by ui-core.ts, the code the
 * web app uses too. docs/decisions/links.md has the design.
 */

const linkKinds = Object.keys(LINK_KINDS) as [LinkKind, ...LinkKind[]];

/**
 * The kind and key a link was built from, beside every link in an answer.
 * `inbox` is the inbox screen itself, with an empty key. `alert` is a shared
 * alert by its `name`, on the settings screen.
 */
export const linkTarget = z.object({
  kind: z.enum([...linkKinds, "alert", "inbox"]),
  key: z.record(z.string(), z.string()),
});
export type LinkTarget = z.infer<typeof linkTarget>;

/** Our screen for each kind, as apps/web/src/router.tsx routes it. */
const SCREENS: { [K in LinkKind]: (key: LinkKey<K>) => string } = {
  metric: (key) =>
    `/catalog/metrics/${segment(key.dataset)}/${segment(key.name)}`,
  dataset: (key) => `/catalog/datasets/${segment(key.name)}`,
  term: (key) => `/catalog/terms/${segment(key.name)}`,
  model: (key) => `/catalog/lineage/${segment(key.name)}`,
  report: (key) => `/reports/${segments(key.path)}`,
  page: (key) => `/pages/${segments(key.path)}`,
  question: (key) => `/questions/${segment(key.id)}`,
};

const log = createLogger("warn");
const refused = new Set<string>();

/** The link to a resource, or null when the project declared none. */
export function linkTo<K extends LinkKind>(
  ui: Ui,
  kind: K,
  key: LinkKey<K>,
): string | null {
  if (served(ui, LINK_KINDS[kind].section)) return SCREENS[kind](key);
  const template = ui.links[kind];
  if (typeof template !== "string") return null;
  // mb check and mb build refuse a template that is not valid; a catalog
  // built around one still yields no link, and its first refusal is logged.
  if (templateProblem(kind, template) !== null && !refused.has(template)) {
    refused.add(template);
    log.warn("Link template is not usable; sending no link", { kind });
  }
  return fillTemplate(kind, template, key);
}

/** The link to a resource with its target, for an answer that carries both. */
export function linked<K extends LinkKind>(
  ui: Ui,
  kind: K,
  key: LinkKey<K>,
): { link: string | null; link_target: LinkTarget } {
  return { link: linkTo(ui, kind, key), link_target: { kind, key } };
}

/** The inbox screen, which has no template: ours while it is served, else none. */
export function inboxLink(ui: Ui): string | null {
  return served(ui, "inbox") ? "/inbox" : null;
}

/**
 * The link to a project alert. It has no template, so without our settings
 * screen it is the link stored beside it, to the alert's metric.
 */
export function alertLink(
  ui: Ui,
  name: string,
  metric: string,
): { link: string | null; link_target: LinkTarget } {
  return served(ui, "settings")
    ? {
        link: `/settings/alerts?alert=${segment(name)}`,
        link_target: { kind: "alert", key: { name } },
      }
    : resolveStored(ui, metric);
}

/** A stored link's target, with how to resolve it for a project. */
interface Stored {
  target: LinkTarget;
  link: (ui: Ui) => string | null;
}

function storedOf<K extends LinkKind>(kind: K, key: LinkKey<K>): Stored {
  return { target: { kind, key }, link: (ui) => linkTo(ui, kind, key) };
}

const CANONICAL: readonly [RegExp, (match: RegExpExecArray) => Stored][] = [
  [
    /^\/catalog\/metrics\/([A-Za-z0-9_]+)\/([A-Za-z0-9_]+)$/,
    (m) => storedOf("metric", { dataset: m[1] ?? "", name: m[2] ?? "" }),
  ],
  [
    /^\/questions\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/,
    (m) => storedOf("question", { id: m[1] ?? "" }),
  ],
];

/**
 * A stored notification link. The database keeps the core's own path (its
 * check constraint allows only these forms), so a row names its resource and
 * the link is resolved when it is read or sent. Anything else is the inbox.
 */
function stored(link: string): Stored {
  for (const [pattern, of] of CANONICAL) {
    const match = pattern.exec(link);
    if (match) return of(match);
  }
  return { target: { kind: "inbox", key: {} }, link: inboxLink };
}

/** The kind and key of a stored notification link. */
export function storedTarget(link: string): LinkTarget {
  return stored(link).target;
}

/** A stored notification link resolved for this project, with its target. */
export function resolveStored(
  ui: Ui,
  link: string,
): { link: string | null; link_target: LinkTarget } {
  const { target, link: resolve } = stored(link);
  return { link: resolve(ui), link_target: target };
}
