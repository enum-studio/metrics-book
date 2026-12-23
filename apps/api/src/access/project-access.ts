import { existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import { BlockList, isIP } from "node:net";
import { join } from "node:path";
import {
  Ajv2020,
  type ErrorObject,
  type ValidateFunction,
} from "ajv/dist/2020.js";
import { type Document, LineCounter, parseDocument } from "yaml";
import assignmentsSchema from "./schemas/assignments.schema.json" with { type: "json" };
import serviceAccountsSchema from "./schemas/service_accounts.schema.json" with { type: "json" };
import appsSchema from "./schemas/apps.schema.json" with { type: "json" };
// Types only: this file runs alone under node --experimental-strip-types
// (project-access-files_security_test.ts), so it imports no local module.
import type { AppDeclaration } from "./declared-apps.js";
import type { AssignedValue } from "./principal.js";

type Grant = { roles: string[]; attributes?: Record<string, string[]> };

/** Exactly one matcher; an idp_group rule names the provider that asserts the group. */
export type AssignmentRule = Grant &
  (
    | { email: string; domain?: never; idp_group?: never; provider?: string }
    | { domain: string; email?: never; idp_group?: never; provider?: string }
    | { idp_group: string; provider: string; email?: never; domain?: never }
  );

export type ServiceAccountDeclaration = {
  name: string;
  owner: string;
  roles: string[];
  attributes: Record<string, AssignedValue>;
  credential_kinds: ("key_pair" | "api_key")[];
  max_key_age_days: number;
  source_cidrs?: string[];
};

export type ProjectAccess = {
  peopleSource?: "database";
  assignments: readonly AssignmentRule[];
  serviceAccounts: ReadonlyMap<string, ServiceAccountDeclaration>;
  /** access/apps.yml, by name; empty when the project declares no app. */
  apps: ReadonlyMap<string, AppDeclaration>;
};

export type { AppDeclaration } from "./declared-apps.js";

const ASSIGNMENTS = "access/assignments.yml";
const SERVICE_ACCOUNTS = "access/service_accounts.yml";
const APPS = "access/apps.yml";
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RANGE = /^([^/]+)\/(\d{1,3})$/;

// YAML 1.2's core schema whatever the file says: no merge keys, no tags
// beyond the core ones, every key a string and written once.
const YAML = {
  prettyErrors: false,
  schema: "core",
  merge: false,
  resolveKnownTags: false,
  uniqueKeys: true,
  stringKeys: true,
  strict: true,
} as const;

// The schemas are mb's own, copied here by sync_assets.py. They say a problem
// in words through the keywords VS Code's YAML support reads, which strict
// mode would refuse as unknown. verbose gives each error its schema.
const ajv = new Ajv2020({ verbose: true });
ajv.addVocabulary(["patternErrorMessage", "errorMessage"]);
const validateAssignments = ajv.compile<AssignmentRule[]>(assignmentsSchema);
const validateServiceAccounts = ajv.compile<ServiceAccountDeclaration[]>(
  serviceAccountsSchema,
);
const validateApps = ajv.compile<{ apps: AppDeclaration[] }>(appsSchema);

/** Legacy parser compatibility for retained security assertions. Startup uses the database loader. */
export function loadProjectAccess(projectRoot: string): ProjectAccess {
  return readProjectAccess(projectRoot, true);
}

export function loadDatabaseProjectAccess(projectRoot: string): ProjectAccess {
  if (lstatSync(join(projectRoot, ASSIGNMENTS), { throwIfNoEntry: false }))
    throw new Error(
      "project.assignments_retired: access/assignments.yml: Delete access/assignments.yml and use mb access to manage people's access.",
    );
  return Object.freeze({
    ...readProjectAccess(projectRoot, false),
    peopleSource: "database",
  });
}

function readProjectAccess(
  projectRoot: string,
  legacy: boolean,
): ProjectAccess {
  const assignments = legacy
    ? readAccessFile(projectRoot, ASSIGNMENTS, validateAssignments)
    : [];
  const declarations = readAccessFile(
    projectRoot,
    SERVICE_ACCOUNTS,
    validateServiceAccounts,
  );
  for (const [index, { name, source_cidrs = [] }] of declarations.entries()) {
    const at = `${SERVICE_ACCOUNTS}: [${String(index)}]`;
    const first = declarations.findIndex((other) => other.name === name);
    if (first < index) {
      throw new Error(
        `${at}.name: [${String(first)}] already declares this name`,
      );
    }
    for (const [entry, range] of source_cidrs.entries()) {
      checkRange(`${at}.source_cidrs[${String(entry)}]`, range);
    }
  }
  deepFreeze(declarations);
  const serviceAccounts = new Map(
    declarations.map((each) => [each.name, each]),
  );
  for (const method of ["set", "delete", "clear"]) {
    Object.defineProperty(serviceAccounts, method, {
      value: () => {
        throw new TypeError("the project's access is read once, at start");
      },
    });
  }
  const apps = readApps(projectRoot);
  const access = { assignments, serviceAccounts, apps };
  deepFreeze(access);
  return access;
}

/** access/apps.yml by name, frozen like the rest; an empty map without the file. */
function readApps(projectRoot: string): ReadonlyMap<string, AppDeclaration> {
  const declarations = lstatSync(join(projectRoot, APPS), {
    throwIfNoEntry: false,
  })
    ? readAccessFile(projectRoot, APPS, validateApps).apps
    : [];
  // The rest of what mb check refuses is checked at start beside the
  // deployment's own origin (config.ts, checkApps). A repeated name is caught
  // here, before the map keeps only one of them.
  for (const [index, app] of declarations.entries()) {
    const first = declarations.findIndex((other) => other.name === app.name);
    if (first < index)
      throw new Error(
        `${APPS}: apps[${String(index)}].name: apps[${String(first)}] already declares this name (apps.name_repeated)`,
      );
  }
  deepFreeze(declarations);
  const apps = new Map(declarations.map((each) => [each.name, each]));
  for (const method of ["set", "delete", "clear"]) {
    Object.defineProperty(apps, method, {
      value: () => {
        throw new TypeError("the project's access is read once, at start");
      },
    });
  }
  return apps;
}

/** Every matching rule's roles and attributes, merged; null when no rule matches. */
export function rolesForPerson(
  access: ProjectAccess,
  person: {
    email: string;
    emailVerified: boolean;
    /** The provider proves the person belongs to the organisation of the email's domain. */
    domainVerified: boolean;
    groups: readonly string[];
    /** The sign-in provider's id. */
    provider: string;
  },
): { roles: string[]; attributes: Record<string, string[]> } | null {
  const matching = matchingRulesForPerson(access, person)
    .map((index) => access.assignments[index])
    .filter((rule) => rule !== undefined);
  if (matching.length === 0) return null;

  const roles = new Set<string>();
  const attributes = new Map<string, Set<string>>();
  for (const rule of matching) {
    for (const role of rule.roles) roles.add(role);
    for (const [key, values] of Object.entries(rule.attributes ?? {})) {
      attributes.set(key, new Set([...(attributes.get(key) ?? []), ...values]));
    }
  }
  return {
    roles: [...roles].toSorted(),
    // fromEntries defines each key as data, so a key named __proto__ stays one.
    attributes: Object.fromEntries(
      [...attributes].map(([key, values]) => [key, [...values].toSorted()]),
    ),
  };
}

export function matchingRulesForPerson(
  access: ProjectAccess,
  person: Parameters<typeof rolesForPerson>[1],
): number[] {
  return testPersonAccess(access, person.email)
    .rules.filter(
      (rule) =>
        rule.outcome !== "no_match" &&
        rule.requires.every((requirement) =>
          requirement === "email_verified"
            ? person.emailVerified
            : requirement === "domain_verified"
              ? person.domainVerified
              : requirement.startsWith("provider:")
                ? person.provider === requirement.slice(9)
                : person.groups.includes(requirement.slice(10)),
        ),
    )
    .map((rule) => rule.rule);
}

/** Address-only evidence, shared with the full sign-in evaluation above. */
export function testPersonAccess(access: ProjectAccess, address: string) {
  const email = asciiLowercase(address);
  const domain = email.includes("@")
    ? email.slice(email.lastIndexOf("@") + 1)
    : null;
  const rules = access.assignments.map(
    (assignment: Grant & Partial<AssignmentRule>, rule) => {
      const requires =
        assignment.provider === undefined
          ? []
          : [`provider:${assignment.provider}`];
      let possible = true;
      let matcher: Record<string, string>;
      if (assignment.email !== undefined) {
        possible = asciiLowercase(assignment.email) === email;
        matcher = { email: assignment.email };
        requires.push("email_verified");
      } else if (assignment.domain !== undefined) {
        possible = assignment.domain === domain;
        matcher = { domain: assignment.domain };
        requires.push("domain_verified");
      } else if (
        assignment.idp_group !== undefined &&
        assignment.provider !== undefined
      ) {
        matcher = { idp_group: assignment.idp_group };
        requires.push(`idp_group:${assignment.idp_group}`);
      } else {
        possible = false;
        matcher = {};
      }
      return {
        rule,
        matcher,
        roles: assignment.roles,
        attributes: assignment.attributes ?? {},
        outcome: !possible
          ? ("no_match" as const)
          : requires.length
            ? ("conditional" as const)
            : ("matches" as const),
        requires,
      };
    },
  );
  const roles = [
    ...new Set(
      rules
        .filter((rule) => rule.outcome !== "no_match")
        .flatMap((rule) => rule.roles),
    ),
  ].toSorted();
  return {
    rules,
    first_sign_in_requires: ["email_verified"],
    definite: roles.length === 0,
    summary:
      address.toLowerCase() !== email
        ? "This address cannot be verified because Unicode case folding changes it. Use the lowercase address confirmed by the provider, then test that address."
        : roles.length
          ? `With verified email/domain, possible roles: ${roles.join(", ")}. Provider and group requirements still apply as listed.`
          : "No rule grants roles for this address, with any provider or verification.",
  };
}

/**
 * Lowercases A to Z only. String#toLowerCase folds some other letters into
 * ASCII (the Kelvin sign into k), which would let one address match another.
 */
export function asciiLowercase(text: string): string {
  return text.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

const MAPPED = "::ffff:0:0";

/** Whether the IPv6 range shares an address with ::ffff:0:0/96. */
function overlapsMapped(address: string, prefix: number): boolean {
  try {
    const inside = new BlockList();
    inside.addSubnet(MAPPED, 96, "ipv6");
    const range = new BlockList();
    range.addSubnet(address, prefix, "ipv6");
    return inside.check(address, "ipv6") || range.check(MAPPED, "ipv6");
  } catch {
    // An address Node cannot read is the caller's problem to report below.
    return false;
  }
}

/** Refuses a range the source check could not read, IPv4 or IPv6. */
function checkRange(where: string, range: string): void {
  const problem = `${where}: an address range is written like 10.0.0.0/8 or 2001:db8::/32`;
  const [, address, prefix] = RANGE.exec(range) ?? [];
  if (address === undefined || prefix === undefined) throw new Error(problem);
  // ::ffff:0:0/96 is all of IPv4 spelled in IPv6: a range inside it, or one
  // that holds it, names no caller in particular.
  if (isIP(address) === 6 && overlapsMapped(address, Number(prefix)))
    throw new Error(
      `${where}: an IPv4-mapped IPv6 range (::ffff:) covers too much of the internet; name the networks your caller uses, as IPv4 ranges`,
    );
  try {
    new BlockList().addSubnet(
      address,
      Number(prefix),
      isIP(address) === 6 ? "ipv6" : "ipv4",
    );
  } catch (cause) {
    throw new Error(problem, { cause });
  }
}

/** Frozen all the way down: what is read at start stays what was read. */
function deepFreeze(value: unknown): void {
  if (typeof value !== "object" || value === null) return;
  Object.values(value).forEach(deepFreeze);
  Object.freeze(value);
}

/** Compile a bundled project schema synchronously, without external schema loading. */
export function projectFileValidator<T>(schema: object): ValidateFunction<T> {
  return new Ajv2020().compile<T>(schema);
}

export function readAccessFile<T>(
  projectRoot: string,
  relative: string,
  validate: ValidateFunction<T>,
): T {
  const path = join(projectRoot, relative);
  if (!existsSync(path)) {
    throw new Error(`${relative}: not found in ${projectRoot}`);
  }
  if (!statSync(path).isFile()) {
    throw new Error(
      `${relative}: is a directory or special file; use a regular file`,
    );
  }
  const lineCounter = new LineCounter();
  const parsed = parseDocument(readFileSync(path, "utf8"), {
    ...YAML,
    lineCounter,
  });
  // A warning is a tag or directive the core schema does not know, which would
  // read as something other than what the file says.
  const [problem] = [...parsed.errors, ...parsed.warnings];
  if (problem) {
    const { line } = lineCounter.linePos(problem.pos[0]);
    throw new Error(`${relative}: line ${String(line)}: ${problem.message}`);
  }
  const document = toJS(relative, parsed);
  if (!validate(document)) {
    throw new Error(describe(relative, document, validate.errors ?? []));
  }
  return document;
}

/** The document as values; an alias past the limit, or without its anchor, names the file. */
function toJS(relative: string, parsed: Document): unknown {
  try {
    return parsed.toJS();
  } catch (cause) {
    const said = cause instanceof Error ? cause.message : String(cause);
    throw new Error(`${relative}: ${said}`, { cause });
  }
}

/**
 * One sentence: the file, the key and the rule broken, in the schema's words
 * when it has them, and never a value from the file, which may be a person's
 * address. A oneOf that fails reports each branch's error before its own; the
 * shortest schema path is the keyword that failed, and the one that carries
 * the sentence.
 */
function describe(
  relative: string,
  document: unknown,
  errors: readonly ErrorObject[],
): string {
  const error = errors.reduce((shortest, each) =>
    each.schemaPath.length < shortest.schemaPath.length ? each : shortest,
  );
  const path = error.instancePath
    .split("/")
    .slice(1)
    .map((part) => part.replaceAll("~1", "/").replaceAll("~0", "~"));
  const where = (key: string) =>
    [relative, key].filter((part) => part !== "").join(": ");
  const pattern: unknown = error.parentSchema?.patternErrorMessage;
  if (error.keyword === "pattern" && typeof pattern === "string") {
    return `${where(location(document, path))}: ${pattern}`;
  }
  if (error.keyword === "additionalProperties") {
    // A key named like one is shown; anything else may be a value in its place.
    const key = String(error.params.additionalProperty);
    const keyed = IDENTIFIER.test(key) ? [...path, key] : path;
    return `${where(location(document, keyed))}: unknown key`;
  }
  const said: unknown = error.parentSchema?.errorMessage;
  const message = typeof said === "string" ? said : error.message;
  return `${where(location(document, path))}: ${message ?? error.keyword}`;
}

/** A key path as it reads in the file's terms: `[0].roles[1]`, `[0].attributes["my markets"]`. */
function location(document: unknown, path: readonly string[]): string {
  let here = document;
  let text = "";
  for (const part of path) {
    if (Array.isArray(here)) {
      text += `[${part}]`;
      here = here[Number(part)];
    } else {
      text += IDENTIFIER.test(part)
        ? `${text === "" ? "" : "."}${part}`
        : `[${JSON.stringify(part)}]`;
      here =
        typeof here === "object" && here !== null
          ? (here as Record<string, unknown>)[part]
          : undefined;
    }
  }
  return text;
}
