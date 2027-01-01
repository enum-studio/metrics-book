import { useQuery } from "@tanstack/react-query";
import { useContext } from "react";
import { ReportMarkdown } from "./deferred";
import { labelOf, lookup } from "../../catalog/terms/data";
import { treeQuery } from "../../api/catalog";
import { PageDefinition } from "../definition-context";
import { BlockEmpty, BlockFailure } from "./state";
import type { BlockProps } from "./types";
import { BlockSkeleton } from "./skeleton";

export function needsCatalogLinks(text: unknown) {
  return typeof text === "string" && /[\[`<]/.test(text);
}

/**
 * Markdown from the page file; a link to a metric or a term opens the
 * catalog's screen for it, as `[[name]]` does in an older build. On a guide it reads in the shared prose look.
 */
export default function Prose({ inputs }: BlockProps) {
  const text = typeof inputs.text === "string" ? inputs.text : "";
  const linked = needsCatalogLinks(text);
  const tree = useQuery(linked ? treeQuery : { ...treeQuery, enabled: false });
  const look =
    useContext(PageDefinition)?.kind === "guide" ? "prose" : "compact";
  if (text === "") return <BlockEmpty>This block has no text.</BlockEmpty>;
  if (!linked)
    return (
      <div className="max-w-(--measure)">
        <ReportMarkdown text={text} lookup={() => undefined} look={look} />
      </div>
    );
  if (tree.error !== null) return <BlockFailure error={tree.error} />;
  if (tree.data === undefined)
    return (
      <BlockSkeleton what="the prose links" shape="prose" waits={[tree]} />
    );
  return (
    <div className="max-w-(--measure)">
      <ReportMarkdown
        text={text}
        lookup={lookup(tree.data)}
        label={labelOf(tree.data)}
        look={look}
      />
    </div>
  );
}
