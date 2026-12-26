import { createHash } from "node:crypto";
import type { Pool } from "pg";
import {
  askedForGuest,
  HOLDS,
  permissionResources,
} from "../access/action-runs.js";
import type { AccessResource, Authorizer } from "../access/authorize.js";
import {
  type CatalogAction,
  catalogUi,
  linksOf,
  type PageCatalog,
  type ProjectApp,
} from "../access/page-catalog.js";
import { assignedTexts, type Principal } from "../access/principal.js";
import type { AuditLog } from "../audit/audit-log.js";
import {
  type AppStatement,
  type AppToken,
  GUEST_PREFIX,
} from "../auth/app-token.js";
import { invalidName } from "./audit-name.js";
import { type Held, refusePausedApp } from "./pauses.js";
import { keysMayLeave, viewMayLeave } from "./part-keys.js";
import {
  APP_GUEST_TOKEN_LIMIT,
  APP_TOKEN_LIMIT,
  createRateLimiter,
  type RateLimiter,
} from "./rate-limit.js";
import { notFound, ServiceError, unavailable } from "./service-error.js";
import { served } from "./ui.js";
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

/**
 * Whether the caller is a visitor of an open demo at the web app: the one shared
 * principal without a credential, or a guest at an action, who may open the apps that
 * take guests. An assistant without a sign-in is the same principal by another door,
 * and is not.
 */
const isVisitor = (principal: Principal): boolean =>
  principal.kind === "anonymous" &&
  (principal.id === "anonymous" || principal.guest !== undefined) &&
  principal.via !== "mcp" &&
  principal.page_export === undefined &&
  principal.alert_test === undefined &&
  principal.observePreviewCatalog === undefined;

/**
 * Whether the caller is a service account with a credential of its own at
 * /api/v1: what an app's backend signs in as (app-reads.ts). The warm-up's,
 * the compile planner's and a preview renderer's principals are not one.
 */
export function holdsAccount(principal: Principal): boolean {
  return (
    principal.kind === "service_account" &&
    principal.via === "api" &&
    (principal.connection?.kind === "api_key" ||
      principal.connection?.kind === "key_pair") &&
    principal.page_export === undefined &&
    principal.alert_test === undefined &&
    principal.observePreviewCatalog === undefined
  );
}

/**
 * Whether a service account may do this for an app: it is the account the app's
 * file names, and Cerbos allows it on `app_service`. Cerbos failing answers 503.
 */
export async function servesApp(
  authorizer: Authorizer,
  account: Principal,
  app: ProjectApp,
  action: "read" | "set_work" | "list_people",
): Promise<boolean> {
  if (!holdsAccount(account) || app.service_account !== account.id)
    return false;
  const [allowed] = await authorizer
    .authorize(account, action, [
      {
        kind: "app_service",
        id: app.name,
        attr: { app: app.name, service_account: app.service_account },
      },
    ])
    .catch((cause: unknown) => {
      throw unavailable(cause);
    });
  return allowed === true;
}

/** The project's apps, or none while its `apps` section is off (shell.yml). */
export const servedApps = (
  pages: Pick<PageCatalog, "shell" | "apps">,
): readonly ProjectApp[] =>
  served(catalogUi(pages), "apps") ? (pages.apps ?? []) : [];

/** The apps whose file reads this metric (the catalog's "used by"). */
export const appsReading = (
  apps: readonly ProjectApp[],
  dataset: string,
  metric: string,
): ProjectApp[] =>
  apps.filter((app) =>
    Object.values(app.reads ?? {}).some(({ metrics }) =>
      metrics.some(
        (each) => each.dataset === dataset && each.metric === metric,
      ),
    ),
  );

/**
 * The app as a guest gets it: its name, its screens, the permissions with
 * `guests: true` and the actions it lists, of which a guest is offered those that take
 * guests (guestActionsOf). Nothing else of the file is in it, so its reads, records,
 * work, feeds, views, live columns and links are not there to be opened, asked for or
 * named.
 */
function forGuests(app: ProjectApp): ProjectApp[] {
  const permissions = Object.fromEntries(
    Object.entries(app.permissions).filter(([, { guests }]) => guests === true),
  );
  if (Object.keys(permissions).length === 0) return [];
  const { name, label, owner, contract, origin, actions } = app;
  const screens = Object.fromEntries(
    Object.entries(app.screens).filter(([, { permission }]) =>
      Object.hasOwn(permissions, permission),
    ),
  );
  return [
    {
      name,
      label,
      owner,
      contract,
      origin,
      permissions,
      screens,
      ...(actions !== undefined && { actions }),
    },
  ];
}

/** The names of the apps that take guests, for the gate (access/anonymous.ts). */
export const guestAppsOf = (apps: readonly ProjectApp[]): ReadonlySet<string> =>
  new Set(apps.flatMap(forGuests).map(({ name }) => name));

/**
 * The names of the actions that take a guest of an open demo: one on an operation of an
 * app that lists it, whose permission says `guests: true`, and that is only a key and
 * its fields. One with a policy of its own, a total, a row of ours or a value a person
 * is given is asked again later or is about somebody, and takes no guest.
 */
export const guestActionsOf = (
  apps: readonly ProjectApp[],
  actions: readonly CatalogAction[],
): ReadonlySet<string> =>
  new Set(
    actions.flatMap((action) => {
      const { name, target, policy, totals, entity, starts_from } = action;
      if (!("app" in target) || target.policy !== undefined || target.sensitive)
        return [];
      const app = apps.find((each) => each.name === target.app);
      return app?.actions?.includes(name) === true &&
        app.permissions[target.permission]?.guests === true &&
        policy === undefined &&
        totals === undefined &&
        entity === undefined &&
        starts_from === undefined &&
        action.fields.every(({ within }) => within === undefined)
        ? [name]
        : [];
    }),
  );

/** An app a person may open, and the names of its permissions they hold. */
export type OpenedApp = { app: ProjectApp; held: string[] };

const permissionsOf = ({ permissions }: ProjectApp) =>
  Object.entries(permissions).sort(([one], [other]) => (one < other ? -1 : 1));

/**
 * What Cerbos is asked about one app: opening it, then each permission by name,
 * and the permission's own policy where it has one (access/action-runs.ts).
 */
export function resourcesOf(
  app: ProjectApp,
  asGuest = false,
): AccessResource[] {
  const permissions = permissionsOf(app);
  const guest = (resource: AccessResource): AccessResource =>
    asGuest ? askedForGuest(resource) : resource;
  return [
    guest({
      kind: "app",
      id: app.name,
      attr: {
        app: app.name,
        roles: [...new Set(permissions.flatMap(([, { roles }]) => roles))],
      },
    }),
    ...permissions.flatMap(([permission, declared]) =>
      permissionResources(app.name, permission, declared).map(guest),
    ),
  ];
}

/**
 * Which of these apps the person may open in their own browser: the only place
 * one is shown or signed for.
 */
export async function openApps(
  authorizer: Authorizer,
  principal: Principal,
  apps: readonly ProjectApp[],
): Promise<OpenedApp[]> {
  if (!ownBrowserSession(principal)) return [];
  return decideApps(authorizer, principal, apps);
}

/**
 * The apps the web app shows this caller: a person those they may open, and an
 * open demo's visitor those that take guests, each as a guest gets it. The shell,
 * the page's policy and the token all ask here, so none shows what another refuses.
 */
export async function appsOnScreen(
  authorizer: Authorizer,
  principal: Principal,
  apps: readonly ProjectApp[],
): Promise<OpenedApp[]> {
  return isVisitor(principal)
    ? decideApps(authorizer, principal, apps.flatMap(forGuests), true)
    : openApps(authorizer, principal, apps);
}

/**
 * Which of these apps the person may open: Cerbos allows `open` on the app and
 * `hold` on one of its permissions at least. A permission with a policy of its
 * own is held only where that allows `submit` too, so it narrows the roles and
 * never widens them. Cerbos failing answers 503 and never an app. The caller says
 * how the person is here: openApps for their own browser, app-reads.ts for one an
 * app's token names.
 */
export async function decideApps(
  authorizer: Authorizer,
  principal: Principal,
  apps: readonly ProjectApp[],
  /** Asked of the guest policies. Only appsOnScreen says so. */
  asGuest = false,
): Promise<OpenedApp[]> {
  if (apps.length === 0) return [];
  const all = apps.flatMap((app) => resourcesOf(app, asGuest));
  const batches: AccessResource[][] = [];
  for (let start = 0; start < all.length; start += CHUNK)
    batches.push(all.slice(start, start + CHUNK));
  let decisions: boolean[];
  try {
    decisions = (
      await Promise.all(
        batches.map((batch) =>
          authorizer.authorize(principal, { app: ["open"], ...HOLDS }, batch),
        ),
      )
    ).flat();
  } catch (cause) {
    throw unavailable(cause);
  }
  const allowed = new Set(
    all.flatMap(({ kind, id }, index) =>
      decisions[index] === true ? [`${kind} ${id}`] : [],
    ),
  );
  return apps.flatMap((app) => {
    const held = permissionsOf(app)
      .filter(([permission, { policy }]) => {
        const id = `${app.name}.${permission}`;
        return (
          allowed.has(`app_permission ${id}`) &&
          (policy === undefined || allowed.has(`action ${id}`))
        );
      })
      .map(([permission]) => permission);
    return allowed.has(`app ${app.name}`) && held.length > 0
      ? [{ app, held }]
      : [];
  });
}

/**
 * The person's assigned values the app's file asks for; [] for one they have none
 * of. A number stays here: an app is told of lists of text alone.
 */
export const attributesFor = (app: ProjectApp, principal: Principal) =>
  Object.fromEntries(
    (app.attributes ?? []).map((name) => [
      name,
      [...assignedTexts(principal.attributes, name)],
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

/** The names of the app's reads whose permission the person holds. */
const readsOf = ({ app, held }: OpenedApp): string[] =>
  Object.entries(app.reads ?? {}).flatMap(([name, { permission }]) =>
    held.includes(permission) ? [name] : [],
  );

/**
 * The links to other apps this person may follow: those they may open. A browser
 * is told of no other app.
 */
export const openableLinks = (
  app: ProjectApp,
  openable: { has: (name: string) => boolean },
) => linksOf(app).apps.filter((link) => openable.has(link.app));

/**
 * One app as the shell shows it to a person who may open it. `visible` holds
 * the pages this person may open: the others the file lists are not named.
 */
export function shellApp(
  opened: OpenedApp,
  principal: Principal,
  visible: ReadonlySet<string>,
  /** The project's actions this person may run now, by name. */
  runnable: ReadonlyMap<
    string,
    {
      label: string;
      target?: object;
      starts_from?: "nothing" | undefined;
      fields?: PageCatalog["actions"][number]["fields"];
    }
  >,
  /** What is paused: the shell shows such an app and does not open it. */
  held: ReadonlyMap<string, Held>,
  /** Every action of the project, whoever may run it. */
  declared: PageCatalog["actions"],
  /** The names of the apps this person may open. */
  openable: ReadonlySet<string> = new Set(),
) {
  const { app, held: permissions } = opened;
  const paused = held.get(app.name);
  const others = openableLinks(app, openable);
  const pages = linksOf(app).pages.filter((path) => visible.has(path));
  const actions = (app.actions ?? []).flatMap((name) => {
    const found = runnable.get(name);
    if (found === undefined) return [];
    // The app an action is sent to, so the shell's dialog can name it.
    const { target, starts_from } = found;
    // What the shell's dialog needs to write a value out: 245 DKK, 22 Jan 2027.
    const fields: { name: string; type: "number" | "date"; unit?: string }[] =
      [];
    for (const { name, type, unit } of found.fields ?? [])
      if (type === "date") fields.push({ name, type });
      else if (type === "number" && typeof unit === "string")
        fields.push({ name, type, unit });
    const to =
      target !== undefined && "app" in target && "label" in target
        ? String(target.label)
        : undefined;
    return [
      {
        name,
        label: found.label,
        // So the shell can refuse a key it has no use for, or ask for one.
        ...(starts_from !== undefined && { starts_from }),
        ...(to !== undefined && { to }),
        ...(fields.length > 0 && { fields }),
      },
    ];
  });
  // What each send of an action on this app is bound to, so that a deploy which
  // points one elsewhere makes the menu that was drawn an old one.
  const sends = declared.flatMap(({ name, target, entity }) =>
    "app" in target && target.app === app.name
      ? [[name, target.digest, entity ?? null]]
      : [],
  );
  return {
    name: app.name,
    label: app.label,
    origin: app.origin,
    // The person, what they hold, the values the app is told of them, and the
    // pages and actions it may ask for on their behalf are in it, so any change
    // of these ends the frame, as a changed file does, and pausing it does too.
    version: createHash("sha256")
      .update(
        JSON.stringify([
          app,
          principal.id,
          permissions,
          attributesFor(app, principal),
          pages,
          others,
          actions,
          sends,
          ...(paused === undefined ? [] : ["paused"]),
        ]),
      )
      .digest("hex")
      .slice(0, 16),
    screens: screensOf(opened),
    permissions,
    ...(isVisitor(principal) && { guest: true as const }),
    ...(paused !== undefined && { paused }),
    labels: Object.fromEntries(
      Object.entries(app.permissions).map(([name, { label }]) => [name, label]),
    ),
    actions,
    reads: readsOf(opened),
    records: app.records ?? [],
    pages,
    // What the app's page may ask to open elsewhere. The shell decides each
    // press from the other app's own entry in this answer.
    ...(others.length > 0 && { app_links: others }),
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
  held: ReadonlyMap<string, Held> = new Map(),
) {
  const found = opened.find(({ app }) => app.name === entry.app);
  if (found === undefined) return [];
  const screens = screensOf(found);
  const screen =
    entry.screen === undefined
      ? screens[0]
      : screens.find(({ name }) => name === entry.screen);
  if (screen === undefined) return [];
  const paused = held.get(entry.app);
  return [
    {
      app: entry.app,
      screen: entry.screen ?? null,
      label: entry.screen === undefined ? found.app.label : screen.label,
      icon: screen.icon,
      path: screen.path,
      ...(paused !== undefined && { paused }),
    },
  ];
}

/** What the shell says of the page it asks a token for. */
type Shown = {
  person: string;
  origin: string;
  visit: string;
  /** A live part: the token then holds that part's permission alone. */
  part?: string | undefined;
};

/**
 * What a token's `part` names: a part under `provides` or a view, which never
 * share a name (mb check).
 */
function partOf({ provides = {}, views = {} }: ProjectApp, part: string) {
  if (Object.hasOwn(provides, part)) return { provided: provides[part] };
  if (Object.hasOwn(views, part)) return { view: views[part] };
  return undefined;
}

/**
 * The permissions the token names: all the person holds in the app, or, for
 * one live part, that part's alone, which they must hold.
 */
function granted({ app, held }: OpenedApp, part: string | undefined): string[] {
  if (part === undefined) return held;
  const found = partOf(app, part);
  const declared = found?.provided ?? found?.view;
  if (declared === undefined) throw notFound("app_part_not_found");
  if (!held.includes(declared.permission))
    throw new ServiceError(
      403,
      "forbidden",
      "You lack the permission this part of the app asks for.",
      undefined,
      {
        field: "part",
        rule: "A token for a part is signed for who holds its permission.",
        suggestion: "Ask for the permission, or leave the part out.",
      },
    );
  return [declared.permission];
}

export type AppsDeps = {
  /** At this deployment's origins (access/app-origins.ts). */
  apps: readonly ProjectApp[];
  authorizer: Authorizer;
  /** Backed by the deadlined audit_writer pool. */
  audit: AuditLog;
  /** shell.yml's filters: a view's `takes` names their dimensions. */
  filters?: PageCatalog["shell"]["filters"];
  /** Reads the person's own name and address, and a key column's tags. */
  pool: Pick<Pool, "query" | "connect">;
  /** Signs with the token issuer's key (auth/app-token.ts). */
  sign: (statement: AppStatement) => Promise<AppToken>;
  /** Counts the tokens a person asks for (appTokenLimiter). */
  limiter: Pick<RateLimiter, "take">;
  /**
   * Counts the tokens of all guests together (guestTokenLimiter). Absent, no
   * guest gets one.
   */
  guests?: Pick<RateLimiter, "take">;
};

/** The limiter of the token route; `perMinute` is MB_APP_TOKENS_PER_MINUTE. */
export const appTokenLimiter = (
  pool: Pool,
  perMinute: number = APP_TOKEN_LIMIT.default,
) => createRateLimiter(pool, { limit: perMinute, windowSeconds: 60 });

/**
 * The limiter of the guests' tokens, in the database: one count for all of them,
 * so neither a dropped cookie nor many addresses start a new one. `perMinute` is
 * MB_APP_GUEST_TOKENS_PER_MINUTE. An address is held to the demo's own allowances
 * besides (http/anonymous-limits.ts).
 */
export const guestTokenLimiter = (
  pool: Pool,
  perMinute: number = APP_GUEST_TOKEN_LIMIT.default,
) =>
  createRateLimiter(
    pool,
    { limit: perMinute, windowSeconds: 60 },
    { countsAnonymous: true },
  );

/**
 * The apps with a backend of their own: the signed statement one gets of the
 * person in front of it (docs/specs/2026-12-23-apps-and-their-contracts.md,
 * D3), and the origins that person's page may frame (D11).
 */
export function createApps({
  apps,
  authorizer,
  audit,
  pool,
  sign,
  limiter,
  guests,
  filters = [],
}: AppsDeps) {
  const byName = new Map(apps.map((app) => [app.name, app]));

  /**
   * Keeps that the person has the app open, before a token is signed. The database
   * writes the audit row in the same transaction: one when they open it and one when
   * what they hold changed since the visit's last token, so not one for each token.
   */
  const recordVisit = (
    principal: Principal,
    requestId: string,
    app: ProjectApp,
    { visit, part }: Shown,
    held: readonly string[],
  ) =>
    pool
      .query("select app_visit_record($1,$2,$3,$4,$5,$6,$7,$8,$9)", [
        principal.id,
        principal.roles,
        principal.client_id,
        // `sid` is the session behind another client's token; only a session opens an app.
        principal.connection?.kind === "session"
          ? principal.connection.id
          : null,
        requestId,
        app.name,
        visit,
        part ?? "",
        held,
      ])
      .catch((cause: unknown) => {
        throw unavailable(cause);
      });

  /**
   * The same for a guest, who has no `user` row and no session: one audit row for
   * each visit and what is held in it, which goes with the rest of the anonymous
   * history a day later (prune_anonymous_history).
   */
  const recordGuest = (
    principal: Principal,
    guest: string,
    requestId: string,
    app: ProjectApp,
    { visit }: Shown,
    held: readonly string[],
  ) =>
    pool
      .query("select app_visit_record_guest($1,$2,$3,$4,$5,$6)", [
        guest,
        principal.roles,
        requestId,
        app.name,
        visit,
        held,
      ])
      .catch((cause: unknown) => {
        throw unavailable(cause);
      });

  /**
   * One token of the person's own allowance, whatever name they ask for. It is
   * counted under a name of its own in the ordinary bucket, so it spends none
   * of their queries. Only a window's first refusal is recorded: a page in a
   * loop would fill the log.
   */
  async function admit(
    principal: Principal,
    requestId: string,
    name: string,
    counter: Pick<RateLimiter, "take">,
  ) {
    // Every guest is the one shared principal here, so they share one count.
    const taken = await counter.take(
      { ...principal, id: `app_token:${principal.id}` },
      true,
    );
    if (taken.allowed) return;
    if (taken.first === true)
      await audit.record({
        principal,
        requestId,
        action: "open_app",
        resource: { kind: "app", id: name },
        decision: "deny",
        status: "rate_limited",
        reason: "rate_limited",
      });
    if (counter === guests)
      throw new ServiceError(
        429,
        "demo_busy",
        "The demo is busy. Try again in a moment.",
        taken.retryAfter,
      );
    throw new ServiceError(
      429,
      "rate_limited",
      `Too many tokens asked for this minute. Retry after ${String(taken.retryAfter)} s.`,
      taken.retryAfter,
    );
  }

  /**
   * Whether a guest's refusal gets a row: as many a minute as there are tokens,
   * counted apart from them, so that no flood of refusals fills the log. The
   * tokens' own count has recorded its refusal (admit).
   */
  const recordsRefusal = async (principal: Principal, refused: ServiceError) =>
    refused.code !== "demo_busy" &&
    guests !== undefined &&
    (await guests.take({ ...principal, id: `app_refused:${principal.id}` }))
      .allowed;

  async function issue(
    principal: Principal,
    requestId: string,
    name: string,
    shown: Shown,
    guest: string | undefined,
  ) {
    if (guest === undefined && !ownBrowserSession(principal))
      throw new ServiceError(
        403,
        "forbidden",
        "Only a person's own signed-in browser session opens an app.",
      );
    // First, so it says nothing of the app: a tab left open by someone else is
    // refused the same for every name.
    if (shown.person !== principal.id) throw changed("person");
    // Every app is decided whatever the name, so one that is hidden from the
    // person costs what one that does not exist does.
    const opened = (await appsOnScreen(authorizer, principal, apps)).find(
      (each) => each.app.name === name,
    );
    if (opened === undefined) throw notFound("app_not_found");
    const { app } = opened;
    // Only to who may open it: to anyone else it answers as it always does.
    await refusePausedApp(pool, app);
    if (shown.origin !== app.origin) throw changed("origin");
    const permissions = granted(opened, shown.part);
    // Last, so that only a token that would be signed is counted: a stranger's
    // wrong requests use up nobody's.
    if (guest !== undefined && guests !== undefined)
      await admit(principal, requestId, name, guests);
    // Asked again at each token: a tab left open holds rows, not the right.
    const found =
      shown.part === undefined ? undefined : partOf(app, shown.part);
    const deps = { pool, authorizer };
    if (
      found?.view !== undefined &&
      !(await viewMayLeave(deps, principal, found.view, filters))
    )
      throw new ServiceError(
        403,
        "forbidden",
        "What names this view's page may not leave Metrics Book.",
        undefined,
        {
          field: "part",
          rule: "A view whose `entity` or a filter it takes is tagged is signed for only when its `unmask` lists each tag and you see them in the clear.",
          suggestion:
            "List the tag under the view's unmask in apps/<name>.yml, or take the filter out of its takes.",
        },
      );
    if (
      found?.provided !== undefined &&
      !(await keysMayLeave(deps, principal, found.provided))
    )
      throw new ServiceError(
        403,
        "forbidden",
        "What names this part's rows may not leave Metrics Book.",
        undefined,
        {
          field: "part",
          rule: "A part whose `by` column is tagged is signed for only when its `unmask` lists each tag and you see them in the clear.",
          suggestion:
            "List the tag under the part's unmask in apps/<name>.yml, or match the part on a column without it.",
        },
      );
    const signing = (
      who: Pick<AppStatement, "sub" | "email" | "name" | "guest">,
    ) =>
      sign({
        aud: app.origin,
        contract: app.contract,
        ...who,
        permissions,
        attributes: attributesFor(app, principal),
        visit: shown.visit,
        ...(shown.part !== undefined && { part: shown.part }),
      }).catch((cause: unknown) => {
        throw unavailable(cause);
      });
    if (guest !== undefined) {
      await recordGuest(principal, guest, requestId, app, shown, permissions);
      const signed = await signing({
        sub: `${GUEST_PREFIX}${guest}`,
        email: "",
        name: "Guest",
        guest: true,
      });
      return { ...signed, permissions };
    }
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
    await recordVisit(principal, requestId, app, shown, permissions);
    const signed = await signing({
      sub: principal.id,
      email: person.email,
      name: person.name,
    });
    return { ...signed, permissions };
  }

  return {
    /** A token for the app on the screen, or the refusal; nothing unrecorded is answered. */
    async token(
      principal: Principal,
      requestId: string,
      name: string,
      shown: Shown,
      /**
       * The id of an open demo's visitor (auth/guest.ts), for the shared anonymous
       * principal alone. A person is never one, whatever cookie came with them.
       */
      guest?: string,
    ) {
      const visiting =
        guest !== undefined && guests !== undefined && isVisitor(principal)
          ? guest
          : undefined;
      // A name the project does not declare could be anything (audit-name.ts).
      const recorded = byName.has(name) ? name : invalidName(name);
      const app = byName.get(name);
      const part =
        shown.part === undefined
          ? undefined
          : app !== undefined && partOf(app, shown.part) !== undefined
            ? shown.part
            : invalidName(shown.part);
      try {
        if (ownBrowserSession(principal))
          await admit(principal, requestId, recorded, limiter);
        return await issue(principal, requestId, name, shown, visiting).catch(
          async (cause: unknown) => {
            const refused =
              cause instanceof ServiceError ? cause : unavailable(cause);
            if (
              visiting !== undefined &&
              !(await recordsRefusal(principal, refused))
            )
              throw refused;
            await audit.record({
              principal,
              requestId,
              action: "open_app",
              resource: { kind: "app", id: recorded },
              decision: "deny",
              status: refused.code,
              reason:
                part === undefined
                  ? refused.code
                  : JSON.stringify({ part, code: refused.code }),
            });
            throw refused;
          },
        );
      } catch (cause) {
        throw cause instanceof ServiceError ? cause : unavailable(cause);
      }
    },
    /** The origins this caller's page may frame, and no other's. */
    frameOrigins: async (principal: Principal): Promise<string[]> =>
      (await appsOnScreen(authorizer, principal, apps)).map(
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
