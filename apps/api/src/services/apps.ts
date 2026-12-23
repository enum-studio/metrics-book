import { createHash } from "node:crypto";
import type { Pool } from "pg";
import type { AccessResource, Authorizer } from "../access/authorize.js";
import type { ProjectApp } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import type { AuditLog } from "../audit/audit-log.js";
import type { AppStatement, AppToken } from "../auth/app-token.js";
import { invalidName } from "./audit-name.js";
import { notFound, ServiceError, unavailable } from "./service-error.js";
import { CHUNK } from "./visibility.js";

/**
 * Whether the caller is a person at their own browser session: the only one an
 * app is shown to or signed for. A service account, an assistant, the CLI, an
 * open demo's visitor, an export and an admin viewing as someone are not.
 */
export function ownBrowserSession(principal: Principal): boolean {
  return (
    principal.kind === "person" &&
    principal.via === "browser" &&
    principal.connection?.kind === "session" &&
    principal.impersonation === undefined &&
    principal.page_export === undefined &&
    principal.alert_test === undefined &&
    principal.observePreviewCatalog === undefined
  );
}

/** An app a person may open, and the names of its permissions they hold. */
export type OpenedApp = { app: ProjectApp; held: string[] };

const permissionsOf = ({ permissions }: ProjectApp) =>
  Object.entries(permissions).sort(([one], [other]) => (one < other ? -1 : 1));

/** What Cerbos is asked about one app: opening it, then each permission by name. */
function resourcesOf(app: ProjectApp): AccessResource[] {
  const permissions = permissionsOf(app);
  return [
    {
      kind: "app",
      id: app.name,
      attr: {
        app: app.name,
        roles: [...new Set(permissions.flatMap(([, { roles }]) => roles))],
      },
    },
    ...permissions.map(([permission, { roles, writes, sensitive }]) => ({
      kind: "app_permission" as const,
      id: `${app.name}.${permission}`,
      attr: {
        app: app.name,
        permission,
        roles,
        writes: writes === true,
        sensitive: sensitive === true,
      },
    })),
  ];
}

/**
 * Which of these apps the person may open: Cerbos allows `open` on the app and
 * `hold` on one of its permissions at least. Cerbos failing answers 503 and
 * never an app.
 */
export async function openApps(
  authorizer: Authorizer,
  principal: Principal,
  apps: readonly ProjectApp[],
): Promise<OpenedApp[]> {
  if (apps.length === 0 || !ownBrowserSession(principal)) return [];
  const asked = apps.map(resourcesOf);
  const all = asked.flat();
  const batches: AccessResource[][] = [];
  for (let start = 0; start < all.length; start += CHUNK)
    batches.push(all.slice(start, start + CHUNK));
  let decisions: boolean[];
  try {
    decisions = (
      await Promise.all(
        batches.map((batch) =>
          authorizer.authorize(
            principal,
            { app: ["open"], app_permission: ["hold"] },
            batch,
          ),
        ),
      )
    ).flat();
  } catch (cause) {
    throw unavailable(cause);
  }
  let start = 0;
  return apps.flatMap((app, index) => {
    const count = asked[index]?.length ?? 0;
    const [open, ...holds] = decisions.slice(start, start + count);
    start += count;
    const held = permissionsOf(app)
      .filter((_, position) => holds[position] === true)
      .map(([permission]) => permission);
    return open === true && held.length > 0 ? [{ app, held }] : [];
  });
}

/** The person's assigned values the app's file asks for; [] for one they have none of. */
const attributesFor = (app: ProjectApp, principal: Principal) =>
  Object.fromEntries(
    (app.attributes ?? []).map((name) => [
      name,
      [...(principal.attributes[name] ?? [])],
    ]),
  );

type Screen = {
  name: string;
  label: string;
  icon: string | null;
  path: string;
};
const screensOf = ({ app, held }: OpenedApp): Screen[] =>
  Object.entries(app.screens).flatMap(([name, screen]) =>
    held.includes(screen.permission)
      ? [
          {
            name,
            label: screen.label,
            icon: screen.icon ?? null,
            path: screen.path,
          },
        ]
      : [],
  );

/** One app as the shell shows it to a person who may open it. */
export function shellApp(opened: OpenedApp, principal: Principal) {
  const { app, held } = opened;
  return {
    name: app.name,
    label: app.label,
    origin: app.origin,
    // The person, what they hold and the values the app is told of them are in
    // it, so any change of the three ends the frame, as a changed file does.
    version: createHash("sha256")
      .update(
        JSON.stringify([
          app,
          principal.id,
          held,
          attributesFor(app, principal),
        ]),
      )
      .digest("hex")
      .slice(0, 16),
    screens: screensOf(opened),
    permissions: held,
    labels: Object.fromEntries(
      Object.entries(app.permissions).map(([name, { label }]) => [name, label]),
    ),
    actions: app.actions ?? [],
    records: app.records ?? [],
    pages: app.links ?? [],
    opens: app.opens ?? {},
  };
}

/**
 * A shell.yml entry of an app as this person sees it, or none: its named
 * screen while they hold its permission, else the first screen they hold.
 */
export function shellAppEntry(
  entry: { app: string; screen?: string | undefined },
  opened: readonly OpenedApp[],
) {
  const found = opened.find(({ app }) => app.name === entry.app);
  if (found === undefined) return [];
  const screens = screensOf(found);
  const screen =
    entry.screen === undefined
      ? screens[0]
      : screens.find(({ name }) => name === entry.screen);
  if (screen === undefined) return [];
  return [
    {
      app: entry.app,
      screen: entry.screen ?? null,
      label: entry.screen === undefined ? found.app.label : screen.label,
      icon: screen.icon,
      path: screen.path,
    },
  ];
}

/** Stands in for an unknown name, so it costs the same decision as a hidden one. */
const UNKNOWN: ProjectApp = {
  name: "unknown",
  label: "unknown",
  owner: "unknown",
  contract: "trial-1",
  origin: "https://unknown.invalid",
  permissions: { none: { label: "none", roles: [] } },
  screens: {},
};

export type AppsDeps = {
  /** At this deployment's origins (access/app-origins.ts). */
  apps: readonly ProjectApp[];
  authorizer: Authorizer;
  /** Backed by the deadlined audit_writer pool. */
  audit: AuditLog;
  /** Reads the person's own name and address, with a deadline. */
  pool: Pick<Pool, "query">;
  /** Signs with the token issuer's key (auth/app-token.ts). */
  sign: (statement: AppStatement) => Promise<AppToken>;
};

/**
 * The apps with a backend of their own: the signed statement one gets of the
 * person in front of it (docs/specs/2026-12-23-apps-and-their-contracts.md,
 * D3), and the origins that person's page may frame (D11).
 */
export function createApps({ apps, authorizer, audit, pool, sign }: AppsDeps) {
  const byName = new Map(apps.map((app) => [app.name, app]));

  /**
   * One row per token: there is no table of visits yet, so nothing here knows
   * that a visit was recorded before. Where that table will be asked.
   */
  const recordVisit = (
    principal: Principal,
    requestId: string,
    name: string,
    visit: string,
    held: readonly string[],
  ) =>
    audit.record({
      principal,
      requestId,
      action: "open_app",
      resource: { kind: "app", id: name },
      decision: "allow",
      status: "ok",
      reason: JSON.stringify({ visit, permissions: held }),
    });

  async function issue(
    principal: Principal,
    name: string,
    shown: { person: string; origin: string; visit: string },
  ) {
    if (!ownBrowserSession(principal))
      throw new ServiceError(
        403,
        "forbidden",
        "Only a person's own signed-in browser session opens an app.",
      );
    // First, so it says nothing of the app: a tab left open by someone else is
    // refused the same for every name.
    if (shown.person !== principal.id) throw changed("person");
    const app = byName.get(name);
    const [opened] = await openApps(authorizer, principal, [app ?? UNKNOWN]);
    if (app === undefined || opened === undefined)
      throw notFound("app_not_found");
    if (shown.origin !== app.origin) throw changed("origin");
    const { rows } = await pool
      .query<{ email: string; name: string }>(
        'select email, name from "user" where id = $1',
        [principal.id],
      )
      .catch((cause: unknown) => {
        throw unavailable(cause);
      });
    const [person] = rows;
    if (person === undefined) throw unavailable();
    const signed = await sign({
      aud: app.origin,
      contract: app.contract,
      sub: principal.id,
      email: person.email,
      name: person.name,
      permissions: opened.held,
      attributes: attributesFor(app, principal),
      visit: shown.visit,
    }).catch((cause: unknown) => {
      throw unavailable(cause);
    });
    return { ...signed, permissions: opened.held };
  }

  return {
    /** A token for the app on the screen, or the refusal; nothing unrecorded is answered. */
    async token(
      principal: Principal,
      requestId: string,
      name: string,
      shown: { person: string; origin: string; visit: string },
    ) {
      // A name the project does not declare could be anything (audit-name.ts).
      const recorded = byName.has(name) ? name : invalidName(name);
      try {
        const answer = await issue(principal, name, shown).catch(
          async (cause: unknown) => {
            const refused =
              cause instanceof ServiceError ? cause : unavailable(cause);
            await audit.record({
              principal,
              requestId,
              action: "open_app",
              resource: { kind: "app", id: recorded },
              decision: "deny",
              status: refused.code,
              reason: refused.code,
            });
            throw refused;
          },
        );
        await recordVisit(
          principal,
          requestId,
          name,
          shown.visit,
          answer.permissions,
        );
        return answer;
      } catch (cause) {
        throw cause instanceof ServiceError ? cause : unavailable(cause);
      }
    },
    /** The origins this person's page may frame, and no other's. */
    frameOrigins: async (principal: Principal): Promise<string[]> =>
      (await openApps(authorizer, principal, apps)).map(
        ({ app }) => app.origin,
      ),
    /** Every origin a page of this stack could name (http/security-headers.ts). */
    origins: apps.map(({ origin }) => origin),
  };
}
export type Apps = ReturnType<typeof createApps>;

/** The page on the screen is not of today's person or origin: the shell reads itself again. */
const changed = (field: "person" | "origin") =>
  new ServiceError(
    409,
    "app_changed",
    "The person signed in, or where this app runs, has changed since the page was opened.",
    undefined,
    {
      field,
      rule: "The person and the app's origin are the ones GET /api/v1/shell gives now.",
      suggestion: "Read the shell again, then open the app from it.",
    },
  );
