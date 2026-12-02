import { createContext, useContext } from "react";
import type { MenuContent, useContextMenu } from "../../shell/context-menu";
import { readable } from "../../shell/text";
import type { LineageNode } from "./graph";

/**
 * What a card and an edge read from the canvas around them: who is picked and
 * traced, and the handlers that pick, preview and open menus. A card drawn on
 * its own, as in a test, gets none and behaves as a plain card with links.
 */
export type Board = {
  /** The card whose preview is open. */
  peek?: string;
  /** The node ids on the traced path. */
  path?: ReadonlySet<string>;
  /** Whether dots flow along the edges. */
  flow: boolean;
  /** The id of the docked preview, for `aria-controls`. */
  previewId: string;
  /** A plain click on a card: trace it and open its preview, or close it again. */
  pick: (id: string) => void;
  /** Keep a card in view while the keyboard moves through it. */
  reveal: (id: string) => void;
  /** A card's right-click menu, or null when it has none. */
  cardMenu: (id: string) => MenuContent | null;
  /** An edge's right-click menu. */
  edgeMenu: (edge: string) => MenuContent | null;
  /** Open an edge's popover from its label. */
  openEdge: (edge: string, anchor: HTMLElement) => void;
  trigger: ReturnType<typeof useContextMenu>["trigger"];
  nodes: ReadonlyMap<string, LineageNode>;
};

export const BoardContext = createContext<Board | null>(null);
export const useBoard = () => useContext(BoardContext);

/**
 * The line under the pointer and the line whose popover is open. Only lines
 * read it, so hovering a line redraws the lines and leaves the cards alone.
 */
export type Lines = { hover?: string; opened?: string };
export const LinesContext = createContext<Lines>({});
export const useLines = () => useContext(LinesContext);

/** A node's name as a person reads it. */
export function displayName(node: LineageNode) {
  return node.label ?? readable(node.name);
}
