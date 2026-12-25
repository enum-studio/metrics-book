import {
  ACCESS_WRITE_SCOPE,
  DATA_SCOPE,
  LIMITS_WRITE_SCOPE,
  OPS_WRITE_SCOPE,
} from "./scopes.js";
import { SECRETS_READ_SCOPE } from "./client-ids.js";
import {
  APPS_USE_SCOPE,
  PERSONAL_ALERTS_WRITE_SCOPE,
  QUESTIONS_WRITE_SCOPE,
} from "./requested-scope.js";

/**
 * What a person grants when they approve a sign-in, in the words the approval
 * page shows. Every line names what it stands for: the API operations a
 * command line sign-in may call, or the MCP tools a connected app may use.
 *
 * grants_security_test.ts holds the two together. It takes the operations and
 * the scope each needs from the published contract, and fails when a scope
 * opens one that no line here names. So an operation that changes something, or
 * reads what only an admin or an operator may, is added to a line, and the line's words must
 * still say it.
 */
export type GrantLine = {
  text: string;
  /** What the line stands for: operation ids, or tool names for an app. */
  opens: readonly string[];
};

/** A sign-in of the command line (`mb`), approved on the device page. */
export const CLI_GRANTS: Readonly<Record<string, readonly GrantLine[]>> = {
  [DATA_SCOPE]: [
    {
      text: "Read the metrics, dimensions and data that your roles let you read, and download pages as files. That includes the names and email addresses of the people who own them, and the names of people who ask, answer, write notes or may edit your teams' alerts, which can be their email address",
      opens: [
        "access_test",
        "export_page",
        "list_metric_rows",
        "open_prefetched_page",
        "preview_alert",
        "query",
        "read_page",
        "request_model_profile",
        "test_alert",
      ],
    },
    {
      text: "If you are an admin, also read who has access, with their email addresses, roles and what they can do, what is left of their limits on actions, what their assistants get, the open invitations, the service accounts, how much Metrics Book is used, the audit log, what each team's home shows, who may edit its alerts, what a change of access would open, who paused which app or connection and why, the limits on the data warehouse, and what each person spends on AI",
      opens: [
        "get_ask_limits",
        "get_curated_team",
        "get_person_access",
        "get_person_actions",
        "get_person_assistants",
        "get_usage_report",
        "get_warehouse_resources",
        "list_alert_editors",
        "list_access_assignments",
        "list_access_invitations",
        "list_access_pauses",
        "list_access_roles",
        "list_action_rights",
        "list_role_assistants",
        "list_curated_teams",
        "list_people",
        "list_policy_tag_people",
        "list_service_accounts",
        "preview_access_change",
        "read_audit",
      ],
    },
    {
      text: "If you may read operations, also read how the stack runs: its checks, its data loads, syncs and other jobs, what got slower since the last version, how busy the server is and how long queries take. That includes the SQL other people ran on data you may read, with the values they filtered by",
      opens: [
        "ops_chain",
        "ops_check",
        "ops_diff",
        "ops_disk_report",
        "ops_doctor",
        "ops_metrics",
        "ops_queries",
        "ops_request",
        "ops_rollback_current",
        "ops_run",
        "ops_top",
        "ops_usage",
        "ops_whoami",
        "list_syncs",
        "read_sync_review",
        "sync_status",
      ],
    },
    {
      text: "Run the actions your project offers and your roles allow, such as setting a budget, saving a note or sending rows to another system",
      opens: ["run_action", "continue_action_send"],
    },
    {
      text: "Ask and answer questions in your name, edit and delete them, and mark an answer as verified where you may",
      opens: [
        "answer_question",
        "ask_question",
        "close_question_docs",
        "delete_answer",
        "delete_question",
        "edit_answer",
        "edit_question",
        "request_question_docs",
        "unverify_answer",
        "verify_answer",
      ],
    },
    {
      text: "Create, change and remove your own alerts, and the alerts of teams where you may edit them, and find who an address belongs to, to name them in a shared alert",
      opens: [
        "create_personal_alert",
        "create_team_alert",
        "delete_team_alert",
        "find_alert_recipient",
        "mute_team_alert",
        "remove_personal_alert",
        "reset_personal_alert",
        "reset_team_alert",
        "set_personal_alert_limit",
        "update_team_alert",
      ],
    },
    {
      text: "Change your own home, pins, saved items, followed metrics and notifications",
      opens: [
        "add_pin",
        "create_saved_folder",
        "create_saved_view",
        "delete_saved_folder",
        "follow_metric",
        "read_notification",
        "read_notifications",
        "record_visit",
        "remove_pin",
        "remove_saved_item",
        "remove_saved_view",
        "reorder_pins",
        "restore_saved_folder",
        "save_block",
        "save_item",
        "set_home_preferences",
        "set_notification_settings",
        "unfollow_metric",
        "update_saved_folder",
        "update_saved_item",
      ],
    },
  ],
  offline_access: [
    {
      text: "Stay signed in without asking you again while you are signed in here, for a day at most",
      opens: [],
    },
  ],
  [ACCESS_WRITE_SCOPE]: [
    {
      text: "For one hour: invite people, change their roles, and suspend their access or give it back",
      opens: ["change_access"],
    },
    {
      text: "Make one-time links that set a new password for a person. A link not used yet keeps working after the hour, for up to 24 hours, unless this access is revoked first",
      opens: ["issue_password_link"],
    },
    {
      text: "Pause an app or a connection for everyone, and resume it",
      opens: ["pause_access", "resume_access"],
    },
    {
      text: "Create and remove the keys of service accounts. A key it creates keeps working after the hour: an API key for up to 90 days, a signing key until its account's age limit, or until someone removes it",
      opens: [
        "add_service_account_key",
        "create_service_account_api_key",
        "revoke_service_account_api_key",
        "revoke_service_account_key",
      ],
    },
    {
      text: "See which apps and command lines everyone has connected, and disconnect them",
      opens: ["list_connections", "revoke_connection"],
    },
    {
      text: "Change what each team's home shows, who may edit a team's alerts, who owns a metric and people's titles",
      opens: [
        "change_team_curation",
        "set_alert_editors",
        "set_metric_owner",
        "set_person_title",
        "unset_metric_owner",
      ],
    },
    {
      text: "Change the limits on how much the data warehouse may read and use each day",
      opens: ["reset_warehouse_resources", "set_warehouse_resources"],
    },
  ],
  [LIMITS_WRITE_SCOPE]: [
    {
      text: "For one hour: change how much Ask AI in search and search may spend on AI, for everyone and for one person",
      opens: ["set_ask_limits"],
    },
  ],
  [OPS_WRITE_SCOPE]: [
    {
      text: "For one hour: load all data again, rebuild it and publish the reports",
      opens: ["ops_start_chain"],
    },
    {
      text: "Run maintenance jobs, including going back to an earlier version of the published data",
      opens: ["ops_enqueue_job"],
    },
    {
      text: "Send data to the systems your project syncs to, or discard what waits to be sent",
      opens: ["sync_discard", "sync_run"],
    },
  ],
  [SECRETS_READ_SCOPE]: [
    {
      text: "Read the names and states of the secrets this stack uses, for one hour. It never sees a value or its last characters.",
      opens: ["list_secrets"],
    },
  ],
};

/** An app or an agent a person connects, approved on the consent page. */
export const APP_GRANTS: Readonly<Record<string, readonly GrantLine[]>> = {
  openid: [{ text: "Know who you are", opens: [] }],
  profile: [{ text: "See your name", opens: [] }],
  offline_access: [
    {
      text: "Stay connected for up to 30 days without asking you again",
      opens: [],
    },
  ],
  [DATA_SCOPE]: [
    {
      text: "Read the metrics, dimensions and data that your roles let you read",
      opens: [],
    },
    {
      text: "If you may read operations, see when each data source was loaded, and how each load and the build after it went",
      opens: [],
    },
    {
      text: "Read your own alerts, the metrics you follow, and the notes people wrote on what you may read",
      opens: [],
    },
    {
      text: "See the names of the people here, and find who an address belongs to",
      opens: [],
    },
  ],
  [PERSONAL_ALERTS_WRITE_SCOPE]: [
    {
      text: "Create and remove personal alerts for your account.",
      opens: ["create_personal_alert", "remove_personal_alert"],
    },
  ],
  [QUESTIONS_WRITE_SCOPE]: [
    {
      text: "Ask questions about metrics, datasets, pages and reports in your name.",
      opens: ["ask_question"],
    },
  ],
  // Its tools are the project's own (services/assistant-tools.ts), each behind a choice.
  [APPS_USE_SCOPE]: [
    {
      text: "Use your apps as far as you let it for each one, and nothing in an app that is Off",
      opens: [],
    },
  ],
};

/** The lines a page shows for these scopes; one nothing describes shows its own name. */
export const grantTexts = (
  grants: Readonly<Record<string, readonly GrantLine[]>>,
  scopes: readonly string[],
): string[] =>
  scopes.flatMap((scope) =>
    Object.hasOwn(grants, scope)
      ? (grants[scope] ?? []).map(({ text }) => text)
      : [scope],
  );
