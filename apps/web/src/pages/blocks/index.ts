import { lazy } from "react";
import { withLiveSide } from "./live-side-app";
import AppMap from "./map/app-map";
import Prose from "./prose";
import { pageBlocks } from "./registry";
import type { Block } from "./types";

// An app's frame and bridge load only for a page that holds a view.
const AppView = lazy(() => import("./app-view"));

/** The blocks of the app's own screens, each with its live side. */
export const BLOCKS: Readonly<Record<string, Block>> = Object.fromEntries(
  Object.entries({ ...pageBlocks(Prose), map: AppMap, app: AppView }).map(
    ([name, block]) => [name, withLiveSide(block)],
  ),
);
