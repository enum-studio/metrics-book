/**
 * The core's two layouts as mb build resolves them into the page catalog
 * (packages/layouts/README.md): the `layout_definition` every catalog page holds.
 * test_layouts.py fails when resolved.json is not what mb build resolves.
 */
import resolved from "../../../packages/layouts/resolved.json" with { type: "json" };
import type { LayoutDefinition } from "../src/access/page-catalog.js";

export const STANDARD_LAYOUT = resolved.standard as LayoutDefinition;

export const FILL_LAYOUT = resolved.fill as LayoutDefinition;
