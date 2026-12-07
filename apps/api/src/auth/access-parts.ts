import { html } from "hono/html";
import { brandHead, brandNotes, type Branding } from "../brand/page.js";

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
 * (brand/access-css.ts). With a brand panel the page is split: the panel on
 * the left and the column on the right, where the column's header carries the
 * sign-in line, so the footer leaves it out.
 */
export function accessPage(
  brand: Branding,
  title: string,
  main: unknown,
  panel?: unknown,
) {
  const column = html`<main>
    ${main}
    <footer>${brandNotes(brand, panel === undefined)}</footer>
  </main>`;
  return html`<!doctype html>
    <html lang="en">
      <head>
        ${brandHead(brand, title)}
      </head>
      ${
        panel === undefined
          ? html`<body class="dark">
              ${column}
            </body>`
          : html`<body class="dark split">
              <div class="stage">${panel}${column}</div>
            </body>`
      }
    </html>`;
}

/**
 * The split sign-in page's brand panel (components.sign_in), always in the
 * palette's dark roles: the strip, the logo for a dark ground, then the
 * eyebrow, the headline and the line. It names nothing a person acts on, so it
 * is an unlabelled aside beside the main landmark, and its wordmark is
 * decoration: the column's h1 already names the brand.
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
