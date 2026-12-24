import type { AssistantRights } from "../src/services/assistant-rights.js";
import type { AccessRolesReader } from "../src/services/access-roles.js";

/** For an app whose test is not about what each role opens. */
export const noAccessRoles: AccessRolesReader = {
  list: () =>
    Promise.resolve({
      roles: [],
      datasets: 0,
      restricted_datasets: 0,
      restricted_domain_datasets: {},
      truncated: false,
    }),
  held: () =>
    Promise.resolve({
      roles: [],
      together: {
        admin_actions: [],
        ops_actions: [],
        datasets: 0,
        restricted_datasets: 0,
        restricted_domains: [],
        restricted_domain_datasets: {},
        pages: [],
        reports: [],
        actions: [],
        record_types: [],
        target_folders: [],
        secrets: false,
        policy_tags: [],
      },
      unread_target_folders: [],
      hidden_policy_tags: [],
      row_limits: [],
      datasets: 0,
      restricted_datasets: 0,
      restricted_domain_datasets: {},
      truncated: false,
    }),
};

/** For an app whose test is not about what an assistant gets. */
export const noAssistantRights: AssistantRights = {
  ofRoles: () => Promise.resolve({ roles: [], truncated: false }),
  ofPerson: () => Promise.resolve({ tools: [], connections: [] }),
};
