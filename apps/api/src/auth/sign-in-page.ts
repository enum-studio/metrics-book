import { html } from "hono/html";
import { brandMark, joinedMarks, type Branding } from "../brand/page.js";
import { isScreenPath } from "../spa/spa.js";
import { accessPage, brandPanel, CLIENT_ICON } from "./access-parts.js";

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
export function authorizeReturn(value: unknown): string {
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
  return isScreenPath(url.pathname) ? value : "";
}

/**
 * What the page says for the error a refused sign-in comes back with. The
 * words are the page's own, so a link to /sign-in cannot put its text here.
 */
export function refusalSentence(error: string): string {
  return error === "access_denied"
    ? "Ask your admin to give access in People or with mb access."
    : "Sign-in did not finish. Try again, or ask one of this site's admins.";
}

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
};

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
  }: SignInState = {},
) {
  const forClient = oauthQuery !== "" || returnTo.startsWith(AUTHORIZE_RETURN);
  // The brand's split page; a client's request keeps the column, which shows
  // whom the person signs in for.
  const split = brand.signIn.layout === "split" && !forClient;
  const returning =
    returnTo === ""
      ? ""
      : html`<input type="hidden" name="return_to" value="${returnTo}" />`;
  return accessPage(
    brand,
    `Sign in to ${brand.name}`,
    html`<header>
        ${forClient ? joinedMarks(brand, CLIENT_ICON) : brandMark(brand)}
        <h1>Sign in to ${brand.name}</h1>
        ${
          split && brand.signInLine !== ""
            ? html`<p class="quiet">${brand.signInLine}</p>`
            : ""
        }
        ${
          forClient
            ? html`<p class="quiet">
                An MCP client asks to connect as you. Sign in to answer it.
              </p>`
            : ""
        }
      </header>
      ${
        ended
          ? html`<p class="quiet center">
              Your session ended. Sign in to carry on where you were.
            </p>`
          : ""
      }
      ${
        refusal === ""
          ? ""
          : html`<p role="alert" class="problem center">${refusal}</p>`
      }
      <section class="panel">
        ${
          providers.length === 0
            ? html`<p class="quiet">
                No way to sign in is set up yet. An admin finishes the setup
                first.
              </p>`
            : html`<form method="post" action="/sign-in">
                ${
                  oauthQuery === ""
                    ? ""
                    : html`<input
                        type="hidden"
                        name="oauth_query"
                        value="${oauthQuery}"
                      />`
                }
                ${returning}
                ${providers.map(
                  ({ id, name }) =>
                    html`<button name="provider" value="${id}">
                      Continue with ${name}
                    </button>`,
                )}
              </form>`
        }
        <p class="meta">
          Admins manage sign-in access in People or <code>mb access</code>. Ask
          your admin to add you.
        </p>
      </section>
      ${
        devSignIn
          ? html`<form method="post" action="/sign-in" class="panel dev">
              ${returning}
              <label for="dev-email">Development sign-in</label>
              <p class="meta">
                Open because this api runs in development. It signs in a person
                whose role is assigned to their email, with no password.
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
      }`,
    split ? brandPanel(brand) : undefined,
  );
}

/**
 * No other site may frame the page to trick a click. Its policy, which loads
 * only the brand's images and two stylesheets, comes with the brand
 * (brand/page.ts).
 */
export const SIGN_IN_PAGE_HEADERS = {
  "X-Frame-Options": "DENY",
};
