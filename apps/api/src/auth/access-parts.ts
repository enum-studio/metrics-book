import { html } from "hono/html";
import {
  brandHead,
  brandLogo,
  brandMark,
  brandNotes,
  type Branding,
} from "../brand/page.js";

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
 * (brand/access-css.ts); a light only brand leaves it off (brand/page.ts).
 */
export function accessPage(brand: Branding, title: string, main: unknown) {
  return html`<!doctype html>
    <html lang="en">
      <head>
        ${brandHead(brand, title)}
      </head>
      <body class="${brand.bodyClass}">
        <main>
          ${main}
          <footer>${brandNotes(brand)}</footer>
        </main>
      </body>
    </html>`;
}

const failedPage = (brand: Branding, title: string, said: string) =>
  accessPage(
    brand,
    title,
    html`<header role="alert">
      <h1>${title}</h1>
      <p class="quiet">${said}</p>
    </header>`,
  );
const NOT_APPROVED = "Approving did not work";

/** An answer to a client that could not be saved: nothing was approved, so the person answers again. */
export const answerFailedPage = (brand: Branding, approving: boolean) =>
  failedPage(
    brand,
    approving ? NOT_APPROVED : "Your answer did not work",
    "Nothing was approved. Go back and try again in a moment.",
  );

/**
 * The provider approved the client and what the person chose could not be stored. The
 * connection was ended, or that failed too and it may be there.
 */
export const connectionFailedPage = (
  brand: Branding,
  client: "assistant" | "app",
  ended: boolean,
) =>
  failedPage(
    brand,
    NOT_APPROVED,
    ended
      ? `The ${client} is not connected. Go back to it and connect it again.`
      : `The ${client} may be connected. Look under Settings, My connected apps, and disconnect it there.`,
  );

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
      <body class="${brand.bodyClass}">
        <div class="split">
          <main>
            <p class="corner${brand.logo === null ? "" : " logo"}">
              ${
                brand.logo === null
                  ? cornerMark
                    ? brandMark(brand)
                    : ""
                  : brandLogo(brand)
              }
              ${brand.logo === null ? html`<span>${brand.name}</span>` : ""}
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
    signIn.eyebrow !== "" ||
    signIn.headline.length > 0 ||
    signIn.line !== "" ||
    signIn.image !== null
  );
}

/**
 * The video plays only where the panel shows and motion is welcome; elsewhere
 * no source matches, so the browser asks for no video at all and shows the
 * poster. A hidden <video> with a source would still fetch it.
 */
export const VIDEO_MEDIA =
  "(min-width: 1024px) and (prefers-reduced-motion: no-preference)";

/** Lucide's pause and play, drawn in the page. */
const PAUSE = icon(
  16,
  html`<rect x="14" y="4" width="4" height="16" rx="1" />
    <rect x="6" y="4" width="4" height="16" rx="1" />`,
);
const PLAY = icon(16, html`<path d="M6 3l14 9-14 9V3z" />`);

/**
 * The project's photo under the panel's text, and its silent loop over the
 * photo: decoration, so an empty alt and hidden from assistive technology.
 * A dark overlay of the surface keeps the text readable (access-css.ts). The
 * pages run no script, so the control for the moving video is a checkbox:
 * checked, the video is hidden and the still photo shows (WCAG 2.2.2's "hide"),
 * for as long as the page is open. It is reachable by keyboard like any field,
 * and form state is not restored (autocomplete="off"). With pause_button
 * false there is no control and the video simply loops; only viewers who ask
 * for reduced motion lose it, as the stylesheet hides it for them.
 */
function backdrop({ image, video, pauseButton }: Branding["signIn"]) {
  if (image === null) return "";
  return html`<div class="backdrop">
      <img src="${image}" alt="" />
      ${
        video === null
          ? ""
          : html`<video
              muted
              autoplay
              loop
              playsinline
              disablepictureinpicture
              disableremoteplayback
              preload="metadata"
              poster="${image}"
              aria-hidden="true"
              tabindex="-1"
            >
              <source src="${video}" type="video/mp4" media="${VIDEO_MEDIA}" />
            </video>`
      }
      <div class="scrim"></div>
    </div>
    ${
      video === null || !pauseButton
        ? ""
        : html`<input
              class="motion"
              id="brand-motion"
              type="checkbox"
              autocomplete="off"
            /><label class="motion-toggle" for="brand-motion"
              ><span class="pause">${PAUSE}</span
              ><span class="play">${PLAY}</span
              ><span class="hidden">Pause the background video</span></label
            >`
    }`;
}

/**
 * The sign-in page's brand panel (components.sign_in), in the picture's place
 * and always in the palette's dark roles: the project's photo and video under
 * a dark overlay when it has them, the strip, then the eyebrow, the headline
 * and the line at its foot. It draws no logo and no name: the logo sits only in
 * the form column's corner. It is an unlabelled aside beside the main
 * landmark. Its one control pauses the video.
 */
export function brandPanel(brand: Branding) {
  const { eyebrow, headline, line } = brand.signIn;
  const photo = brand.signIn.image !== null;
  const classes = `brand-panel dark night${photo ? " photo" : ""}${
    brand.signIn.inset === "none" ? " flush" : ""
  }`;
  return html`<aside class="${classes}">
    ${backdrop(brand.signIn)}
    ${brand.strip ? html`<div class="strip"></div>` : ""}
    ${
      eyebrow === "" && headline.length === 0 && line === ""
        ? ""
        : html`<div class="hero">
            ${eyebrow === "" ? "" : html`<p class="eyebrow">${eyebrow}</p>`}
            ${
              headline.length === 0
                ? ""
                : html`<p class="headline">
                    ${headline.map(
                      (text, index) =>
                        html`${index > 0 ? html`<br />` : ""}${text}`,
                    )}
                  </p>`
            }
            ${line === "" ? "" : html`<p class="tagline">${line}</p>`}
          </div>`
    }
  </aside>`;
}

/** What allowing gives, in the words of grants.ts, and what it never gives. */
export function willLists(gives: readonly string[]) {
  const list = (mark: unknown, items: readonly string[]) =>
    html`<ul>
      ${items.map((item) => html`<li>${mark}<span>${item}</span></li>`)}
    </ul>`;
  return html`<section>
      <h2>It will be able to</h2>
      ${list(CHECK, gives)}
    </section>
    <hr />
    <section>
      <h2>It will not be able to</h2>
      ${list(BAN, WILL_NOT)}
    </section>`;
}
