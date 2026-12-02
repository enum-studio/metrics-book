import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { readDatabaseUrl } from "./database-url.js";

const REFUSED: [string, string][] = [
  ["host outside the list", "elsewhere/db"],
  ["query host override", "postgres/db?host=elsewhere"],
  ["last query host wins", "postgres/db?host=postgres&host=elsewhere"],
  ["several authority hosts", "postgres,elsewhere/db"],
  ["several query hosts", "postgres/db?host=postgres,elsewhere"],
  ["encoded socket host", "%2Ftmp/db"],
  ["query socket path", "postgres/db?host=%2Ftmp"],
  ["empty host", "/db"],
  [
    "nested connection string",
    "postgres/db?connectionString=postgres%3A%2F%2Felsewhere%2Fdb",
  ],
];

describe("database host admission", () => {
  const directory = mkdtempSync(join(tmpdir(), "mb-database-url-"));
  afterAll(() => {
    rmSync(directory, { recursive: true });
  });
  const parserFailures = [
    ...["sslrootcert", "sslcert", "sslkey"].map(
      (option) => `${option}=${encodeURIComponent(join(directory, "missing"))}`,
    ),
    "sslmode=verify-ca&uselibpqcompat=true",
  ].map(
    (options) => `postgres://reader:synthetic-password@postgres/db?${options}`,
  );
  parserFailures.push("postgres://reader:bad%FF@postgres/db");
  it.each(
    ["DATABASE_URL", "MIGRATOR_DATABASE_URL", "AUDIT_DATABASE_URL"].flatMap(
      (name) => parserFailures.map((value) => [name, value]),
    ),
  )("%s reports parser failures safely for %s", (name, value) => {
    expect.assertions(3);
    try {
      readDatabaseUrl({ [name]: value }, name);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      expect(error.message).toBe(
        `${name} could not be parsed (check its percent-encoding and ssl* options)`,
      );
      expect(error.cause).toBeUndefined();
      expect(error.stack).not.toContain(value);
    }
  });
  it.each(
    ["DATABASE_URL", "MIGRATOR_DATABASE_URL", "AUDIT_DATABASE_URL"].flatMap(
      (name) => REFUSED.map(([label, address]) => ({ name, label, address })),
    ),
  )(
    "$name refuses $label without credentials in its error",
    ({ name, address }) => {
      const password = "synthetic-database-password";
      const value =
        address === "/db"
          ? "postgres:///db"
          : `postgres://reader:${password}@${address}`;
      expect.assertions(5);
      try {
        readDatabaseUrl({ [name]: value }, name);
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        expect(error.message).toBe(
          `${name} must use a single TCP host in DATABASE_ALLOWED_HOSTS`,
        );
        expect(error.message).not.toContain(value);
        expect(error.stack).not.toContain(password);
        expect(error.cause).toBeUndefined();
        expect(error.stack).not.toContain(value);
      }
    },
  );
});
