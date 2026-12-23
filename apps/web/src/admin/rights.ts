import { sentence } from "../shell/text";
import {
  shownText,
  type AccessRoles,
  type Attributes,
  type PersonAccess,
} from "./access";
import { admits } from "./access-forms";
import {
  ADMIN,
  asSentence,
  count,
  folderWords,
  inDomain,
  named,
  OPS,
  partOfDomain,
  TARGETS_LIMIT,
} from "./roles";

type Held = PersonAccess["roles"][number];
type Role = Pick<
  Held,
  | "role"
  | "source"
  | "scope"
  | "restricted_domains"
  | "restricted_domain_datasets"
  | "policy_tags"
  | "target_folders"
>;
const list = new Intl.ListFormat("en-GB");

/** Roles that are one right with a scope, and how a person says each. */
const SCOPED = {
  restricted_data: {
    verb: "Reads",
    words: sentence,
    held: "restricted_domains",
  },
  hidden_values: { verb: "Sees", words: sentence, held: "policy_tags" },
  target_folder: {
    verb: "Sets targets for",
    words: folderWords,
    held: "target_folders",
  },
} as const;
/**
 * The right a role's name stands for, only where the role's own answer holds
 * it: a project's policies may give a `finance_viewer` nothing of finance.
 */
const scopedOf = (role: Role) => {
  const { source, scope } = role;
  if (scope === null || !(source in SCOPED)) return undefined;
  const right = SCOPED[source as keyof typeof SCOPED];
  return role[right.held].includes(scope) ? { ...right, scope } : undefined;
};
/** True for a role that is one right with a scope, not a name for a person's job. */
export const isRight = (role: Role) => scopedOf(role) !== undefined;

/**
 * The rights on top of a role, one sentence a kind, then the attributes. Only
 * the api knows whether a row rule reads one, so here it is just named. A
 * domain that opens in part is not read as a whole: `domains` counts each.
 */
export function extrasOf(
  roles: readonly Role[],
  attributes: readonly Attributes[],
  domains: AccessRoles["restricted_domain_datasets"],
): string {
  const by = new Map<string, string[]>();
  for (const role of roles) {
    const right = scopedOf(role);
    if (right === undefined) continue;
    const verb =
      role.source === "restricted_data" &&
      inDomain(role.restricted_domain_datasets, right.scope) <
        inDomain(domains, right.scope)
        ? "Reads data in"
        : right.verb;
    by.set(verb, [...(by.get(verb) ?? []), right.words(right.scope)]);
  }
  // As the database merges them: a list and a number of one name give no value.
  const values = new Map<string, Attributes[string]>();
  const mixed = new Set<string>();
  for (const each of attributes)
    for (const [name, held] of Object.entries(each)) {
      const before = values.get(name) ?? held;
      if (typeof held === "number" && typeof before === "number")
        values.set(name, Math.max(before, held));
      else if (typeof held !== "number" && typeof before !== "number")
        values.set(name, [...new Set([...before, ...held])]);
      else mixed.add(name);
    }
  return [
    ...[...by].map(([verb, scopes]) =>
      verb === SCOPED.target_folder.verb
        ? `${verb} ${named(scopes)}, ${TARGETS_LIMIT}`
        : `${verb} ${named(scopes)}`,
    ),
    ...[...values].map(
      ([name, held]) =>
        `${sentence(name)}: ${
          (!mixed.has(name) &&
            (typeof held === "number"
              ? String(held)
              : named(held.map(shownText)))) ||
          "none"
        }`,
    ),
  ].join(". ");
}

export type Right = {
  label: string;
  value: string;
  /** The same names apart, for a screen that folds a long list. */
  names?: readonly string[];
  /** Words that always follow the value, such as what the right leaves out. */
  note?: string;
  /** What gives it: a role's name, "Given to this person", or the sign-in rule. */
  through: string;
  /** Where it counts, for a right that does not count everywhere. */
  where?: string;
};

const OWN = "Given to this person";
/** Roles by name first, then what was given to the person directly. */
const giversText = (givers: readonly string[]) => {
  const own = givers.filter((giver) => giver.startsWith(OWN));
  const roles = givers.filter((giver) => !giver.startsWith(OWN));
  return list.format(
    [...roles, ...own].map((giver, index) =>
      index > 0 && giver.startsWith(OWN)
        ? `given${giver.slice("given".length)}`
        : giver,
    ),
  );
};

/**
 * What a person can do, a line for each right and what gives it. For a viewer,
 * what every viewer opens, runs or writes says nothing about this person and is
 * left out.
 */
export function rightsOf(
  access: PersonAccess,
  project: AccessRoles | undefined,
  nameOf: (role: string) => string,
): Right[] {
  const { together, assignments } = access;
  /**
   * One role as a giver. On a line that is the role's own scope, the line says
   * which role it is, so only how they got it is named. `needs` is the
   * attribute without which this role does not give it.
   */
  const giver = (role: Held, ownScope: boolean, needs: string) => {
    const rules = assignments.filter(({ roles }) => roles.includes(role.role));
    const own = rules.some(({ email }) => email !== null);
    // A sign-in rule is always named, also beside a rule of their own: taking
    // the role from the person leaves what the sign-in rule gives.
    const shared = rules.filter(({ email }) => email === null).map(admits);
    if (ownScope)
      return (
        (own || shared.length === 0
          ? list.format([OWN, ...shared])
          : list.format(shared)) + needs
      );
    const name = nameOf(role.role);
    if (shared.length === 0) return name + needs;
    return own
      ? `${name}, ${list.format(["given to this person", ...shared])}${needs}`
      : `${name}, ${list.format(shared)}${needs}`;
  };
  // The project's roles are described without anyone's attributes, so a right
  // a role gives this person and not by itself comes with one of theirs.
  const attributes = Object.keys(access.attributes).sort().map(sentence);
  const theirs =
    attributes.length === 1
      ? `their ${attributes[0] ?? ""} attribute`
      : `one of their attributes (${attributes.join(", ")})`;
  const byItself = (name: string) =>
    project?.roles.find((each) => each.role === name);
  const credited = new Set<string>();
  /** `adds` finds the roles that each give a part, when none gives it alone. */
  const through = (
    gives: (role: AccessRoles["roles"][number] | Held) => boolean,
    adds: (role: Held) => boolean = () => false,
    ownScope: (role: Held) => boolean = () => false,
  ) => {
    const alone = access.roles.filter(gives);
    const givers = alone.length > 0 ? alone : access.roles.filter(adds);
    const needs = new Set(
      attributes.length === 0
        ? []
        : alone.filter(({ role }) => {
            const without = byItself(role);
            return without !== undefined && !gives(without);
          }),
    );
    // Every role they hold gives it with the attribute, so the attribute does,
    // and taking a role away would not take the right.
    const anyRole =
      needs.size > 0 &&
      alone.length > 1 &&
      alone.length === access.roles.length;
    const named = anyRole ? givers.filter((role) => !needs.has(role)) : givers;
    for (const { role } of named) credited.add(role);
    const text = giversText([
      ...new Set(
        named.map((role) =>
          giver(role, ownScope(role), needs.has(role) ? ` with ${theirs}` : ""),
        ),
      ),
    ]);
    if (anyRole)
      return text === ""
        ? `${sentence(theirs)}, with any of their roles`
        : `${text}, and ${theirs}`;
    return (
      text ||
      // The role that gives it may be one the api left out of a long list.
      (access.truncated
        ? "A role not named here, or several together"
        : "Several roles together")
    );
  };
  /** One line for the names the same roles give. */
  const lines = (
    label: string,
    names: readonly string[],
    of: (role: AccessRoles["roles"][number] | Held) => readonly string[],
    words: (name: string) => string = sentence,
    /** The kind of role whose own scope these names are. */
    source?: keyof typeof SCOPED,
  ): Right[] => {
    const by = new Map<string, string[]>();
    for (const name of names) {
      const from = through(
        (role) => of(role).includes(name),
        undefined,
        (role) => role.source === source && role.scope === name,
      );
      by.set(from, [...(by.get(from) ?? []), words(name)]);
    }
    return [...by].map(([from, values]) => ({
      label,
      value: values.join(", "),
      names: values,
      through: from,
    }));
  };
  // What every viewer opens is nothing new only for someone who is one.
  const viewer = access.roles.some(({ role }) => role === "viewer")
    ? byItself("viewer")
    : undefined;
  const own = (kind: "pages" | "reports" | "actions" | "record_types") =>
    together[kind].filter((name) => viewer?.[kind].includes(name) !== true);
  const open = together.datasets - together.restricted_datasets;
  const everyOpen = open === access.datasets - access.restricted_datasets;
  const all = together.datasets > 0 && together.datasets === access.datasets;
  // Where no single role opens it all, the parts follow, each with its giver.
  const alone = access.roles.some(
    ({ datasets }) => datasets === access.datasets,
  );
  // The restricted datasets of a domain, a line each set of givers. A domain
  // that opens in part says how many of its datasets do.
  const inEach = (domain: string) =>
    inDomain(together.restricted_domain_datasets, domain);
  const domainLines = (): Right[] => {
    const by = new Map<string, string[]>();
    for (const domain of together.restricted_domains) {
      const opens = inEach(domain);
      const of = inDomain(access.restricted_domain_datasets, domain);
      const from = through(
        (role) => inDomain(role.restricted_domain_datasets, domain) === opens,
        (role) => inDomain(role.restricted_domain_datasets, domain) > 0,
        (role) => role.source === "restricted_data" && role.scope === domain,
      );
      by.set(from, [
        ...(by.get(from) ?? []),
        opens === of ? sentence(domain) : partOfDomain(opens, of, domain),
      ]);
    }
    return [...by].map(([from, values]) => ({
      label: "Reads",
      value: values.join(", "),
      names: values,
      through: from,
    }));
  };
  // A dataset that declares no domain is restricted and has no name.
  const unnamed = (of: {
    restricted_datasets: number;
    restricted_domain_datasets: AccessRoles["restricted_domain_datasets"];
  }) =>
    of.restricted_datasets -
    Object.values(of.restricted_domain_datasets).reduce((a, b) => a + b, 0);
  const restricted = unnamed(together);
  const unnamedLines = (): Right[] =>
    restricted > 0
      ? [
          {
            label: "Reads",
            value:
              restricted === unnamed(access)
                ? count(restricted, "restricted")
                : `${String(restricted)} of ${count(unnamed(access), "restricted")}`,
            through: through(
              (role) => unnamed(role) === restricted,
              (role) => unnamed(role) > 0,
            ),
          },
        ]
      : [];
  // A folder whose datasets their roles together cannot query takes no write
  // yet. Each has its own line, as the words are about its own data.
  const unread = new Set(access.unread_target_folders);
  const targets = (folders: readonly string[], note: string) =>
    lines(
      "Sets targets for",
      folders,
      (role) => role.target_folders,
      folderWords,
      "target_folder",
    ).map((line) => ({ ...line, note }));
  /** The rules that give an attribute, as "Given to this person" or the sign-in rule. */
  const givenBy = (name: string, value?: number) =>
    list.format([
      ...new Set(
        assignments
          .filter(
            ({ attributes: given }) =>
              Object.hasOwn(given, name) &&
              (value === undefined || given[name] === value),
          )
          .map((rule) => (rule.email !== null ? OWN : admits(rule))),
      ),
    ]);
  // Of several numbers the api gives the largest. A name that is a list in another
  // rule has no value, and must not read as no limit.
  const numbers = [
    ...new Set(
      [access, ...assignments].flatMap(({ attributes: given }) =>
        Object.keys(given).filter((name) => typeof given[name] === "number"),
      ),
    ),
  ].sort();
  const ceilings = numbers.flatMap((name): Right[] => {
    const held = Object.hasOwn(access.attributes, name)
      ? access.attributes[name]
      : undefined;
    if (Array.isArray(held)) return [];
    return [
      {
        label: "At most",
        value: `${sentence(name)}: ${held === undefined ? "no value, so refused where one is needed" : String(held)}`,
        through: givenBy(name, held),
        ...(held === undefined && {
          where:
            "One rule gives a number and another a list, so neither counts.",
        }),
      },
    ];
  });
  const rights: Right[] = [
    ...(together.admin_actions.length > 0
      ? [
          {
            label: "Manages",
            value: asSentence(together.admin_actions.map((a) => ADMIN[a])),
            through: through((role) => role.admin_actions.length > 0),
          },
        ]
      : []),
    ...(all
      ? [
          {
            label: "Reads",
            value: "All data",
            through: through((role) => role.datasets === access.datasets),
          },
        ]
      : []),
    ...(all && alone
      ? []
      : [
          ...(together.datasets === 0
            ? [{ label: "Reads", value: "No data", through: "" }]
            : []),
          ...(open > 0
            ? [
                {
                  label: "Reads",
                  value: everyOpen ? "All open data" : count(open, "open"),
                  through: through(
                    (role) => role.datasets - role.restricted_datasets === open,
                    (role) => role.datasets > role.restricted_datasets,
                  ),
                },
              ]
            : []),
          ...domainLines(),
          ...unnamedLines(),
        ]),
    ...lines(
      "Hidden values seen",
      together.policy_tags,
      (r) => r.policy_tags,
      sentence,
      "hidden_values",
    ),
    ...(access.hidden_policy_tags.length > 0
      ? [
          {
            label: "Hidden from them",
            value: access.hidden_policy_tags.map(sentence).join(", "),
            through: "",
          },
        ]
      : []),
    ...lines(
      "Opens",
      [...new Set([...own("pages"), ...own("reports")])],
      (role) => [...role.pages, ...role.reports],
      (title) => title,
    ),
    ...(together.secrets
      ? [
          {
            label: "Opens",
            value: "Secrets",
            through: through((role) => role.secrets),
          },
        ]
      : []),
    ...lines("Runs", own("actions"), (role) => role.actions),
    ...lines("Writes", own("record_types"), (role) => role.record_types),
    ...targets(
      together.target_folders.filter((folder) => !unread.has(folder)),
      TARGETS_LIMIT,
    ),
    ...together.target_folders
      .filter((folder) => unread.has(folder))
      .flatMap((folder) =>
        targets([folder], `once they can read its data, ${TARGETS_LIMIT}`),
      ),
    ...(together.ops_actions.length > 0
      ? [
          {
            label: "Operations",
            value: asSentence(together.ops_actions.map((a) => OPS[a])),
            through: through((role) => role.ops_actions.length > 0),
          },
        ]
      : []),
    ...access.row_limits.map(({ attribute, values, datasets }) => ({
      label: "Only these rows",
      value:
        values.length > 0
          ? `${sentence(attribute)}: ${values.join(", ")}`
          : `${sentence(attribute)}: no value given, so no rows`,
      through: givenBy(attribute),
      where: `Counts in ${list.format(datasets.map(sentence))}.`,
    })),
    ...ceilings,
  ];
  // A team is named at the top. Any other role must not go unseen, such as a
  // mistyped one, or one that only a policy of the project reads.
  const rest = access.roles.filter(
    ({ role, team }) => !team && !credited.has(role),
  );
  if (rest.length > 0)
    rights.push({
      label: "Also holds",
      value: rest.map(({ role }) => nameOf(role)).join(", "),
      through: "",
      where: "None of the lines above comes from this alone.",
    });
  return rights;
}
