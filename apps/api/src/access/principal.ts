import type { DataDays } from "@metrics-book/charts/page-filters";

/** The credential a download follows after its bearer has left the request. */
export type Connection =
  | { kind: "session"; id: string }
  | { kind: "api_key"; id: string }
  | {
      kind: "oauth";
      id: string;
      /** The sign-in that approved it; null once a connector outlives it. */
      sessionId: string | null;
      issuedAt: number;
      expiresAt: number;
    }
  | { kind: "key_pair"; id: string; expiresAt: number };

/**
 * What a person or service account was given under a name: a list of text, or one
 * number, always a ceiling: the most they may, such as a refund limit.
 */
export type AssignedValue = string[] | number;

/**
 * The texts assigned under a name. A number is none, as a name nobody assigned is,
 * so a row rule, `within` and an app's token never read one.
 */
export function assignedTexts(
  attributes: Readonly<Record<string, AssignedValue>>,
  name: string,
): readonly string[] {
  const value = Object.hasOwn(attributes, name) ? attributes[name] : undefined;
  return Array.isArray(value) ? value : [];
}

/** What an action's `roles` say, as a word and never in a list, for every signed-in person. */
export const EVERYONE = "everyone";

/** Who is calling, and through which door. */
export type Principal = {
  kind: "person" | "service_account" | "anonymous" | "channel";
  /** The user id, the service account name, "anonymous" (or `guest`), or "channel:<name>" (channel-reader.ts). */
  id: string;
  /** Resolved on every request, never kept in a token or session. */
  roles: string[];
  /** Assigned values used by Cerbos policies and declared semantic row rules. */
  attributes: Record<string, AssignedValue>;
  via:
    | "browser"
    | "mcp"
    | "api"
    | "cli"
    | "download_link"
    | "alert_check"
    | "alert_test";
  /** OAuth client for mcp and cli, or the check id for alert_check. */
  client_id: string | null;
  /**
   * The browser session that approved the token, for mcp and cli tokens, so an
   * audited query traces back to it. Absent for a session or a service account.
   */
  sid?: string;
  scopes?: readonly string[];
  /** The verified single-role preview token records the inputs of metadata responses. */
  observePreviewCatalog?: (datasets: string[]) => Promise<void>;
  /** A short, read-only export renderer; never a browser or write credential. */
  page_export?: {
    id: string;
    catalog_datasets: string[];
    query_datasets: string[];
    row_scopes: Record<string, string | null>;
    alert_sources: Record<string, string>;
    alert_receipts?: Record<string, string>;
    record_sources: Record<string, string[]>;
    attachment_sources?: Record<string, Record<string, string[]>>;
    alert_rules: string[];
    reference_date: string;
    /** The days its numbers end on. Absent in an export asked for before they were pinned. */
    days?: DataDays;
    /** The export's format; its page read plans only the blocks the format draws. */
    format: string;
    /** A picture's one block, by its place on the page the renderer draws; its read plans that block alone. */
    block?: string;
    conditions: {
      dataset: string;
      condition: string;
      /** Only the page planner may use the exact period of one of these waterfall queries. */
      waterfall?: {
        date: string;
        range: { start: string; end: string };
        metrics: string[];
      }[];
    }[];
    /**
     * The queries of the entity's own name, status and facts, whole: only the
     * page planner may run one without the export's pinned periods.
     */
    entity_reads?: {
      dataset: string;
      aql: string;
      filters: {
        field: string;
        operator: string;
        values: (string | boolean)[];
      }[];
    }[];
    /**
     * The dimension and entity filters each query of the export's page read
     * must carry; the renderer's credential always sets them.
     */
    filters: {
      field: string;
      operator: string;
      values: (string | boolean)[];
    }[];
  };
  /**
   * Set on a read the browser makes ahead of a click (services/page-prefetch.ts):
   * the id every audit row of it carries. It only lowers the read's place in
   * the queue and its share of the rate limit, and leaves its rows out of usage
   * counts until the page is opened. No access, masking or audit decision
   * reads it.
   */
  prefetch?: { id: string };
  /**
   * Set at the action routes alone (rest/actions.ts), for a visitor of an open demo
   * whose cookie names a guest: `id` is then theirs, `guest:<uuid>`, and never the
   * shared "anonymous". `actions` are the ones that take guests, and `address` is the
   * digest that their address is counted under.
   */
  guest?: { id: string; actions: ReadonlySet<string>; address: string };
  /**
   * Set on a read an app asked for (services/app-reads.ts): the app, the read
   * and the policy tags its reviewed file lists under `unmask`. Every other
   * tag stays masked, whatever the caller may see, since the numbers leave for
   * the app's origin. It only narrows: a tag listed is still Cerbos's to
   * decide. Credentials never populate it.
   */
  app_read?: { app: string; read: string; unmask: readonly string[] };
  /** Internal alert preview context; credentials never populate it. */
  alert_test?: { actor: Principal; request_id: string };
  connection?: Connection;
  /**
   * Set where the api builds a question about somebody who is not calling, such as
   * whom to tell or what a role gives, and for the person whose own browser has an
   * app's page open, which reads through the app's server. Without it, a person without a connection is
   * taken for their assistant (access/action-question.ts). Credentials never set it.
   */
  nobody_calls?: true;
  /**
   * The connector's grant behind a dry run that is worked out for the person alone
   * (services/assistant-requests.ts). The database takes no record without a live
   * credential, also one it undoes, and a connector may have no browser session left. It
   * decides nothing about who asks. Credentials never set it.
   */
  rests_on?: Connection;
  /**
   * The door a person's assistant asked through, set where the person approves what it
   * asked for (services/assistant-requests.ts) and where that send is asked about again.
   * The person is then the person alone, at their own door, and a policy still reads who
   * began it in `asked_via`. Credentials never set it.
   */
  asked_via?: "assistant" | "cli" | "api";
  impersonation?: {
    id: string;
    actor_person_id: string;
    actor_session_id: string;
    expires_at: string;
  };
};

/**
 * Whether the caller is a person signed in through `mb`, the first-party CLI:
 * an OAuth token issued to the fixed `mb-cli` client and presented to the
 * API. Another OAuth client, an API key or MCP is not `mb`.
 */
export function viaMbCli(principal: Principal): boolean {
  const connection = principal.connection;
  return (
    principal.kind === "person" &&
    principal.via === "api" &&
    principal.client_id === "mb-cli" &&
    connection?.kind === "oauth" &&
    connection.id === "mb-cli"
  );
}

/** The channels a person's name may travel on. */
const NAME_CHANNELS: readonly Principal["via"][] = [
  "browser",
  "mcp",
  "api",
  "cli",
];

/**
 * Whether a caller is told who other people are: a signed-in person or a
 * service account, on a channel listed above. A visitor, an export renderer
 * and a preview are not. It is a list of who may be told, so a new kind of
 * caller is told nothing until it is added.
 */
export function mayNamePeople(principal: Principal): boolean {
  return (
    (principal.kind === "person" || principal.kind === "service_account") &&
    NAME_CHANNELS.includes(principal.via) &&
    principal.page_export === undefined &&
    principal.alert_test === undefined &&
    principal.observePreviewCatalog === undefined
  );
}

/**
 * Whether a channel may carry another person's email address. Only a person's
 * own browser session and `mb` do; MCP and every other OAuth client get the
 * name (docs/specs/2026-11-07-people-access.md: no service-account or MCP
 * access to people's addresses). An impersonating admin reads as MCP does.
 */
export function mayCarryEmail(principal: Principal): boolean {
  if (
    !mayNamePeople(principal) ||
    principal.kind !== "person" ||
    principal.impersonation !== undefined
  )
    return false;
  if (principal.via === "browser")
    return principal.connection?.kind === "session";
  return viaMbCli(principal);
}

/**
 * The name a caller is told for a person or account, or null. Every answer
 * that names someone goes through here. A sign-in with no name of its own
 * stores its email address as the name, so a name holding `@` goes only where
 * an address may.
 */
export function nameFor(
  principal: Principal,
  name: string | null | undefined,
): string | null {
  if (!name || !mayNamePeople(principal)) return null;
  return name.includes("@") && !mayCarryEmail(principal) ? null : name;
}

/** The original sign-in behind a browser or delegated person credential. */
export function session(principal: Principal): string | null {
  const connection = principal.connection;
  return connection?.kind === "session"
    ? connection.id
    : connection?.kind === "oauth"
      ? connection.sessionId
      : null;
}
