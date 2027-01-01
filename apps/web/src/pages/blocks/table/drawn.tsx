import { Suspense, useCallback, useMemo, useRef } from "react";
import {
  DrawnMarks,
  type DrawnChoices,
  type DrawnFigures,
} from "../drawn-marks";
import type { BlockProps } from "../types";
import { BlockSkeleton } from "../skeleton";

/**
 * The same object for as long as it holds the same: the table builds these
 * anew on every render, and one the frame starts from would start it again.
 */
function useSteady<T>(value: T): T {
  const text = JSON.stringify(value);
  return useMemo(() => JSON.parse(text) as T, [text]);
}

/**
 * A table's marks drawn by its page's script. Where the script listens, the
 * table keeps its controls, notices and row count around them, and the script
 * reads the rows the table would show, in its order, with the reader's choices.
 */
export function DrawnTable({
  script,
  choose,
  onListening,
  pending,
  ...props
}: BlockProps &
  Required<DrawnChoices> & {
    script: string;
    figures: DrawnFigures;
    data: unknown;
    /** A newer answer is being read; the drawing keeps the last one. */
    pending: boolean;
    onListening: (listens: boolean) => void;
  }) {
  // Each on its own: a sort changes the rows and not what the frame starts from.
  const given = {
    data: useSteady(props.data),
    figures: useSteady(props.figures),
    chosen: useSteady(props.chosen),
    choices: useSteady(props.choices),
    inputs: useSteady(props.inputs),
    filters: useSteady(props.filters),
    parameter: useSteady(props.parameter),
  };
  const latest = useRef(choose);
  latest.current = choose;
  const stable = useCallback(
    (name: string, value: unknown) => latest.current(name, value),
    [],
  );
  return (
    <Suspense
      fallback={
        <BlockSkeleton what="the drawing" shape="table" inputs={given.inputs} />
      }
    >
      <DrawnMarks
        {...props}
        {...given}
        script={script}
        choose={stable}
        onListening={onListening}
        pending={pending}
      />
    </Suspense>
  );
}
