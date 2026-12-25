import { describe, expect, it } from "vitest";
import { DEFAULT_BRAND } from "../brand/load.js";
import { pageBrand } from "../brand/page.js";
import { consentPage } from "./consent-page.js";
import { deviceAnsweredPage } from "./device-page.js";
import { CLI_GRANTS, grantTexts } from "./grants.js";

// The sign-in pages send a person to the Settings screen where a connection is
// listed and ended. Its label is "My connected apps"
// (apps/web/src/settings/navigation.ts), so the pages name it that way.
const brand = pageBrand(DEFAULT_BRAND, new URL("https://example.com"));

/** The page a person sees when an app asks for these scopes. */
const consentFor = async (scopes: string[]) =>
  String(
    await consentPage(
      {
        person: { name: "Ana", email: "ana@example.com" },
        client: { id: "client", name: "Claude", registeredBy: "self" },
        redirectUri: "https://claude.example.com/callback",
        scopes,
        resources: [],
        oauthQuery: "q=1",
      },
      brand,
    ),
  );

describe("the pages that end in a connection", () => {
  it("says that an app which reads sees people's names and can find who an address belongs to", async () => {
    const said =
      "See the names of the people here, and find who an address belongs to";
    expect(await consentFor(["openid", "metrics:read"])).toContain(said);
    expect(await consentFor(["openid"])).not.toContain(said);
  });

  it("says that an app which reads sees the person's own alerts, followed metrics and notes", async () => {
    const said =
      "Read your own alerts, the metrics you follow, and the notes people wrote on what you may read";
    expect(await consentFor(["openid", "metrics:read"])).toContain(said);
    expect(await consentFor(["openid"])).not.toContain(said);
  });

  it("says how long what an hour's grant made keeps working", () => {
    const said = grantTexts(CLI_GRANTS, ["access:write"]).join("\n");
    expect(said).toContain(
      "A link not used yet keeps working after the hour, for up to 24 hours, unless this access is revoked first",
    );
    expect(said).toContain(
      "a signing key until its account's age limit, or until someone removes it",
    );
  });

  it("says that an app which reads sees how loads went, for a person who may read operations", async () => {
    const said =
      "If you may read operations, see when each data source was loaded, and how each load and the build after it went";
    expect(await consentFor(["openid", "metrics:read"])).toContain(said);
    expect(await consentFor(["openid"])).not.toContain(said);
  });

  it("folds the whole list for an assistant that reads metrics, and nothing that it may write", async () => {
    const inView = (page: string) => page.split("<details")[0] ?? "";
    const reads = await consentFor(["openid", "metrics:read"]);
    expect(inView(reads).replaceAll(/\s+/gu, " ")).toContain(
      "It can read what you can read, and see the names of the people here.",
    );
    expect(inView(reads)).not.toContain("It can also");
    expect(reads).toContain("All the details");
    const writes = await consentFor([
      "metrics:read",
      "alerts:write",
      "questions:write",
    ]);
    expect(inView(writes)).toContain(
      "It can also add and remove your own alerts and ask questions here in your name.",
    );
    // Any other request has its list in view.
    expect(await consentFor(["openid"])).not.toContain("<details");
  });

  it("name the Settings screen that lists it", async () => {
    const consent = await consentFor(["openid"]);
    const device = String(await deviceAnsweredPage("approve", brand));
    for (const page of [consent, device]) {
      expect(page).toContain("Settings, My connected apps");
      expect(page).not.toContain("Settings, Connections");
    }
  });
});
