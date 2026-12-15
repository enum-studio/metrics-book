import AppMap from "./map/app-map";
import Prose from "./prose";
import { pageBlocks } from "./registry";
export const BLOCKS = { ...pageBlocks(Prose), map: AppMap };
