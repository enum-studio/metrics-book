import { html } from "hono/html";
import { joinedMarks, type Branding } from "../brand/page.js";
import { accessPage, TERMINAL_ICON, willLists } from "./access-parts.js";
import { displayName } from "./consent-page.js";
import { CLI_GRANTS, grantTexts } from "./grants.js";

export type DeviceRequest = {
  person: { name: string; email: string };
  client: { id: string; name: string };
  scopes: readonly string[];
  resources: readonly string[];
  /** As the person typed it, normalized: the only code the answer names. */
  userCode: string;
  /** The address the CLI asked from and when, and the approver's, each as the rate limiter reads it. */
  requestedFrom: string | null;
  requestedAt: Date;
  approvingFrom: string | null;
};

export const DIFFERENT_NETWORK =
  "This request came from a different network than yours. Approve only if you started mb login yourself just now.";

/** "2 minutes ago", counted from the request. */
function ago(at: Date, now = new Date()): string {
  const minutes = Math.floor((now.getTime() - at.getTime()) / 60_000);
  if (minutes < 1) return "less than a minute ago";
  return minutes === 1 ? "1 minute ago" : `${String(minutes)} minutes ago`;
}

/** The mark joined to a terminal, and the project's name, at the top of each step. */
const top = (brand: Branding) =>
  html`<header>
    ${joinedMarks(brand, TERMINAL_ICON)}
    <strong>${brand.name}</strong>
  </header>`;

/**
 * GET /device: an empty box for the code the CLI shows, beside what it prints.
 * Never filled from the address, so a link cannot hand a person a code they did
 * not type. The code printed here has vowels, so it can never be a real one.
 */
export function deviceEntryPage(
  person: { name: string; email: string },
  brand: Branding,
) {
  return accessPage(
    brand,
    `Sign in the ${brand.name} CLI`,
    html`${top(brand)}
      <header>
        <h1>Enter the code from your terminal</h1>
        <p class="quiet">
          <code>mb login</code> shows a code. Type it here to sign the command
          line in as you.
        </p>
      </header>
      <div class="beside">
        <pre>
$ mb login
Code: ABCDEFGH</pre>
        <form method="post" action="/device">
          <label for="user-code">The code your terminal shows</label>
          <input
            id="user-code"
            class="code"
            name="user_code"
            autocomplete="off"
            autocapitalize="characters"
            spellcheck="false"
            maxlength="20"
            placeholder="ABCDEFGH"
            required
          />
          <button class="primary">Continue</button>
        </form>
      </div>
      <p class="meta center">
        You are signed in as ${person.name} (${person.email}).
      </p>`,
  );
}

/** What the typed code asks for, from the code's record and its client's, with Deny first. */
export function deviceReviewPage(request: DeviceRequest, brand: Branding) {
  const { person, client, scopes, resources, userCode, requestedFrom } =
    request;
  // RFC 8628 5.4: a code someone else started reaches a person by a link or
  // a message, from another network.
  const elsewhere =
    requestedFrom === null || requestedFrom !== request.approvingFrom;
  return accessPage(
    brand,
    `Sign in ${displayName(client.name)}?`,
    html`${top(brand)}
      <header>
        <h1 class="asks">
          <bdi>${displayName(client.name)}</bdi> wants to sign in as
          ${person.email}
        </h1>
        <p class="code">${userCode}</p>
        <p class="meta">
          Requested from ${requestedFrom ?? "an unknown address"},
          ${ago(request.requestedAt)}.
        </p>
      </header>
      <p class="warning">
        Anyone who sent you this code gets your access. Approve only if you
        started this sign-in yourself and your terminal shows this code now.
      </p>
      ${
        elsewhere
          ? html`<p class="warning">
              <strong>${DIFFERENT_NETWORK}</strong>
            </p>`
          : ""
      }
      <section class="panel">
        ${willLists(grantTexts(CLI_GRANTS, scopes))}
        <hr />
        <ul class="meta">
          <li>
            <span
              >Its client ID is <span class="mono">${client.id}</span>.</span
            >
          </li>
          <li>
            <span>
              Access is for:
              <span class="mono">${resources.join(", ")}</span>
            </span>
          </li>
        </ul>
      </section>
      <form method="post" action="/device">
        <input type="hidden" name="user_code" value="${userCode}" />
        <button name="decision" value="deny">Deny</button>
        <button class="primary" name="decision" value="approve">Approve</button>
      </form>`,
  );
}

/**
 * After the answer. A sign-in that lasts an hour (`forAnHour`, a restricted
 * scope) leaves nothing to list or disconnect under My connected apps: its
 * token is signed and stored nowhere. It ends with the browser session that
 * approved it, so signing out here is how a person ends it early.
 */
export function deviceAnsweredPage(
  decision: "approve" | "deny",
  brand: Branding,
  { forAnHour = false }: { forAnHour?: boolean } = {},
) {
  const done = (title: string, sentence: string) =>
    accessPage(
      brand,
      title,
      html`${top(brand)}
        <header role="status">
          <h1>${title}</h1>
          <p class="quiet">${sentence}</p>
        </header>`,
    );
  return decision === "approve"
    ? done(
        "The command line is signed in",
        forAnHour
          ? "Go back to your terminal: mb carries on there. This access ends by itself within an hour and does not show under My connected apps. To end it sooner, sign out of this browser. You can close this tab."
          : "Go back to your terminal: mb carries on there. The connection now shows under Settings, My connected apps. You can close this tab.",
      )
    : done(
        "You denied the sign-in",
        "mb login stops in your terminal. You can close this tab.",
      );
}
