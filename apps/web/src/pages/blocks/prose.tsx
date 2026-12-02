import { useQuery } from "@tanstack/react-query";
import { Markdown } from "../../catalog/markdown/markdown";
import { labelOf, lookup } from "../../catalog/terms/data";
import { treeQuery } from "../../api/catalog";
import { Loading } from "../../shell/states";
import { BlockEmpty, BlockFailure } from "./state";
import type { BlockProps } from "./types";

export function needsCatalogLinks(text: unknown) {
  return typeof text === "string" && /[\[`<]/.test(text);
}

/** Markdown from the page file; `[[name]]` opens the catalog's screen for that metric or term. */
export default function Prose({ inputs }: BlockProps) {
  const text = typeof inputs.text === "string" ? inputs.text : "";
  const linked = needsCatalogLinks(text);
  const tree = useQuery(linked ? treeQuery : { ...treeQuery, enabled: false });
  if (text === "") return <BlockEmpty>This block has no text.</BlockEmpty>;
  if (!linked)
    return (
      <div className="max-w-(--measure)">
        <Markdown text={text} lookup={() => undefined} />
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
      />
    </div>
  );
}
