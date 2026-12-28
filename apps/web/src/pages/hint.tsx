import { namedReferences } from "@metrics-book/charts";
import { useQuery } from "@tanstack/react-query";
import { createContext, useContext, type ReactNode } from "react";
import { treeQuery } from "../api/catalog";
import { labelOf, lookup } from "../catalog/terms/data";
import { Hint } from "../shell/hint";
import { readable } from "../shell/text";
import { ReportMarkdown } from "./blocks/deferred";
import { PreviewIdentity } from "./preview-context";

/**
 * Whether a page draws its (?) buttons: not on an export, a printed page, a
 * slide or a preview, where nobody can open one
 * (docs/decisions/pages.md).
 */
export const HintsDrawn = createContext(true);

/** Markdown as the words a screen reader says for it. */
export function plainHint(
  text: string,
  label: (key: string) => string | undefined = () => undefined,
) {
  return namedReferences(text, (key) => label(key) ?? readable(key))
    .replace(/\[([^\[\]\n]+)\]\([^()\s]*\)/g, "$1")
    .replace(/^\s*(?:[-*+]|\d+\.)\s+/gm, "")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/(\*\*|__|\*|\b_|_\b)/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** The hint's Markdown, read by the same renderer as a prose block. */
export function HintText({ text, plain }: { text: string; plain: string }) {
  const linked = /[[`<]/.test(text);
  const tree = useQuery(linked ? treeQuery : { ...treeQuery, enabled: false });
  // Until the catalog's names are in, and without them, the words stand alone.
  if (linked && tree.data === undefined) return plain;
  // One such box is open at a time: a name in this one that opened its own
  // would close the text it stands in.
  return (
    <HintsDrawn value={false}>
      <ReportMarkdown
        text={text}
        waiting={plain}
        lookup={tree.data === undefined ? () => undefined : lookup(tree.data)}
        label={tree.data === undefined ? undefined : labelOf(tree.data)}
      />
    </HintsDrawn>
  );
}

/** A `hint` from the page file where the page draws its (?), and nothing elsewhere. */
function useDrawnHint(text: unknown) {
  const drawn = useContext(HintsDrawn);
  const previewed = useContext(PreviewIdentity) !== undefined;
  return drawn && !previewed && typeof text === "string" && text.trim() !== ""
    ? text
    : null;
}

function PageHint({
  about,
  lead = null,
  text,
}: {
  about: string;
  /** Plain words above the hint, as written: they are no Markdown. */
  lead?: string | null;
  text: string | null;
}) {
  // Only what the app has already read: a closed hint asks for nothing.
  const { data: tree } = useQuery({ ...treeQuery, enabled: false });
  const plain = text === null ? "" : plainHint(text, tree && labelOf(tree));
  return (
    <Hint
      about={about}
      description={[lead ?? "", plain].filter(Boolean).join(" ")}
    >
      {lead !== null && (
        <span className={text === null ? "block" : "mb-2 block"}>{lead}</span>
      )}
      {text !== null && <HintText text={text} plain={plain} />}
    </Hint>
  );
}

/** A title with its (?) beside it; the title alone when its `hint` is not drawn. */
export function Hinted({
  about,
  lead,
  hint,
  className = "",
  children,
}: {
  about: string;
  /** Plain words that open above the hint, such as the subtitle of a page whose bar has no line for it. */
  lead?: string;
  hint: unknown;
  className?: string;
  children: ReactNode;
}) {
  const text = useDrawnHint(hint);
  const above = useDrawnHint(lead);
  if (text === null && above === null) return children;
  return (
    <div className={`hinted ${className}`}>
      {children}
      <PageHint about={about} lead={above} text={text} />
    </div>
  );
}

/** The hint of a block that has a row of tools, for the block to draw there. */
export const ToolsHint = createContext<
  { about: string; hint: unknown } | undefined
>(undefined);

/** Stands in a block's row of tools, before View large. */
export function BlockToolsHint() {
  const own = useContext(ToolsHint);
  const text = useDrawnHint(own?.hint);
  return own === undefined || text === null ? null : (
    <PageHint about={own.about} text={text} />
  );
}

/** The (?) of a block that has no title to stand beside: at its top right. */
export function BlockHint({ about, hint }: { about: string; hint: unknown }) {
  const text = useDrawnHint(hint);
  if (text === null) return null;
  return (
    <div className="block-hint">
      <PageHint about={about} text={text} />
    </div>
  );
}
