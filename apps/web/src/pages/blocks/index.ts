import AppMap from "./map/app-map";
import Prose from "./prose";
import { pageBlocks } from "./registry";
import type { Block } from "./types";
export const BLOCKS: Readonly<Record<string, Block>> = {
  ...pageBlocks(Prose),
  map: AppMap,
};
