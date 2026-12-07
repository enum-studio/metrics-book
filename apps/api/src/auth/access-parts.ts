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
 * pixels a picture of the product beside it, in the website's style: one sheet
 * on a soft glow of the accent, where a person asks their agent about a metric
 * and it answers from the governed numbers. The picture is drawn from the
 * palette's roles, its words on measured pairs only (ink on the surface, the
 * accent's text on the accent), so it follows the brand in both modes. It
 * holds no figure a person could take for their own data. Below 1024 pixels it
 * is not drawn.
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
          <div class="visual" aria-hidden="true">
            <figure class="sheet">
              <p class="sheet-top"><b>Your agent</b><span>MCP</span></p>
              <div class="sheet-body">
                <p class="me">Which metric moved most this week?</p>
                <ol class="steps">
                  <li>Reads the governed metric and its definition</li>
                  <li>Checks what you may see</li>
                  <li>Answers with a chart and a CSV</li>
                </ol>
                <div class="answer">
                  ${Array.from({ length: 12 }, () => html`<i></i>`)}
                </div>
              </div>
            </figure>
          </div>
        </div>
      </body>
    </html>`;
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
