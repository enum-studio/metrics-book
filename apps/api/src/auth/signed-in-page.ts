import { html } from "hono/html";
import type { Branding } from "../brand/page.js";
import { accessPage } from "./access-parts.js";

/**
 * Where a sign-in ends when the project serves no screens (shell.yml
 * ui.enabled: false): the person is signed in, and there is nothing to open.
 */
export function signedInPage(
  person: { name: string; email: string },
  brand: Branding,
) {
  return accessPage(
    brand,
    "You are signed in",
    html`<header role="status">
      <h1>You are signed in</h1>
      <p class="quiet">
        This project serves no screens, so there is nothing to open here.
      </p>
      <p class="meta">Signed in as ${person.name} (${person.email}).</p>
    </header>`,
  );
}
