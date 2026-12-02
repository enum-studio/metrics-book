import { expect, it } from "vitest";
import { startPreferencesWeb } from "../../test/preferences-web.js";
import { NO_SPA } from "./spa.js";

// The subject is the grant, not the screens. apps/web/dist is the web
// package's build output, which nothing in this suite makes and which a
// concurrent `pnpm --filter @metrics-book/web build` empties while it runs.
it("keeps a person's grant when another web harness closes", async () => {
  const first = await startPreferencesWeb({ spa: NO_SPA });
  const second = await startPreferencesWeb({ spa: NO_SPA });
  let closed = false;
  try {
    const signed = await fetch(`${second.origin}/__test/person`, {
      method: "POST",
      body: JSON.stringify({ roles: ["viewer"] }),
    });
    expect(signed.status).toBe(200);
    const cookie = await signed.text();
    await first.close();
    closed = true;
    const saved = await fetch(`${second.origin}/api/v1/me/preferences`, {
      method: "PUT",
      headers: {
        cookie,
        origin: "http://localhost:3000",
        "content-type": "application/json",
      },
      body: JSON.stringify({ theme: "dark" }),
    });
    expect(saved.status, await saved.text()).toBe(200);
  } finally {
    if (!closed) await first.close();
    await second.close();
  }
});
