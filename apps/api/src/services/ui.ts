import { z } from "zod";

/**
 * The web app's top-level screens, in navigation order. The same list is
 * `SECTIONS` in apps/cli/src/metrics_book/project/ui.py and the enum in
 * shell.schema.json; ui.test.ts keeps the three equal.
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

const linkKinds = Object.keys(LINK_KINDS) as [LinkKind, ...LinkKind[]];

/**
 * What the stack serves, as `mb build` compiles it from shell.yml: defaults
 * filled. A link is an https template, or null for an explicit "no link".
 */
export const uiSchema = z.strictObject({
  enabled: z.boolean(),
  sections: z.strictObject({ off: z.array(z.enum(SECTIONS)) }),
  links: z.partialRecord(z.enum(linkKinds), z.string().nullable()),
});
export type Ui = z.infer<typeof uiSchema>;

/** A catalog built before the block existed serves everything. */
export const DEFAULT_UI: Ui = {
  enabled: true,
  sections: { off: [] },
  links: {},
};
