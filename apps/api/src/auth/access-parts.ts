import { html } from "hono/html";
import {
  brandHead,
  brandMark,
  brandNotes,
  type Branding,
} from "../brand/page.js";

/** What each scope lets the client do, in the words the person reads. */
const SCOPE_MEANING: Record<string, string> = {
  openid: "Know who you are",
  profile: "See your name",
  offline_access: "Stay connected without asking you again",
  "access:write":
    "Invite people, change their roles and suspend their access for one hour.",
  "ops:write":
    "Queue operational jobs, including rolling back what the stack serves.",
  "alerts:write": "Create and remove personal alerts for your account.",
  "questions:write":
    "Ask questions about metrics, datasets, pages and reports in your name.",
  "metrics:read":
    "Read the metrics, dimensions and data that your roles let you read",
};

const WILL_NOT = [
  "Change or delete a definition",
  "Run SQL of its own",
  "See data your roles do not allow",
];

const icon = (size: number, shapes: unknown) =>
  html`<svg
    width="${size}"
    height="${size}"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="1.5"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    ${shapes}
  </svg>`;

/** Lucide's app-window and square-terminal, drawn in the page: nothing to load. */
export const CLIENT_ICON = icon(
  22,
  html`<rect x="2" y="4" width="20" height="16" rx="2" />
    <path d="M10 4v4M2 8h20M6 4v4" />`,
);
export const TERMINAL_ICON = icon(
  22,
  html`<path d="m7 11 2-2-2-2M11 13h4" />
    <rect width="18" height="18" x="3" y="3" rx="2" />`,
);
const CHECK = icon(16, html`<path d="M20 6 9 17l-5-5" />`);
const BAN = icon(
  16,
  html`<circle cx="12" cy="12" r="10" /><path d="m4.9 4.9 14.2 14.2" />`,
);

/**
 * A page outside the shell: one centred column, its look from /brand/access.css
 * and the palette. The class is why light and dark work with no script
 * (brand/access-css.ts).
 */
export function accessPage(brand: Branding, title: string, main: unknown) {
  return html`<!doctype html>
    <html lang="en">
      <head>
        ${brandHead(brand, title)}
      </head>
      <body class="dark">
        <main>
          ${main}
          <footer>${brandNotes(brand)}</footer>
        </main>
      </body>
    </html>`;
}

/**
 * The sign-in page's two halves: the brand's mark and name in the top left
 * (the name alone when the page joins the mark to a client's icon instead),
 * the form in a column with no frame, the notes at the foot, and from 1024
 * pixels a picture beside it: a person's agent answering a question about a
 * metric, over a line rising past last year's to a marked today and on into a
 * dotted plan. It is drawn from the palette's roles, its words on measured
 * pairs only (ink on the surface, the accent's text on the accent), so it
 * follows the brand in both modes, and it holds no figure a person could take
 * for their own data. A brand's own panel (components.sign_in) takes the
 * picture's place. Below 1024 pixels neither is drawn.
 */
export function splitAccessPage(
  brand: Branding,
  title: string,
  main: unknown,
  { cornerMark = true }: { cornerMark?: boolean } = {},
) {
  return html`<!doctype html>
    <html lang="en">
      <head>
        ${brandHead(brand, title)}
      </head>
      <body class="dark">
        <div class="split">
          <main>
            <p class="corner">
              ${cornerMark ? brandMark(brand) : ""}
              <span>${brand.name}</span>
            </p>
            <div class="column">${main}</div>
            <footer>${brandNotes(brand)}</footer>
          </main>
          ${
            hasPanel(brand)
              ? brandPanel(brand)
              : html`<div class="visual" aria-hidden="true">
                  <div class="trend">
                    <svg viewBox="0 0 700 360" preserveAspectRatio="none">
                      <path class="grid" d="M0 90H700M0 180H700M0 270H700" />
                      <path
                        class="previous"
                        d="M0 300C60 290 110 270 170 276S280 250 340 246S450 236 520 220S630 214 700 200"
                      />
                      <path
                        class="area"
                        d="M0 320C70 300 120 286 180 260S290 250 350 214S460 190 520 150S580 110 620 86L620 360L0 360Z"
                      />
                      <path
                        class="current"
                        d="M0 320C70 300 120 286 180 260S290 250 350 214S460 190 520 150S580 110 620 86"
                      />
                      <path class="plan" d="M620 86C650 70 675 60 700 52" />
                    </svg>
                    <span class="today"></span>
                  </div>
                  <figure class="agent">
                    <p class="agent-top"><b>Your agent</b><span>MCP</span></p>
                    <div class="agent-body">
                      <p class="agent-ask">
                        How is net sales trending against last year?
                      </p>
                      <ol class="agent-steps">
                        <li>Reads the governed metric and its definition</li>
                        <li>Checks what you may see</li>
                        <li>Draws the trend, with last year and the plan</li>
                      </ol>
                    </div>
                  </figure>
                </div>`
          }
        </div>
      </body>
    </html>`;
}

/** Whether the brand sets its own sign-in panel in place of the picture. */
function hasPanel({ signIn }: Branding): boolean {
  return (
    signIn.eyebrow !== "" || signIn.headline.length > 0 || signIn.line !== ""
  );
}

/**
 * The sign-in page's brand panel (components.sign_in), in the picture's place
 * and always in the palette's dark roles: the strip, the logo for a dark
 * ground (else the brand's name), then the eyebrow, the headline and the line.
 * It names nothing a person acts on, so it is an unlabelled aside beside the
 * main landmark, and its wordmark is decoration: the column's h1 already names
 * the brand.
 */
export function brandPanel(brand: Branding) {
  const { eyebrow, headline, line } = brand.signIn;
  return html`<aside class="brand-panel dark night">
    ${brand.strip ? html`<div class="strip"></div>` : ""}
    ${
      brand.logoOnDark === null
        ? html`<p class="name">${brand.name}</p>`
        : html`<img class="wordmark" src="${brand.logoOnDark}" alt="" />`
    }
    <div class="hero">
      ${eyebrow === "" ? "" : html`<p class="eyebrow">${eyebrow}</p>`}
      ${
        headline.length === 0
          ? ""
          : html`<p class="headline">
              ${headline.map(
                (text, index) => html`${index > 0 ? html`<br />` : ""}${text}`,
              )}
            </p>`
      }
      ${line === "" ? "" : html`<p class="tagline">${line}</p>`}
    </div>
    <div></div>
  </aside>`;
}

/** What allowing gives and what it never gives. */
export function willLists(scopes: readonly string[]) {
  const list = (mark: unknown, items: readonly string[]) =>
    html`<ul>
      ${items.map((item) => html`<li>${mark}<span>${item}</span></li>`)}
    </ul>`;
  return html`<section>
      <h2>It will be able to</h2>
      ${list(
        CHECK,
        scopes.map((scope) => SCOPE_MEANING[scope] ?? scope),
      )}
    </section>
    <hr />
    <section>
      <h2>It will not be able to</h2>
      ${list(BAN, WILL_NOT)}
    </section>`;
}
