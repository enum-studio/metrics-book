import type { ActionRightsReader } from "../src/services/action-rights.js";

/** For an app whose test is not about who may do what with an action. */
export const noActionRights: ActionRightsReader = {
  count: () => 0,
  table: () => Promise.resolve({ actions: [] }),
  held: () => Promise.resolve({ door: "browser", actions: [] }),
};
