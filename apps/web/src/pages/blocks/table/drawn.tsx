import { Suspense, useCallback, useMemo, useRef } from "react";
import { Loading } from "../../../shell/states";
import { DrawnMarks, type DrawnChoices } from "../drawn-marks";
import type { BlockProps } from "../types";
import type { DrawnFigures } from "../drawn-marks";

/**
 * A table's marks drawn by its page's script. The table keeps its toolbar,
 * notices and row count around them, and the script reads the rows the table
 * would show, in its order, with the reader's choices.
 */
export function DrawnTable({
  script,
  data,
  chosen,
  choices,
  choose,
  inputs,
  filters,
  parameter,
  pending,
  figures,
  ...props
}: BlockProps &
  Required<DrawnChoices> & {
    script: string;
    figures: DrawnFigures;
    data: unknown;
    /** A newer answer is being read; the drawing keeps the last one. */
    pending: boolean;
  }) {
  // The frame draws again for a new answer or choice, not for every render of
  // the table, which builds these anew each time.
  const shape = JSON.stringify({
    data,
    figures,
    chosen,
    choices,
    inputs,
    filters,
    parameter,
  });
  const given = useMemo(
    () =>
      JSON.parse(shape) as {
        data: unknown;
        figures: DrawnFigures;
        chosen: DrawnChoices["chosen"];
        choices: DrawnChoices["choices"];
        inputs: BlockProps["inputs"];
        filters: BlockProps["filters"];
        parameter: BlockProps["parameter"];
      },
    [shape],
  );
  const latest = useRef(choose);
  latest.current = choose;
  const stable = useCallback(
    (name: string, value: unknown) => latest.current(name, value),
    [],
  );
  return (
    <Suspense fallback={<Loading what="the drawing" />}>
      <DrawnMarks
        {...props}
        inputs={given.inputs}
        filters={given.filters}
        parameter={given.parameter}
        script={script}
        data={given.data}
        figures={given.figures}
        chosen={given.chosen}
        choices={given.choices}
        choose={stable}
        pending={pending}
      />
    </Suspense>
  );
}
