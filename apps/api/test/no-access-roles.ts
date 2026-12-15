import type { AccessRoles } from "../src/services/access-roles.js";

/** For an app whose test is not about what each role opens. */
export const noAccessRoles = (): Promise<AccessRoles> =>
  Promise.resolve({
    roles: [],
    datasets: 0,
    restricted_datasets: 0,
    truncated: false,
  });
