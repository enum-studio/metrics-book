/*
 * What a block needs live beside its picture: an app's figures and columns,
 * what its rows open and press. The default here is the still form, which asks
 * no app and is all the renderer carries (preview-bundle.test.ts). The app's
 * own screens put live-side-app.tsx in its place, so a block never imports the
 * bridge itself.
 */
import { createContext, createElement } from "react";
import type { holdStopped } from "../../apps/gate";
import type { useLiveTiles } from "./live-tiles";
import { csvWide, useCsvNotes } from "./block-csv";
import { usePageDefinition } from "./records/data";
import type { useLiveColumns } from "./table/live-columns";
import { liveRefs, type LivePage } from "./table/live-data";
import { liveLine, liveMissing } from "./table/live-file";
import type { useRowOpen } from "./table/row-open";
import type { useAppPress } from "./table/row-press";

export type LiveSide = {
  useLiveTiles: typeof useLiveTiles;
  useLiveColumns: typeof useLiveColumns;
  useRowOpen: typeof useRowOpen;
  useAppPress: typeof useAppPress;
  holdStopped: typeof holdStopped;
};

/** A block's `live` as a file says it: a line for each app, and no figure. */
function useStill(live: unknown, className = "space-y-1") {
  const page: LivePage | undefined = usePageDefinition();
  const refs = liveRefs(live);
  const missing = liveMissing(page, refs);
  const under =
    missing.length === 0
      ? null
      : createElement(
          "div",
          { className },
          missing.map((said) => liveLine(said, said)),
        );
  return { refs, missing, under };
}

const STILL: LiveSide = {
  useLiveTiles(live, _, columns) {
    const { refs, missing, under } = useStill(live, "tiles-left-out space-y-1");
    // The block's CSV holds no live figure, and says so as its other files do.
    useCsvNotes(csvWide(missing, columns));
    return { tiles: [], under, absent: refs.length };
  },
  useLiveColumns({ live }) {
    const { missing, under } = useStill(live);
    return {
      head: [],
      cells: () => [],
      blank: [],
      under,
      left: under,
      missing,
      columns: [],
      values: () => ({}),
    };
  },
  // A picture has nothing to press, and no menu to say what a person may.
  useRowOpen: () => null,
  useAppPress: () => () => null,
  holdStopped: () => undefined,
};

export const LiveSideContext = createContext<LiveSide>(STILL);
