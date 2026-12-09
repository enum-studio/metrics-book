import { useQuery } from "@tanstack/react-query";
import { useContext } from "react";
import { Markdown } from "../../catalog/markdown/markdown";
import { labelOf, lookup } from "../../catalog/terms/data";
import { treeQuery } from "../../api/catalog";
import { Loading } from "../../shell/states";
import { PageDefinition } from "../definition-context";
import { BlockEmpty, BlockFailure } from "./state";
import type { BlockProps } from "./types";

export function needsCatalogLinks(text: unknown) {
  return typeof text === "string" && /[\[`<]/.test(text);
}

/**
 * Markdown from the page file; `[[name]]` opens the catalog's screen for that
 * metric or term. On a guide it reads in the shared prose look.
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
        <Markdown text={text} lookup={() => undefined} look={look} />
      </div>
    );
  if (tree.error !== null) return <BlockFailure error={tree.error} />;
  if (tree.data === undefined) return <Loading what="the prose links" />;
  return (
    <div className="max-w-(--measure)">
      <Markdown
        text={text}
        lookup={lookup(tree.data)}
        label={labelOf(tree.data)}
        look={look}
      />
    </div>
  );
}
