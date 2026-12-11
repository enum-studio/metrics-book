import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { CLIENT_ID, REDIRECT_URI, SCOPES } from "./config.ts";

// apps.yml is the declaration a reader copies into their project. It must
// name the client, redirect URI, origin and scopes config.ts uses, or the
// stack refuses the sign-in.
it("declares the app config.ts signs in as", () => {
  const declared = readFileSync(
    new URL("../apps.yml", import.meta.url),
    "utf8",
  );
  expect(CLIENT_ID).toBe("app:custom_frontend");
  expect(declared).toContain("  - name: custom_frontend\n");
  expect(declared).toContain(`    redirect_uris: [${REDIRECT_URI}]\n`);
  expect(declared).toContain(
    `    origins: [${new URL(REDIRECT_URI).origin}]\n`,
  );
  const scopes = /^ {4}scopes: \[(.*)\]$/mu.exec(declared)?.[1] ?? "";
  expect(scopes.split(", ").sort()).toEqual(SCOPES.split(" ").sort());
});
