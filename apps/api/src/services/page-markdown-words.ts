import type { CatalogPage } from "../access/page-catalog.js";
import { opensOf } from "./block-opens.js";

// A data block in a page's Markdown opens with its own words
// (docs/specs/2026-12-23-questions-on-blocks.md, D7): its title as its
// heading, then what its `about:` says. They are read from the block as the
// page answer serves it, so a reader whose view leaves something out of the
// block gets neither.

type Inputs = CatalogPage["sections"][number]["blocks"][number][string];

type Format = {
  /** Author text as Markdown that reads as that text, inside a line. */
  inline: (text: string) => string;
  /** The same where it opens a line. */
  line: (text: string) => string;
  /** A value in a code span. */
  code: (value: string) => string;
};

/**
 * A row as a list item: its question, with the filter that answers it where
 * that takes a press, then each other section under its name.
 */
function rowLines(
  inputs: Inputs,
  row: NonNullable<Inputs["about"]>[number],
  { inline, line, code }: Format,
): string[] {
  const asked = row.find(
    ({ section, origin }) => section === "question" && origin === "core",
  );
  const rest = row
    .filter((entry) => entry !== asked)
    .map(({ name, text }) => `${inline(name)}: ${inline(text)}`);
  if (asked === undefined) return rest.map((each) => `- ${each}`);
  const press = opensOf({ table: inputs }, asked.opens?.split);
  const filter =
    press === undefined
      ? ""
      : ` Opens with \`filters\` ${code(JSON.stringify({ [press.key]: [press.split] }))}.`;
  return [
    `- ${line(asked.text)}${filter}`,
    ...rest.map((each) => `  - ${each}`),
  ];
}

/**
 * The Markdown of one block: its heading and questions, then the hint quoted
 * above it, then its figures. Headings of the figures stand one level under
 * the block's own. A block that shows nothing gets no words.
 */
export function blockMarkdown(
  inputs: Inputs,
  { hint, body }: { hint: string | undefined; body: string },
  format: Format,
): string {
  if (body === "") return "";
  // Only a data block takes these keys (page.schema.json).
  const title = typeof inputs.title === "string" ? inputs.title : undefined;
  const rows = inputs.about ?? [];
  return [
    title === undefined ? "" : `### ${format.inline(title)}`,
    rows.flatMap((row) => rowLines(inputs, row, format)).join("\n"),
    hint ?? "",
    title === undefined ? body : body.replaceAll(/^### /gmu, "#### "),
  ]
    .filter(Boolean)
    .join("\n\n");
}
