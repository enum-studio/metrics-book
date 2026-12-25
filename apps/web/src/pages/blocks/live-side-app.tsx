/*
 * The live side of the blocks on the app's own screens (live-side.ts). Only
 * those import this file: it brings the bridge to an app with it.
 */
import type { ReactNode } from "react";
import { holdStopped } from "../../apps/gate";
import { LiveSideContext, type LiveSide } from "./live-side";
import { useLiveTiles } from "./live-tiles";
import { useLiveColumns } from "./table/live-columns";
import { useRowOpen } from "./table/row-open";
import { useAppPress } from "./table/row-press";
import type { Block, BlockProps } from "./types";

const LIVE: LiveSide = {
  useLiveTiles,
  useLiveColumns,
  useRowOpen,
  useAppPress,
  holdStopped,
};

export function WithLiveSide({ children }: { children: ReactNode }) {
  return (
    <LiveSideContext.Provider value={LIVE}>{children}</LiveSideContext.Provider>
  );
}

export const withLiveSide = (Drawn: Block): Block =>
  function Live(props: BlockProps) {
    return (
      <WithLiveSide>
        <Drawn {...props} />
      </WithLiveSide>
    );
  };
