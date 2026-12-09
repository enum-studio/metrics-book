import { z } from "zod";
import { createLogger } from "../log.js";
import { LINK_KINDS, type LinkKind, type Section, type Ui } from "./ui.js";

/**
 * One resolver for every link to a screen (spec D5): our screen path while
 * the kind's section is served, the project's https template while it is off
 * and shell.yml names one, and null otherwise. Every answer that carries a
 * link also carries `link_target`, the kind and key, so a custom frontend can
 * build its own link instead. docs/decisions/links.md has the design.
 */

export type LinkKey<K extends LinkKind> = Record<
  (typeof LINK_KINDS)[K]["placeholders"][number],
  string
>;

const linkKinds = Object.keys(LINK_KINDS) as [LinkKind, ...LinkKind[]];

/**
 * The kind and key a link was built from, beside every link in an answer.
 * `inbox` is the inbox screen itself, with an empty key.
 */
export const linkTarget = z.object({
  kind: z.enum([...linkKinds, "inbox"]),
  key: z.record(z.string(), z.string()),
});
export type LinkTarget = z.infer<typeof linkTarget>;

/** One path segment: "." and ".." are encoded too, so no value climbs. */
function segment(value: string): string {
  const encoded = encodeURIComponent(value);
  return encoded === "." || encoded === ".."
    ? encoded.replaceAll(".", "%2E")
    : encoded;
}
const segments = (path: string) => path.split("/").map(segment).join("/");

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

/** True while the web app serves the section's screens. */
export function served(ui: Ui, section: Section): boolean {
  return ui.enabled && !ui.sections.off.includes(section);
}

const log = createLogger("warn");
const refused = new Set<string>();

/**
 * A template that is not an absolute https URL with exactly the kind's
 * placeholders. mb check refuses one (shell.link_not_https,
 * shell.link_placeholder); a catalog built around it still yields no link,
 * and the first refusal of each template is logged once.
 */
function usable(kind: LinkKind, template: string): boolean {
  const used = new Set(
    [...template.matchAll(/\{([^{}]*)\}/g)].map((m) => m[1] ?? ""),
  );
  const needed: readonly string[] = LINK_KINDS[kind].placeholders;
  const ok =
    /^https:\/\/[^/{}]/.test(template) &&
    used.size === needed.length &&
    needed.every((name) => used.has(name)) &&
    template.replace(/\{[^{}]*\}/g, "").search(/[{}]/) === -1;
  if (!ok && !refused.has(template)) {
    refused.add(template);
    log.warn("Link template is not usable; sending no link", { kind });
  }
  return ok;
}

/** The link to a resource, or null when the project declared none. */
export function linkTo<K extends LinkKind>(
  ui: Ui,
  kind: K,
  key: LinkKey<K>,
): string | null {
  if (served(ui, LINK_KINDS[kind].section)) return SCREENS[kind](key);
  const template = ui.links[kind];
  if (typeof template !== "string" || !usable(kind, template)) return null;
  const values = key as Record<string, string>;
  return template.replace(/\{(\w+)\}/g, (_, name: string) =>
    name === "path" ? segments(values.path ?? "") : segment(values[name] ?? ""),
  );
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

const CANONICAL: readonly [RegExp, (match: RegExpExecArray) => LinkTarget][] = [
  [
    /^\/catalog\/metrics\/([A-Za-z0-9_]+)\/([A-Za-z0-9_]+)$/,
    (m) => ({ kind: "metric", key: { dataset: m[1] ?? "", name: m[2] ?? "" } }),
  ],
  [
    /^\/questions\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/,
    (m) => ({ kind: "question", key: { id: m[1] ?? "" } }),
  ],
];

/**
 * The kind and key of a stored notification link. The database keeps the
 * core's own path (its check constraint allows only these forms), so a row
 * names its resource and the link is resolved when it is read or sent.
 * Anything else is the inbox.
 */
export function storedTarget(link: string): LinkTarget {
  for (const [pattern, target] of CANONICAL) {
    const match = pattern.exec(link);
    if (match) return target(match);
  }
  return { kind: "inbox", key: {} };
}

/** A stored notification link resolved for this project, with its target. */
export function resolveStored(
  ui: Ui,
  link: string,
): { link: string | null; link_target: LinkTarget } {
  const target = storedTarget(link);
  return {
    link:
      target.kind === "inbox"
        ? inboxLink(ui)
        : linkTo(ui, target.kind, target.key as never),
    link_target: target,
  };
}
