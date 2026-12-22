import type { AppliesWhen } from "@metrics-book/charts/page-queries";
import { createContext } from "react";

/**
 * Whether a tile's number exists for the open entity, by the entity's own
 * field: "no" only where the field says so in the clear. A page without an
 * entity, and a field that is empty, masked or could not be read, say nothing.
 */
export type AppliesHere = (rule: AppliesWhen) => "no" | "unsaid" | "waiting";

export const AppliesHereContext = createContext<AppliesHere>(() => "unsaid");
