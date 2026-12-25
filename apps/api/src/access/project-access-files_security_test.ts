import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  loadProjectAccess,
  loadDatabaseProjectAccess,
  rolesForPerson,
  type ServiceAccountDeclaration,
} from "./project-access.js";

const EXAMPLE = fileURLToPath(
  new URL("../../../../examples/ecommerce", import.meta.url),
);
const RULE = "- email: a@example.com\n  roles: [viewer]\n";
const ONE_MATCHER = "a rule matches exactly one of email, domain or idp_group";
const RANGE =
  "an address range is written like 10.0.0.0/8 or 2001:db8::/32, and is no wider than /8 (IPv4) or /16 (IPv6): a wider range covers too much of the internet; name the networks your caller uses";
const MAPPED =
  "an IPv4-mapped IPv6 range (::ffff:) covers too much of the internet; name the networks your caller uses, as IPv4 ranges";
const AGENT: ServiceAccountDeclaration = {
  name: "agent",
  owner: "data@example.com",
  roles: ["ops_reader"],
  attributes: { markets: ["DK"] },
  credential_kinds: ["key_pair", "api_key"],
  max_key_age_days: 90,
  source_cidrs: ["10.0.0.0/8", "2001:db8::/32"],
};

/** A project root with the access files given, as YAML text. */
function projectWith(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "project-access-"));
  mkdirSync(join(root, "access"));
  for (const [name, text] of Object.entries(files)) {
    writeFileSync(join(root, "access", `${name}.yml`), text);
  }
  return root;
}

const exampleDeclarations = EXAMPLE;
describe("loadProjectAccess", () => {
  // Keep legacy parser subjects in an isolated fixture after retiring the shipped file.
  const EXAMPLE = projectWith({
    assignments: JSON.stringify([
      {
        email: "dev@metrics-book.test",
        provider: "dev",
        roles: ["admin", "viewer"],
      },
    ]),
    service_accounts: readFileSync(
      join(exampleDeclarations, "access/service_accounts.yml"),
      "utf8",
    ),
  });
  it.each(["assignments", "service_accounts"])(
    "refuses a real FIFO at %s.yml before reading",
    async (name) => {
      const root = projectWith({});
      try {
        for (const other of ["assignments", "service_accounts"]) {
          if (other !== name)
            writeFileSync(join(root, "access", `${other}.yml`), "[]");
        }
        execFileSync("mkfifo", [join(root, "access", `${name}.yml`)]);
        const child = spawnSync(
          process.execPath,
          [
            "--experimental-strip-types",
            "--input-type=module",
            "-e",
            "const {loadProjectAccess} = await import(process.argv[1]); " +
              "try { loadProjectAccess(process.argv[2]); console.log('LOADED'); } " +
              "catch (error) { console.error(error.message); process.exitCode = 7; }",
            new URL("./project-access.ts", import.meta.url).href,
            root,
          ],
          { encoding: "utf8", timeout: 5000 },
        );
        expect(child.error).toBeUndefined();
        expect(child.status).toBe(7);
        expect(child.stderr).toContain(`access/${name}.yml`);
        expect(child.stderr).toContain("regular file");
        expect(child.stdout).not.toContain("LOADED");
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );
  it.each(["assignments", "service_accounts"])(
    "stops startup when %s.yml is a directory",
    (name) => {
      const root = projectWith({});
      const directory = join(root, "access", `${name}.yml`);
      for (const other of ["assignments", "service_accounts"]) {
        if (other !== name)
          writeFileSync(join(root, "access", `${other}.yml`), "[]");
      }
      mkdirSync(directory);
      writeFileSync(
        join(directory, "anonymous.yml"),
        "version: 1\nroles: [viewer]\n",
      );
      expect(() => loadProjectAccess(root)).toThrow(
        new RegExp(`access/${name}\\.yml:.*directory`, "i"),
      );
    },
  );
  it("loads every kind of rule and declaration", () => {
    const rules = [
      { email: "Martin@Example.com", roles: ["admin"] },
      { domain: "example.com", roles: ["viewer"], attributes: { m: ["DK"] } },
      { idp_group: "Finance Team", provider: "okta", roles: ["analyst"] },
    ];
    const access = loadProjectAccess(
      projectWith({
        assignments: JSON.stringify(rules),
        service_accounts: JSON.stringify([AGENT]),
      }),
    );
    expect(access.assignments).toEqual(rules);
    expect([...access.serviceAccounts]).toEqual([["agent", AGENT]]);
  });

  it("reads a service account's number, and refuses every other shape", () => {
    const load = (value: unknown) =>
      loadProjectAccess(
        projectWith({
          assignments: "[]",
          service_accounts: JSON.stringify([
            { ...AGENT, attributes: { refund_limit: value } },
          ]).replace('"NaN"', ".nan"),
        }),
      ).serviceAccounts.get("agent")?.attributes;
    expect(load(1000.5)).toEqual({ refund_limit: 1000.5 });
    expect(load(-(2 ** 53 - 1))).toEqual({ refund_limit: -(2 ** 53 - 1) });
    for (const value of ["1000", [1000], true, null, 2 ** 53, "NaN"])
      expect(() => load(value)).toThrow(
        "[0].attributes.refund_limit: an assigned value is a list of text, like [DK, SE], or one number",
      );
  });

  it("freezes what it read, all the way down", () => {
    const access = loadProjectAccess(
      projectWith({
        assignments:
          "[{ domain: example.com, roles: [a], attributes: { m: [DK] } }]",
        service_accounts: JSON.stringify([AGENT]),
      }),
    );
    const [rule] = access.assignments;
    const agent = access.serviceAccounts.get("agent");
    for (const part of [
      access.assignments,
      rule,
      rule?.attributes?.m,
      agent,
      agent?.source_cidrs,
    ]) {
      expect(Object.isFrozen(part)).toBe(true);
    }
    const accounts = access.serviceAccounts as Map<string, unknown>;
    expect(() => accounts.set("other", AGENT)).toThrow(TypeError);
    expect(() => accounts.delete("agent")).toThrow(TypeError);
    expect(() => {
      accounts.clear();
    }).toThrow(TypeError);
  });

  it("loads empty lists", () => {
    const empty = { assignments: "[]", service_accounts: "[]" };
    const access = loadProjectAccess(projectWith(empty));
    expect(access.assignments).toEqual([]);
    expect(access.serviceAccounts.size).toBe(0);
  });

  it("loads the dev sign-in rule with an empty service-account fixture", () => {
    const access = loadProjectAccess(
      projectWith({
        assignments: readFileSync(
          join(EXAMPLE, "access/assignments.yml"),
          "utf8",
        ),
        service_accounts: "[]",
      }),
    );
    expect(access.assignments).toEqual([
      {
        email: "dev@metrics-book.test",
        provider: "dev",
        roles: ["admin", "viewer"],
      },
    ]);
    expect(access.serviceAccounts.size).toBe(0);
  });

  it("loads exactly the example project's monitoring and preview accounts with their declared fields", () => {
    const access = loadProjectAccess(EXAMPLE);
    expect([...access.serviceAccounts]).toEqual([
      [
        "monitoring",
        {
          name: "monitoring",
          owner: "data@example.com",
          roles: ["monitoring"],
          attributes: {},
          credential_kinds: ["api_key"],
          max_key_age_days: 90,
        },
      ],
      [
        "report_preview",
        {
          name: "report_preview",
          owner: "data@example.com",
          roles: ["viewer"],
          attributes: {},
          credential_kinds: ["key_pair"],
          max_key_age_days: 90,
        },
      ],
    ]);
  });

  it.each(["acme", "microsoft", "google"])(
    "gives the dev address no roles from %s, however it asserts it",
    (provider) => {
      const person = {
        email: "dev@metrics-book.test",
        emailVerified: true,
        domainVerified: true,
        groups: [],
        provider,
      };
      const access = loadProjectAccess(EXAMPLE);
      expect(rolesForPerson(access, person)).toBeNull();
      expect(rolesForPerson(access, { ...person, provider: "dev" })).toEqual({
        roles: ["admin", "viewer"],
        attributes: {},
      });
    },
  );

  it.each([
    ["an unknown key", `${RULE}  role: admin`, "[0].role: unknown key"],
    ["two matchers", `${RULE}  domain: example.com`, `[0]: ${ONE_MATCHER}`],
    ["no matcher", "- roles: [viewer]", `[0]: ${ONE_MATCHER}`],
    [
      "a bad role name",
      "- domain: example.com\n  roles: [viewer, Admin]",
      "[0].roles[1]: a role is named in snake_case, like finance_viewer",
    ],
    [
      "no role",
      "- domain: example.com\n  roles: []",
      "[0].roles: roles lists at least one role, like [viewer]",
    ],
    [
      "a mail service's domain",
      "- domain: gmail.com\n  roles: [viewer]",
      "[0].domain: domain names a mail service anyone can sign up to; give each person there an email rule instead",
    ],
    [
      "a group without its provider",
      "- idp_group: finance\n  roles: [viewer]",
      "[0]: an idp_group rule names the provider that asserts the group, like provider: okta",
    ],
    [
      "a group with spaces around it",
      '- idp_group: " finance"\n  provider: okta\n  roles: [viewer]',
      "[0].idp_group: idp_group is the group's name as the provider sends it, without spaces around it",
    ],
    [
      "an !!omap",
      `${RULE}  attributes: !!omap\n    - m: [DK]`,
      "line 3: Unresolved tag: tag:yaml.org,2002:omap",
    ],
    [
      "a !!set",
      `${RULE}  attributes: !!set\n    ? m`,
      "line 3: Unresolved tag: tag:yaml.org,2002:set",
    ],
    [
      "an unknown tag",
      "- email: !secret a@example.com\n  roles: [viewer]",
      "line 1: Unresolved tag: !secret",
    ],
    [
      "a merge key under %YAML 1.1",
      `%YAML 1.1\n---\n- &a { domain: example.com, roles: [admin] }\n- <<: *a\n  ${RULE.slice(2)}`,
      "[1]: unknown key",
    ],
    [
      "an alias without its anchor",
      "- domain: example.com\n  roles: *nope",
      "Unresolved alias (the anchor must be set before the alias): nope",
    ],
    [
      "an alias bomb",
      [
        "a: &a [x, x, x, x, x, x, x, x, x, x]",
        "b: &b [*a, *a, *a, *a, *a, *a, *a, *a, *a, *a]",
        `c: [${"*b, ".repeat(10)}*b]`,
      ].join("\n"),
      "Excessive alias count indicates a resource exhaustion attack",
    ],
    [
      "an attribute that is not a list",
      `${RULE}  attributes: { my markets: DK }`,
      '[0].attributes["my markets"]: must be array',
    ],
    ["a file that is not a list", "email: a@example.com", "must be array"],
    [
      "a key written twice",
      `${RULE}  email: b@example.com`,
      "line 3: Map keys must be unique",
    ],
  ])("refuses %s in retired assignments.yml", (_, text, _problem) => {
    // A retired file cannot disclose its former parser diagnostic.
    const root = projectWith({ assignments: text, service_accounts: "[]" });
    expect(() => loadDatabaseProjectAccess(root)).not.toThrow(_problem);
    expect(() => loadDatabaseProjectAccess(root)).toThrow(
      "project.assignments_retired: access/assignments.yml: Delete access/assignments.yml and use mb access to manage people's access.",
    );
  });

  it.each([
    [
      "an !!omap",
      `${RULE}  attributes: !!omap\n    - m: [DK]`,
      "line 3: Unresolved tag: tag:yaml.org,2002:omap",
    ],
    [
      "a !!set",
      `${RULE}  attributes: !!set\n    ? m`,
      "line 3: Unresolved tag: tag:yaml.org,2002:set",
    ],
    [
      "an unknown tag",
      "- email: !secret a@example.com\n  roles: [viewer]",
      "line 1: Unresolved tag: !secret",
    ],
    [
      "an alias without its anchor",
      "- domain: example.com\n  roles: *nope",
      "Unresolved alias (the anchor must be set before the alias): nope",
    ],
    [
      "an alias bomb",
      [
        "a: &a [x, x, x, x, x, x, x, x, x, x]",
        "b: &b [*a, *a, *a, *a, *a, *a, *a, *a, *a, *a]",
        `c: [${"*b, ".repeat(10)}*b]`,
      ].join("\n"),
      "Excessive alias count indicates a resource exhaustion attack",
    ],
    [
      "a key written twice",
      `${RULE}  email: b@example.com`,
      "line 3: Map keys must be unique",
    ],
    [
      "a merge key under %YAML 1.1",
      `%YAML 1.1\n---\n- &a ${JSON.stringify(AGENT)}\n- ${JSON.stringify({ ...AGENT, name: "second" }).replace("{", '{"<<": *a,')}`,
      "[1]: unknown key",
    ],
  ])(
    "preserves YAML refusal for %s in service_accounts.yml",
    (_, text, problem) => {
      const root = projectWith({ assignments: "[]", service_accounts: text });
      expect(() => loadProjectAccess(root)).toThrow(
        new Error(`access/service_accounts.yml: ${problem}`),
      );
    },
  );

  const agentWith = (change: object) => [{ ...AGENT, ...change }];
  it.each<[object[], string]>([
    [
      agentWith({ attributes: undefined }),
      "[0]: must have required property 'attributes'",
    ],
    [
      agentWith({ roles: [] }),
      "[0].roles: roles lists at least one role, like [ops_reader]",
    ],
    [
      agentWith({ max_key_age_days: 366 }),
      "[0].max_key_age_days: max_key_age_days is a whole number of days, from 1 to 365",
    ],
    [
      agentWith({ source_cidrs: [] }),
      "[0].source_cidrs: source_cidrs lists at least one address range, like [10.0.0.0/8]",
    ],
    ...[
      "10.0.0.0",
      "10.0.0.0/33",
      "300.0.0.0/8",
      "2001:db8::/129",
      "10.0.0.0/8/8",
      "10.0.0.0/+8",
      "fe80::/",
    ].map((range): [object[], string] => [
      agentWith({ source_cidrs: ["2001:db8::/32", range] }),
      `[0].source_cidrs[1]: ${RANGE}`,
    ]),
    // Too wide: below /8 for IPv4, below /16 for IPv6 (/0 and /1 included).
    ...[
      ...["0.0.0.0/0", "10.0.0.0/0", "0.0.0.0/1", "128.0.0.0/1", "10.0.0.0/7"],
      ...["::/0", "2001:db8::/0", "::/1", "8000::/1", "2001::/15"],
    ].map((range): [object[], string] => [
      agentWith({ source_cidrs: ["2001:db8::/32", range] }),
      `[0].source_cidrs[1]: ${RANGE}`,
    ]),
    // All or part of IPv4 spelled in IPv6, in any spelling, or a range around it.
    ...[
      "::ffff:0:0/96",
      "::FFFF:0:0/96",
      "::ffff:a00:0/104",
      "0:0:0:0:0:ffff:0:0/96",
      "0000:0000:0000:0000:0000:ffff:0a00:0000/104",
      "::ffff:a00:1/128",
      "::/16",
      "0::/16",
    ].map((range): [object[], string] => [
      agentWith({ source_cidrs: ["2001:db8::/32", range] }),
      `[0].source_cidrs[1]: ${MAPPED}`,
    ]),
    [
      [AGENT, { ...AGENT, roles: ["admin"] }],
      "[1].name: [0] already declares this name",
    ],
  ])("refuses the service accounts %j", (declarations, problem) => {
    const root = projectWith({
      assignments: "[]",
      service_accounts: JSON.stringify(declarations),
    });
    expect(() => loadProjectAccess(root)).toThrow(
      new Error(`access/service_accounts.yml: ${problem}`),
    );
  });

  it("names no value from the file in a message, such as a person's address", () => {
    for (const assignments of [
      "- email: martin.brummerstedt@example\n  roles: [admin]",
      "- martin.brummerstedt@example.com",
      "- martin.brummerstedt@example.com: [admin]\n  roles: [admin]",
      `${RULE}  idp_group: martin.brummerstedt@example.com`,
    ]) {
      const root = projectWith({ assignments, service_accounts: "[]" });
      // Throws, with a message that does not contain the name.
      expect(() => loadProjectAccess(root)).toThrow(/^(?![\s\S]*brummerstedt)/);
    }
  });

  it.each(["assignments", "service_accounts"])(
    "names access/%s.yml when it is missing",
    (missing) => {
      const root = projectWith({
        [missing === "assignments" ? "service_accounts" : "assignments"]: "[]",
      });
      if (missing === "assignments") {
        expect(loadDatabaseProjectAccess(root)).toMatchObject({
          peopleSource: "database",
          assignments: [],
        });
        writeFileSync(join(root, "access/assignments.yml"), "!!invalid [");
        expect(() => loadDatabaseProjectAccess(root)).toThrow(
          "project.assignments_retired: access/assignments.yml: Delete access/assignments.yml and use mb access to manage people's access.",
        );
      } else {
        expect(() => loadProjectAccess(root)).toThrow(
          `access/${missing}.yml: not found in ${root}`,
        );
      }
    },
  );
});
