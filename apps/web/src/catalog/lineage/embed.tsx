import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { lineageSearch, type LineageState } from "../../url-state";
import { isMetricId } from "../metric/identity";
import { Explorer } from "./explorer";

export default function LineageEmbed({
  node,
  depth = 1,
  compact = true,
  metrics = false,
}: {
  node: string;
  depth?: number;
  compact?: boolean;
  metrics?: boolean;
}) {
  const [state, setState] = useState<LineageState>(() =>
    lineageSearch({
      up: depth,
      down: 0,
      metrics: metrics || isMetricId(node),
      level: isMetricId(node) ? "columns" : "models",
      __TSearchSchemaInput__: "TSearchSchemaInput",
    }),
  );
  return (
    <>
      <Explorer
        key={node}
        node={node}
        state={state}
        change={(patch) => {
          setState((previous) => ({ ...previous, ...patch }));
        }}
        compact={compact}
        preview
      />
      <Link
        className="link mt-2 inline-block"
        to="/catalog/lineage/$node"
        params={{ node }}
        search={{ ...state, up: 3, view: "lineage" }}
      >
        Open full lineage
      </Link>
    </>
  );
}
