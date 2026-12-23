import { html } from "hono/html";
import { joinedMarks, type Branding } from "../brand/page.js";
import { accessPage, CLIENT_ICON, willLists } from "./access-parts.js";
import { APP_GRANTS, grantTexts } from "./grants.js";

export type ConsentRequest = {
  person: { name: string; email: string };
  client: {
    id: string;
    name: string | null;
    /**
     * Who vouches for the client: the project, which declares its own apps
     * (access/apps.yml); the host serving its metadata document; or nobody,
     * when it registered itself.
     */
    registeredBy: "declared" | "metadata" | "self";
  };
  /** Where the code goes: the redirect URI of the request, as written. */
  redirectUri: string;
  scopes: readonly string[];
  resources: readonly string[];
  /** The request's signed query, handed back unchanged with the person's answer. */
  oauthQuery: string;
};

/**
 * The host of a redirect URI exactly as the browser will use it: IDNs as
 * punycode, the port kept, a custom scheme named. Anything that is not a URL
 * is shown whole, so nothing is hidden by being unparsable.
 */
export function redirectHost(redirectUri: string): string {
  const url = URL.parse(redirectUri);
  if (url === null) return redirectUri;
  if (url.host === "") return `${url.protocol} (no host)`;
  return url.protocol === "https:" || url.protocol === "http:"
    ? url.host
    : `${url.host} (${url.protocol} link)`;
}

const NAME_LENGTH = 64;

/**
 * A client's own name, made safe to show: control characters and the bidi
 * overrides that reorder the text around them are dropped, and it is cut to 64
 * characters. The page also isolates it (<bdi>), so what is left cannot
 * reorder the text beside it either.
 */
export function displayName(name: string): string {
  const plain = name.replaceAll(
    /[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu,
    "",
  );
  return Array.from(plain).slice(0, NAME_LENGTH).join("");
}

/**
 * GET /consent: names the person signed in, the client and what vouches for it,
 * what the client may and may not do, and apart from the rest the host the code
 * goes to, with Allow and Deny. Everything shown comes from the request's signed
 * query and the client's record, never from an unsigned parameter.
 */
export function consentPage(request: ConsentRequest, brand: Branding) {
  const { person, client, scopes, resources } = request;
  const name = client.name === null ? null : displayName(client.name);
  const called = name === null || name === "" ? null : name;
  const declared = client.registeredBy === "declared";
  const host =
    client.registeredBy === "metadata"
      ? (URL.parse(client.id)?.host ?? client.id)
      : null;
  return accessPage(
    brand,
    `Allow access to ${brand.name}`,
    html`<header>
        ${joinedMarks(brand, CLIENT_ICON)}
        <h1 class="asks">
          <bdi>${called ?? client.id}</bdi>
          ${
            declared
              ? html`<span class="quiet">(an app of ${brand.name})</span>`
              : host === null
                ? html`<span class="quiet">(name not checked)</span>`
                : html`<span class="quiet">by</span>
                    <span class="mono">${host}</span>`
          }
        </h1>
        <p class="quiet">wants to use ${brand.name} as ${person.email}</p>
      </header>
      <section class="panel">
        ${willLists(grantTexts(APP_GRANTS, scopes))}
        <hr />
        <ul class="meta">
          <li>
            <span>
              ${
                declared
                  ? html`The people who run ${brand.name} added this app. It
                    acts as you and reads only what you may read.`
                  : host === null
                    ? "It registered itself and nobody has checked who runs it."
                    : html`<span class="mono">${host}</span> is checked: it
                        serves this app's registration. The name is what the app
                        says about itself.`
              }
              Its client ID is <span class="mono">${client.id}</span>.
            </span>
          </li>
          ${
            declared
              ? ""
              : html`<li>
                  <span
                    >Not owned or operated by ${brand.name} or your
                    company.</span
                  >
                </li>`
          }
          <li>
            <span>
              Access is for:
              <span class="mono">${resources.join(", ")}</span>
            </span>
          </li>
        </ul>
      </section>
      <form method="post" action="/consent">
        <input type="hidden" name="oauth_query" value="${request.oauthQuery}" />
        <button class="primary" name="decision" value="allow">Allow</button>
        <button name="decision" value="deny">Deny</button>
      </form>
      <div class="redirect">
        <p class="meta">Answering will redirect to</p>
        <p class="mono address">
          <strong>${redirectHost(request.redirectUri)}</strong>
        </p>
        <p class="meta">
          The full address is
          <span class="mono">${request.redirectUri}</span>
        </p>
      </div>
      <p class="meta center">
        You can end it later under Settings, My connected apps.
      </p>`,
  );
}

/**
 * No other site may frame the page to trick a click on Allow, only the brand's
 * images, three stylesheets and fonts load (the policy comes with the brand,
 * brand/page.ts), and the page's address (a signed query) goes to no other site in a Referer.
 * Not `no-referrer`: a browser then posts the page's own form with
 * `Origin: null`, which the origin check refuses (and must). `same-origin`
 * sends the real Origin to this site and nothing to any other.
 */
export const CONSENT_PAGE_HEADERS = {
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "same-origin",
  "Cache-Control": "no-store",
};
