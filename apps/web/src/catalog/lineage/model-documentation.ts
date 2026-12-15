/**
 * A model's description in the parts its page shows, each once. The template
 * is docs/standards/sql.md: the first words say what one row is, then
 * `**Purpose:**`, `**How it is worked out:**`, `**Leaves out:**` and
 * `**Known limits:**`, each a label or a heading of its own.
 *
 * Descriptions written to the older template carry the same answers under
 * other names, so those names are read too. What only repeats a fact the page
 * already shows (the grain again, the layer, what comes before and after) is
 * left out; everything else is kept for "More notes".
 */
export type ModelDocumentation = {
  /** What one row is, and what the first paragraph says after it. */
  grain: string | null;
  purpose: string | null;
  how: string | null;
  leavesOut: string | null;
  limits: string | null;
  /** Whatever no part above holds, as Markdown. */
  more: string | null;
};

type Part = Exclude<keyof ModelDocumentation, "more">;

const PARTS: Readonly<Record<string, Part | "repeated">> = {
  grain: "grain",
  description: "grain",
  purpose: "purpose",
  "what it is for": "purpose",
  "business need addressed": "purpose",
  "transformation objectives": "purpose",
  "how it is worked out": "how",
  "rules and calculations": "how",
  "main transformations": "how",
  "business rules implemented": "how",
  "leaves out": "leavesOut",
  "what it leaves out": "leavesOut",
  "known limits": "limits",
  caveats: "limits",
  "edge cases": "limits",
  "data grain": "repeated",
  "pipeline layer": "repeated",
  "pipeline position": "repeated",
};

const HEADING = /^#{1,6}\s+(.+?)\s*#*$/u;
// `**Name:** text`, `**Name**: text`, and the older template's bulleted form.
const LABEL = /^(?:[-*]\s+)?\*\*([^*\n]{1,60}?):?\*\*:?\s*(.*)$/u;

// A label with its colon, so bold words in a sentence are not one.
const NAMED = /^(?:[-*]\s+)?\*\*[^*\n]{1,60}(?::\*\*|\*\*:)/u;

const partOf = (name: string) =>
  PARTS[name.trim().replace(/:$/u, "").toLowerCase()];

const joined = (lines: string[]) =>
  lines
    .join("\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim() || null;

export function modelDocumentation(
  text: string | null | undefined,
): ModelDocumentation {
  const held: Record<Part, string[]> = {
    grain: [],
    purpose: [],
    how: [],
    leavesOut: [],
    limits: [],
  };
  const more: string[] = [];
  // Text before any label is what one row is.
  let into: string[] | undefined = held.grain;
  let heading: string | undefined;
  const enter = (part: Part | "repeated") => {
    if (part === "repeated") return undefined;
    const lines = held[part];
    // Two answers to one question, such as Caveats and Edge cases.
    if (lines.length > 0) lines.push("");
    return lines;
  };
  for (const line of (text ?? "").split(/\r?\n/u)) {
    const title = HEADING.exec(line)?.[1];
    if (title !== undefined) {
      const part = partOf(title);
      heading = part === undefined ? line : undefined;
      into = part === undefined ? more : enter(part);
      continue;
    }
    const label = LABEL.exec(line);
    const part = label?.[1] === undefined ? undefined : partOf(label[1]);
    if (label !== null && part !== undefined) {
      into = enter(part);
      if (label[2]) into?.push(label[2]);
      continue;
    }
    // A name of its own ends the part before it. Bold words that only open the
    // text about one row do not.
    if (
      label !== null &&
      (into !== held.grain || (NAMED.test(line) && joined(held.grain) !== null))
    )
      into = more;
    if (into === more && heading !== undefined && line.trim() !== "") {
      more.push("", heading, "");
      heading = undefined;
    }
    into?.push(line);
  }
  return {
    grain: joined(held.grain),
    purpose: joined(held.purpose),
    how: joined(held.how),
    leavesOut: joined(held.leavesOut),
    limits: joined(held.limits),
    more: joined(more),
  };
}
