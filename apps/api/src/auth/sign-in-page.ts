import { html } from "hono/html";
import { joinedMarks, type Branding } from "../brand/page.js";
import { isScreenPath, landingPath } from "../spa/spa.js";
import type { Ui } from "../services/ui.js";
import { CLIENT_ICON, splitAccessPage } from "./access-parts.js";
import { appOfClient } from "./client-ids.js";
import { MAX_PASSWORD_LENGTH } from "./password.js";

/** Where a client's authorize request is asked again once its person has signed in. */
export const AUTHORIZE_RETURN = "/api/auth/oauth2/authorize?";

/** The longest return address a sign-in carries; a longer one lands on /. */
export const MAX_RETURN = 2048;

/** Where a person types the CLI's code; a sign-in returns to it bare, never with a code. */
export const DEVICE_PAGE = "/device";

/**
 * The return address a sign-in may carry: this api's own authorize path, the
 * bare device page or a screen of the SPA's route table (spa.ts), and nothing
 * else, so no off-origin or protocol-relative address gets through (Better
 * Auth checks callbackURL against its trusted origins as well).
 *
 * Every address is visible ASCII, as a browser sends it, so no control
 * character reaches the Location header and no tab or newline a browser
 * drops can join two slashes. Decoded once, it holds no
 * `//`, no backslash and no `%2F%2F` or `%5C` still encoded. The screen
 * check reads the path as the browser resolves it, and the address must
 * already be in that form, so no `..`, `.` or `%2e` segment walks it off
 * the screen it names.
 */
export function authorizeReturn(value: unknown, ui: Ui): string {
  if (typeof value !== "string") return "";
  // A crafted very long address would outgrow a request line and strand the
  // person on an error page instead of sign-in.
  if (value.length > MAX_RETURN) return "";
  if (!/^\/[\x21-\x7e]*$/.test(value)) return "";
  if (value === DEVICE_PAGE || value.startsWith(AUTHORIZE_RETURN)) return value;
  let decoded: string;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    // A malformed escape is no address this api wrote.
    return "";
  }
  if (/\/\/|\\|%2f%2f|%5c/i.test(decoded)) return "";
  const url = new URL(value, "http://return.invalid");
  if (
    url.origin !== "http://return.invalid" ||
    url.pathname + url.search !== value
  )
    return "";
  return isScreenPath(url.pathname, ui) ? value : "";
}

/** Where a project that serves no screens ends a sign-in: a page of this api's own (signed-in-page.ts). */
export const SIGNED_IN_PAGE = "/signed-in";

/**
 * Where a sign-in ends: its return path, else `/` when home is served, else the
 * first served section, else the page that says no screens are served. A return
 * path into a section that is off counts as none.
 */
export function signInLanding(value: unknown, ui: Ui): string {
  return authorizeReturn(value, ui) || (landingPath(ui) ?? SIGNED_IN_PAGE);
}

/**
 * What the page says for the error a refused sign-in comes back with. The
 * words are the page's own, so a link to /sign-in cannot put its text here.
 */
export function refusalSentence(error: string): string {
  return error === "access_denied"
    ? "Ask your admin to give you access."
    : "Sign-in did not finish. Try again, or ask one of this site's admins.";
}

/** The id the password form takes among the providers, in the declared order. */
export const PASSWORD_OPTION = { id: "password", name: "email and password" };

export type SignInState = {
  /** The provider's signed query, when a client's request sent the person here. */
  oauthQuery?: string;
  returnTo?: string;
  /** A sentence from refusalSentence. */
  refusal?: string;
  /** The SPA sent the person here because their session ended mid-use. */
  ended?: boolean;
  /** Only while the api has the dev sign-in's route (auth/routes.ts). */
  devSignIn?: boolean;
  devEmail?: string;
  /** The address a refused password sign-in typed, shown again. */
  email?: string;
  /** A sentence of the page's own, such as after a password is set. */
  notice?: string;
  /** The apps the project declares (access/apps.yml), by name: one is named on the page. */
  apps?: { has(name: string): boolean };
  /** Whether oauthQuery's signature and expiry verified (verifyOAuthQueryParams); only then is an app named. */
  queryVerified?: boolean;
};

/** Who sent the person to sign in: a declared app, by its name, a connector or the CLI. */
export type SignInClient =
  { kind: "app"; name: string } | { kind: "connector" } | { kind: "cli" };

/**
 * The client a sign-in answers, read from the query that brought the person
 * here, or null when nothing did. The query is not checked yet, so an app is
 * named only when the project declares it; any other client is a connector,
 * which the provider checks before anything is granted.
 * An app is named only from a query whose signature verified: an address a
 * stranger wrote shows the generic line, never a name of their choosing.
 */
export function signInClient(
  oauthQuery: string,
  returnTo: string,
  apps: { has(name: string): boolean },
  verified = false,
): SignInClient | null {
  if (returnTo === DEVICE_PAGE) return { kind: "cli" };
  const query =
    oauthQuery !== ""
      ? oauthQuery
      : returnTo.startsWith(AUTHORIZE_RETURN)
        ? returnTo.slice(AUTHORIZE_RETURN.length)
        : null;
  if (query === null) return null;
  const app = appOfClient(new URLSearchParams(query).get("client_id") ?? "");
  return verified && oauthQuery !== "" && app !== null && apps.has(app)
    ? { kind: "app", name: app }
    : { kind: "connector" };
}

/** The page's line about the client, in its own words. */
function clientLine(client: SignInClient, brand: Branding) {
  if (client.kind === "app")
    return html`<bdi>${client.name}</bdi> (an app of ${brand.name}) asks to
      connect as you. Sign in to answer it.`;
  if (client.kind === "cli")
    return "The mb command line asks to connect as you. Sign in to answer it.";
  return "An MCP client asks to connect as you. Sign in to answer it.";
}

/**
 * The options in their declared order, cut where the password form sits: the
 * buttons on either side stay one form each, and the password is its own.
 */
function optionGroups(
  providers: readonly { id: string; name: string }[],
): ({ id: string; name: string }[] | "password")[] {
  const groups: ({ id: string; name: string }[] | "password")[] = [];
  for (const provider of providers) {
    const last = groups.at(-1);
    if (provider.id === PASSWORD_OPTION.id) groups.push("password");
    else if (Array.isArray(last)) last.push(provider);
    else groups.push([provider]);
  }
  return groups;
}

/**
 * The provider's own icon beside its name, drawn in the page: the policy loads
 * no image from another site. Google's and Microsoft's are their sign-in
 * buttons' marks, in their colours; an organisation's own provider gets a key.
 */
function providerIcon(id: string) {
  if (id === "google")
    return html`<svg
      width="18"
      height="18"
      viewBox="0 0 48 48"
      aria-hidden="true"
    >
      <path
        fill="#FFC107"
        d="M43.6 20.1H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 8 3l5.7-5.7C34 6.1 29.3 4 24 4 13 4 4 13 4 24s9 20 20 20 20-9 20-20c0-1.3-.1-2.6-.4-3.9z"
      />
      <path
        fill="#FF3D00"
        d="m6.3 14.7 6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 8 3l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"
      />
      <path
        fill="#4CAF50"
        d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-7.9l-6.5 5C9.5 39.6 16.2 44 24 44z"
      />
      <path
        fill="#1976D2"
        d="M43.6 20.1H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.6-.4-3.9z"
      />
    </svg>`;
  if (id === "microsoft")
    return html`<svg
      width="18"
      height="18"
      viewBox="0 0 21 21"
      aria-hidden="true"
    >
      <path fill="#F25022" d="M1 1h9v9H1z" />
      <path fill="#7FBA00" d="M11 1h9v9h-9z" />
      <path fill="#00A4EF" d="M1 11h9v9H1z" />
      <path fill="#FFB900" d="M11 11h9v9h-9z" />
    </svg>`;
  return html`<svg
    width="18"
    height="18"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="1.75"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path
      d="M2.6 18.2a2 2 0 0 0-.6 1.4V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h.2a2 2 0 0 0 1.4-.6l.8-.8a6.5 6.5 0 1 0-4-4z"
    />
    <circle cx="16.5" cy="7.5" r=".5" fill="currentColor" />
  </svg>`;
}

/**
 * The providers in the order stack.yml's sign_in.providers declares, and only
 * those; config.ts already refuses to start when the two differ. Without a
 * declaration, Better Auth's own order.
 */
export function inOrder<T extends { id: string }>(
  providers: readonly T[],
  order: readonly string[] | undefined,
): T[] {
  if (order === undefined) return [...providers];
  return order.flatMap((id) => providers.filter((each) => each.id === id));
}

/**
 * GET /sign-in: the mark, then one button for each provider Better Auth has,
 * posting to app.ts's POST /sign-in. When a client's authorization request sent
 * the person here, the page says so and passes the request back with the
 * sign-in, so it carries on afterwards.
 */
export function signInPage(
  providers: readonly { id: string; name: string }[],
  brand: Branding,
  {
    oauthQuery = "",
    returnTo = "",
    refusal = "",
    ended = false,
    devSignIn = false,
    devEmail = "",
    email = "",
    notice = "",
    apps = new Set<string>(),
    queryVerified = false,
  }: SignInState = {},
) {
  const client = signInClient(oauthQuery, returnTo, apps, queryVerified);
  // The CLI's sign-in ends on this site's own device page, so it keeps one mark.
  const forClient = client !== null && client.kind !== "cli";
  const returning =
    returnTo === ""
      ? ""
      : html`<input type="hidden" name="return_to" value="${returnTo}" />`;
  const signedQuery =
    oauthQuery === ""
      ? ""
      : html`<input type="hidden" name="oauth_query" value="${oauthQuery}" />`;
  const passwordForm = html`<form
    method="post"
    action="/sign-in"
    class="password"
  >
    ${signedQuery} ${returning}
    <label for="password-email">Email</label>
    <input
      id="password-email"
      name="email"
      type="email"
      required
      autocomplete="username"
      value="${email}"
    />
    <label for="password">Password</label>
    <input
      id="password"
      name="password"
      type="password"
      required
      maxlength="${MAX_PASSWORD_LENGTH}"
      autocomplete="current-password"
    />
    <button class="primary">Sign in</button>
    <p class="meta">
      Forgot your password? Ask your administrator for a new link.
    </p>
  </form>`;
  return splitAccessPage(
    brand,
    `Sign in to ${brand.name}`,
    html`<header>
        ${forClient ? joinedMarks(brand, CLIENT_ICON) : ""}
        <h1>Sign in to ${brand.name}</h1>
        ${
          client === null
            ? ""
            : html`<p class="quiet">${clientLine(client, brand)}</p>`
        }
      </header>
      ${
        ended
          ? html`<p class="quiet center">
              Your session ended. Sign in to carry on where you were.
            </p>`
          : ""
      }
      ${notice === "" ? "" : html`<p class="quiet center">${notice}</p>`}
      ${
        refusal === ""
          ? ""
          : html`<p role="alert" class="problem center">${refusal}</p>`
      }
      ${
        providers.length === 0 && devSignIn
          ? html`<section class="sign-in">
              <form method="post" action="/sign-in">
                ${signedQuery} ${returning}
                <label for="dev-email">Email</label>
                <input
                  id="dev-email"
                  name="dev_email"
                  type="email"
                  required
                  autocomplete="off"
                  value="${devEmail}"
                />
                <button class="primary">Sign in</button>
                <p class="meta center">
                  Development stack only: signs in by email, with no password.
                </p>
              </form>
            </section>`
          : html`<section class="sign-in">
                ${
                  providers.length === 0
                    ? html`<p class="quiet center">
                        No way to sign in is set up yet. An admin finishes the
                        setup first.
                      </p>`
                    : optionGroups(providers).map((group, index) => [
                        index === 0
                          ? ""
                          : html`<p class="divider meta" aria-hidden="true">
                              <span>or</span>
                            </p>`,
                        group === "password"
                          ? passwordForm
                          : html`<form method="post" action="/sign-in">
                              ${signedQuery} ${returning}
                              ${group.map(
                                ({ id, name }) =>
                                  html`<button name="provider" value="${id}">
                                    ${providerIcon(id)}<span
                                      >Continue with ${name}</span
                                    >
                                  </button>`,
                              )}
                            </form>`,
                      ])
                }
                <p class="meta center">Ask your admin to add you.</p>
              </section>
              ${
                devSignIn
                  ? html`<p class="divider meta" aria-hidden="true">
                        <span>or</span>
                      </p>
                      <form method="post" action="/sign-in" class="panel dev">
                        ${signedQuery} ${returning}
                        <label for="dev-email">Development sign-in</label>
                        <p class="meta">
                          Open because this api runs in development. It signs in
                          a person whose role is assigned to their email, with
                          no password.
                        </p>
                        <input
                          id="dev-email"
                          name="dev_email"
                          type="email"
                          required
                          autocomplete="off"
                          value="${devEmail}"
                        />
                        <button class="primary">Sign in as this person</button>
                      </form>`
                  : ""
              }`
      }`,
    { cornerMark: !forClient },
  );
}

/**
 * No other site may frame the page to trick a click. Its policy, which loads
 * only the brand's images, three stylesheets and fonts, comes with the brand
 * (brand/page.ts).
 */
export const SIGN_IN_PAGE_HEADERS = {
  "X-Frame-Options": "DENY",
};
