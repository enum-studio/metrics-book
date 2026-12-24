import { html } from "hono/html";
import { joinedMarks, type Branding } from "../brand/page.js";
import { APP_FIELD, type OfferedApp } from "../services/assistant-choices.js";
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
  /** The apps this person may switch on for the client; absent where it did not ask for `apps:use`. */
  apps?: readonly OfferedApp[];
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

/** What an assistant may write of its own accord, said in view: a fold hides no right to write. */
const WRITES = {
  "alerts:write": "add and remove your own alerts",
  "questions:write": "ask questions here in your name",
};

const LEVELS = [
  ["off", "Off"],
  ["look", "Look"],
  ["ask", "Look and ask"],
] as const;

/** One app and its switch: radio buttons, so it works with no script and by keyboard. */
const appRow = ({ name, label, asks, level, sends_out }: OfferedApp) =>
  html`<li>
    <b>${label}</b>
    ${
      sends_out
        ? html`<p class="meta" id="sends-${name}">
            Look also sends what the assistant types to ${label}.
          </p>`
        : ""
    }
    <span
      class="choice"
      role="radiogroup"
      aria-label="${label}"
      ${sends_out ? html`aria-describedby="sends-${name}"` : ""}
      >${LEVELS.filter(([value]) => value !== "ask" || asks).map(
        ([value, said]) =>
          html`<label
            ><input
              type="radio"
              name="${APP_FIELD}${name}"
              value="${value}"
              ${value === level ? "checked" : ""}
              autocomplete="off"
            />${said}</label
          >`,
      )}</span
    >
  </li>`;

/** What it may do in each app, which the person sets here: Off unless they say otherwise. */
const yourApps = (apps: readonly OfferedApp[]) =>
  html`<hr />
    <section>
      <h2>Your apps</h2>
      <p>
        <b>Look</b> lets it read what you can see in an app.
        <b>Look and ask</b> also lets it prepare changes. Nothing changes until
        you approve.
      </p>
      <ul class="apps">
        ${apps.map(appRow)}
      </ul>
    </section>`;

/**
 * GET /consent: names the person signed in, the client and what vouches for it,
 * what the client may do in each of the person's apps, and apart from the rest the
 * host the code goes to, with Allow and Deny. An assistant that reads metrics has its
 * whole list, and the addresses, under All the details; any other client has them in
 * view. Everything shown comes from the request's signed query, the client's record and
 * this project's own files, never from an unsigned parameter.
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
  const apps = request.apps ?? [];
  const folded = !declared && scopes.includes("metrics:read");
  const writes = Object.entries(WRITES).flatMap(([scope, said]) =>
    scopes.includes(scope) ? [said] : [],
  );
  const lists = willLists(grantTexts(APP_GRANTS, scopes));
  const facts = html`<ul class="meta">
    <li>
      <span>
        ${
          declared
            ? html`The people who run ${brand.name} added this app. It acts as
              you and reads only what you may read.`
            : host === null
              ? ""
              : html`<span class="mono">${host}</span> is checked: it serves
                  this app's registration. The name is what the app says about
                  itself.`
        }
        Its client ID is <span class="mono">${client.id}</span>.
      </span>
    </li>
    <li>
      <span>
        Access is for:
        <span class="mono">${resources.join(", ")}</span>
      </span>
    </li>
    <li>
      <span>
        The full address it redirects to is
        <span class="mono">${request.redirectUri}</span>
      </span>
    </li>
  </ul>`;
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
      <form method="post" action="/consent">
        <input type="hidden" name="oauth_query" value="${request.oauthQuery}" />
        <section class="panel">
          ${
            folded
              ? html`<section>
                    <h2>Metrics, pages and reports</h2>
                    <p>
                      It can read what you can read, and see the names of the
                      people here.
                      ${
                        writes.length === 0
                          ? ""
                          : `It can also ${writes.join(" and ")}.`
                      }
                    </p>
                  </section>
                  ${apps.length === 0 ? "" : yourApps(apps)}`
              : lists
          }
          <hr />
          ${
            declared
              ? ""
              : html`<p class="meta">
                  ${
                    host === null
                      ? "It registered itself and nobody has checked who runs it."
                      : ""
                  }
                  Not owned or operated by ${brand.name} or your company.
                </p>`
          }
          ${
            folded
              ? html`<details class="meta">
                  <summary>All the details</summary>
                  <div class="more">${lists} ${facts}</div>
                </details>`
              : facts
          }
        </section>
        <button class="primary" name="decision" value="allow">Allow</button>
        <button name="decision" value="deny">Deny</button>
      </form>
      <div class="redirect">
        <p class="meta">Answering will redirect to</p>
        <p class="mono address">
          <strong>${redirectHost(request.redirectUri)}</strong>
        </p>
      </div>
      <p class="meta center">
        ${
          scopes.includes("offline_access")
            ? "It stays connected for up to 30 days."
            : ""
        }
        You can change or end it under Settings, My connected apps.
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
