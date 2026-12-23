import { ACCESS_WRITE_SCOPE, DATA_SCOPE, OPS_WRITE_SCOPE } from "./scopes.js";
import { SECRETS_READ_SCOPE } from "./client-ids.js";
import {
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
 * opens one that no line here names. So an operation that changes something is
 * added to a line, and the line's words must still say it.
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
      text: "Read the metrics, dimensions and data that your roles let you read",
      opens: ["list_metric_rows", "query", "read_page"],
    },
  ],
  offline_access: [
    {
      text: "Stay connected for up to 30 days without asking you again",
      opens: [],
    },
  ],
  [ACCESS_WRITE_SCOPE]: [
    {
      text: "Invite people, change their roles and suspend their access for one hour.",
      opens: ["change_access"],
    },
  ],
  [OPS_WRITE_SCOPE]: [
    {
      text: "Queue operational jobs, including rolling back what the stack serves.",
      opens: ["ops_enqueue_job"],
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
