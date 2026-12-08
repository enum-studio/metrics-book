import { html } from "hono/html";
import type { Branding } from "../brand/page.js";
import { splitAccessPage } from "./access-parts.js";
import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from "./password.js";

/** Where an admin's link lands: GET shows the form, POST sets the password. */
export const SET_PASSWORD_PAGE = "/set-password";

/**
 * GET and POST /set-password: the sign-in page's look, under its policy. With a
 * live link, a form for the new password twice, carrying the token back in a
 * hidden field; without one, the sentence that says to ask for a new link.
 */
export function setPasswordPage(
  brand: Branding,
  state:
    { token: string; email: string; problem?: string } | { unusable: string },
) {
  return splitAccessPage(
    brand,
    `Set your password for ${brand.name}`,
    html`<header>
        <h1>Set your password</h1>
        ${
          "email" in state
            ? html`<p class="quiet">
                For <strong>${state.email}</strong> on ${brand.name}.
              </p>`
            : ""
        }
      </header>
      ${
        "unusable" in state
          ? html`<p role="alert" class="problem center">${state.unusable}</p>`
          : html`${
                state.problem === undefined
                  ? ""
                  : html`<p role="alert" class="problem center">
                      ${state.problem}
                    </p>`
              }
              <section class="sign-in">
                <form method="post" action="${SET_PASSWORD_PAGE}">
                  <input type="hidden" name="token" value="${state.token}" />
                  <input
                    type="email"
                    name="email"
                    value="${state.email}"
                    autocomplete="username"
                    readonly
                    hidden
                  />
                  <label for="new-password">New password</label>
                  <input
                    id="new-password"
                    name="password"
                    type="password"
                    required
                    minlength="${MIN_PASSWORD_LENGTH}"
                    maxlength="${MAX_PASSWORD_LENGTH}"
                    autocomplete="new-password"
                  />
                  <label for="confirm-password">Type it again</label>
                  <input
                    id="confirm-password"
                    name="confirm"
                    type="password"
                    required
                    minlength="${MIN_PASSWORD_LENGTH}"
                    maxlength="${MAX_PASSWORD_LENGTH}"
                    autocomplete="new-password"
                  />
                  <button class="primary">Set password</button>
                  <p class="meta">
                    At least ${MIN_PASSWORD_LENGTH} characters, not your email
                    address and not a common password. Setting it signs you out
                    everywhere, this browser included.
                  </p>
                </form>
              </section>`
      }`,
  );
}

/**
 * The link's token sits in the address, so the page sends its address to no
 * other site, is kept in no cache and is framed by no other site. Not
 * no-referrer: a browser would post the form with Origin null, which the
 * origin check refuses (security-headers.ts). Its policy is the sign-in
 * page's (app.ts adds it).
 */
export const SET_PASSWORD_PAGE_HEADERS = {
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "same-origin",
  "Cache-Control": "no-store",
};
