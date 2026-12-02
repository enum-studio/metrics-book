import {
  BaseEdge,
  EdgeLabelRenderer,
  getBezierPath,
  type Edge,
  type EdgeProps,
} from "@xyflow/react";
import { useLayoutEffect, useRef } from "react";
import { displayName, useBoard, useLines } from "./board";

export type StepData = { label: string; edgeType: string };
export type StepEdge = Edge<StepData, "step">;

/** Dots per edge, and how long one takes from end to end. */
const BEADS = 3;
const SLOW_S = 7;
const LIT_S = 3.2;

/**
 * One step of the lineage: the line, dots that move the way data moves, and a
 * label that shows on hover, focus and the traced path. The label is a button:
 * it opens the step's popover, and its right-click menu is the edge's.
 */
export function LineageEdge({
  id,
  source,
  target,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  data,
}: EdgeProps<StepEdge>) {
  const board = useBoard();
  const lines = useLines();
  const [path, labelX, labelY] = getBezierPath({
    sourceX,
    sourceY,
    targetX,
    targetY,
    sourcePosition,
    targetPosition,
  });
  const label = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    // Placed through the CSSOM: the CSP refuses a style attribute.
    label.current?.style.setProperty(
      "transform",
      `translate(-50%, -50%) translate(${String(labelX)}px, ${String(labelY)}px)`,
    );
  }, [labelX, labelY]);
  const lit = board?.path?.has(source) === true && board.path.has(target);
  const dim = board?.path !== undefined && !lit;
  const shown = lines.hover === id || lines.opened === id || lit;
  const from = board?.nodes.get(source),
    to = board?.nodes.get(target);
  const text = data?.label ?? "";
  const duration = lit ? LIT_S : SLOW_S;
  return (
    <>
      <BaseEdge id={id} path={path} interactionWidth={18} />
      {board?.flow && !dim && (
        <g className="lineage-beads" aria-hidden="true">
          {Array.from({ length: BEADS }, (_, index) => {
            const begin = `${(-(duration / BEADS) * index).toFixed(2)}s`;
            return (
              <circle key={index} r={lit ? 3.2 : 2.6} fillOpacity="0">
                <animateMotion
                  dur={`${String(duration)}s`}
                  begin={begin}
                  repeatCount="indefinite"
                  path={path}
                />
                <animate
                  attributeName="fill-opacity"
                  values="0;0.8;0.8;0"
                  keyTimes="0;0.14;0.82;1"
                  dur={`${String(duration)}s`}
                  begin={begin}
                  repeatCount="indefinite"
                />
              </circle>
            );
          })}
        </g>
      )}
      {board && text && from && to && (
        <EdgeLabelRenderer>
          <button
            ref={label}
            type="button"
            className="lineage-edge-label nodrag nopan"
            data-edge-id={id}
            data-shown={shown ? "" : undefined}
            data-dim={dim ? "" : undefined}
            data-context-target=""
            aria-haspopup="dialog"
            aria-label={`${displayName(from)} to ${displayName(to)}: ${text}`}
            onClick={(event) => {
              // React bubbles through the label's portal to the edge, whose
              // own click would toggle the same step shut again.
              event.stopPropagation();
              board.openEdge(id, event.currentTarget);
            }}
            {...board.trigger(() => board.edgeMenu(id))}
          >
            {text}
          </button>
        </EdgeLabelRenderer>
      )}
    </>
  );
}
