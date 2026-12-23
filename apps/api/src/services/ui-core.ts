/**
 * The closed lists of the shell's `ui` block and the one definition of a
 * link template, with no imports, so the web app builds links with the same
 * code as the api (apps/web/src/shell/ui.tsx imports this file, and the web
 * stage of apps/api/Dockerfile copies it). `ui.ts` adds the zod schema and
 * `links.ts` the resolver on top. The Python twin is
 * apps/cli/src/metrics_book/project/ui.py; apps/cli/tests/pages/link_templates.json
 * holds the templates both must judge alike.
 */

/**
 * The web app's top-level screens, in navigation order. The same list is
 * `SECTIONS` in ui.py and the allowed values in shell.schema.json; ui.test.ts keeps
 * the three equal.
 */
export const SECTIONS = [
  "home",
  "catalog",
  "search",
  "inbox",
  "goals",
  "saved",
  "questions",
  "reports",
  "pages",
  "apps",
  "book",
  "settings",
  "admin",
] as const;
export type Section = (typeof SECTIONS)[number];

/** Each link kind with the placeholders its template needs and its section. */
export const LINK_KINDS = {
  metric: { placeholders: ["dataset", "name"], section: "catalog" },
  dataset: { placeholders: ["name"], section: "catalog" },
  term: { placeholders: ["name"], section: "catalog" },
  model: { placeholders: ["name"], section: "catalog" },
  report: { placeholders: ["path"], section: "reports" },
  page: { placeholders: ["path"], section: "pages" },
  question: { placeholders: ["id"], section: "questions" },
} as const satisfies Record<
  string,
  { placeholders: readonly string[]; section: Section }
>;
export type LinkKind = keyof typeof LINK_KINDS;

/** The key of a resource of one kind: a value for each placeholder. */
export type LinkKey<K extends LinkKind> = Record<
  (typeof LINK_KINDS)[K]["placeholders"][number],
  string
>;

/**
 * What the stack serves, as `mb build` compiles it from shell.yml: defaults
 * filled. A link is an https template, or null for an explicit "no link".
 */
export interface Ui {
  enabled: boolean;
  sections: { off: Section[] };
  links: Partial<Record<LinkKind, string | null>>;
}

/** A catalog built before the block existed serves everything. */
export const DEFAULT_UI: Ui = {
  enabled: true,
  sections: { off: [] },
  links: {},
};

/**
 * True while the web app serves the section's screens. Apps stand in the
 * groups of pages in the navigation, so a project that turned `pages` off has
 * no apps either, without naming them.
 */
export function served(ui: Ui, section: Section): boolean {
  const { off } = ui.sections;
  return (
    ui.enabled &&
    !off.includes(section) &&
    !(section === "apps" && off.includes("pages"))
  );
}

const PLACEHOLDER = /\{([^{}]*)\}/gu;
const BARE = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const SPACE_OR_CONTROL =
  /[\u0000-\u0020\u007f-\u009f\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]/u;
const NOT_IN_URL = /[<>|"\\`^#()']/u;
const AUTHORITY = /^(?:\[[0-9A-Fa-f:.]+\]|[^@:/?\[\]()']+)(?::[0-9]{1,5})?$/u;

/** Why mb check refuses a template: `shell.<problem>`, or null when it is valid. */
export type TemplateProblem = "link_not_https" | "link_placeholder";

/**
 * The one definition of a valid template: an absolute https URL with a
 * literal host, no user name or password, no placeholder in its scheme, host
 * or port, no whitespace or control character, none of
 * `( ) [ ] < > " ' \ | ` ^ { }` outside a placeholder (brackets only around
 * an IPv6 host), no fragment, and exactly the kind's placeholders, each bare.
 */
export function templateProblem(
  kind: LinkKind,
  template: string,
): TemplateProblem | null {
  if (!template.startsWith("https://")) return "link_not_https";
  const names = [...template.matchAll(PLACEHOLDER)].map((m) => m[1] ?? "");
  const literal = template.replace(PLACEHOLDER, "");
  const needed: readonly string[] = LINK_KINDS[kind].placeholders;
  if (
    names.some((name) => !BARE.test(name)) ||
    /[{}]/u.test(literal) ||
    new Set(names).size !== needed.length ||
    !needed.every((name) => names.includes(name))
  )
    return "link_placeholder";
  if (SPACE_OR_CONTROL.test(literal) || NOT_IN_URL.test(literal))
    return "link_not_https";
  // The scheme, host and port: literal, with no user name or password.
  const rest = template.slice("https://".length);
  const authority = /^[^/?]*/u.exec(rest)?.[0];
  return authority !== undefined &&
    !authority.includes("{") &&
    AUTHORITY.test(authority) &&
    !/[[\]]/u.test(rest.slice(authority.length))
    ? null
    : "link_not_https";
}

/** One path segment: "." and ".." are encoded too, so no value climbs. */
export function segment(value: string): string {
  const encoded = encodeURIComponent(value);
  return encoded === "." || encoded === ".."
    ? encoded.replaceAll(".", "%2E")
    : encoded;
}

/** A `{path}`: each of its segments encoded, its slashes kept. */
export const segments = (path: string) =>
  path.split("/").map(segment).join("/");

/**
 * A template filled with a resource's key: each placeholder encoded as one
 * segment and `{path}` segment by segment. Null for a template that is not
 * valid, or a key without a value for one of its placeholders.
 */
export function fillTemplate(
  kind: LinkKind,
  template: string,
  key: Readonly<Record<string, string>>,
): string | null {
  if (templateProblem(kind, template) !== null) return null;
  const needed: readonly string[] = LINK_KINDS[kind].placeholders;
  if (!needed.every((name) => typeof key[name] === "string")) return null;
  return template.replace(PLACEHOLDER, (_, name: string) =>
    name === "path" ? segments(key.path ?? "") : segment(key[name] ?? ""),
  );
}
