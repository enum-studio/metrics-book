import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { readDatabaseUrl } from "./database-url.js";

describe("database host policy", () => {
  const refused = [
    "postgres://reader:synthetic-password@elsewhere/db",
    "postgres://reader:synthetic-password@postgres/db?host=elsewhere",
    "postgres://reader:synthetic-password@postgres/db?host=postgres&host=elsewhere",
    "postgres://reader:synthetic-password@postgres,elsewhere/db",
    "postgres://reader:synthetic-password@postgres/db?host=postgres,elsewhere",
    "postgres://reader:synthetic-password@%2Ftmp/db",
    "postgres://reader:synthetic-password@postgres/db?host=%2Ftmp",
    "postgres:///db",
    "postgres://reader@postgres/db?connectionString=postgres%3A%2F%2Felsewhere%2Fdb",
  ];
  it.each(
    ["DATABASE_URL", "MIGRATOR_DATABASE_URL", "AUDIT_DATABASE_URL"].flatMap(
      (name) => refused.map((value) => [name, value]),
    ),
  )("%s refuses %s without exposing credentials", (name, value) => {
    expect(() => readDatabaseUrl({ [name]: value }, name)).toThrow(
      new Error(`${name} must use a single TCP host in DATABASE_ALLOWED_HOSTS`),
    );
  });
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
  it("uses the operator's list in place of the default", () => {
    expect(() =>
      readDatabaseUrl(
        {
          DATABASE_URL: "postgres://reader@postgres/db",
          DATABASE_ALLOWED_HOSTS: "db.example",
        },
        "DATABASE_URL",
      ),
    ).toThrow(
      new Error(
        "DATABASE_URL must use a single TCP host in DATABASE_ALLOWED_HOSTS",
      ),
    );
  });

  it.each([
    ["postgres://reader@postgres/db", undefined],
    ["postgres://reader@postgres/db?host=", undefined],
    ["postgres://reader@elsewhere/db?host=postgres", undefined],
    ["postgres://reader@postgres/db?host=elsewhere&host=postgres", undefined],
    [
      "postgres://reader@db.example/db?sslmode=verify-full",
      "postgres, db.example",
    ],
    ["postgres://reader@127.0.0.1/db", "127.0.0.1"],
    ["postgres://reader@[::1]/db", "::1"],
  ])("accepts the effective allowed host of %s", (value, allowed) => {
    expect(
      readDatabaseUrl(
        { DATABASE_URL: value, DATABASE_ALLOWED_HOSTS: allowed },
        "DATABASE_URL",
      ),
    ).toBe(value);
  });

  it.each([
    "",
    " ",
    "*",
    "postgres,",
    "/tmp",
    "postgres,db:5432",
    "https://db",
  ])("refuses malformed DATABASE_ALLOWED_HOSTS %j", (allowed) => {
    expect(() =>
      readDatabaseUrl(
        {
          DATABASE_URL: "postgres://reader@postgres/db",
          DATABASE_ALLOWED_HOSTS: allowed,
        },
        "DATABASE_URL",
      ),
    ).toThrow(
      new Error(
        "DATABASE_ALLOWED_HOSTS must list TCP host names or IP addresses separated by commas",
      ),
    );
  });
});
