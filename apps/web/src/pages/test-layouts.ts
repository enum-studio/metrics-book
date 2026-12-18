import resolved from "../../../../packages/layouts/resolved.json" with { type: "json" };
import type { Page } from "./data";

/**
 * The core's two layouts as mb build resolves them into a page's
 * `layout_definition` (packages/layouts/README.md), for fixtures of a page.
 * test_layouts.py fails when resolved.json is not what mb build resolves.
 */
export const STANDARD_LAYOUT = resolved.standard as Page["layout_definition"];

export const FILL_LAYOUT = resolved.fill as Page["layout_definition"];
