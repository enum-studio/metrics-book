import { sentence } from "../shell/text";
import type { AccessRoles, PersonAccess } from "./access";
import { admits } from "./access-forms";
import { ADMIN, asSentence, folderWords, named, OPS } from "./roles";

type Role = Pick<AccessRoles["roles"][number], "role" | "source" | "scope">;
const list = new Intl.ListFormat("en-GB");

/** Roles that are one right with a scope, and how a person says each. */
const SCOPED = {
  restricted_data: { verb: "Reads", words: sentence },
  hidden_values: { verb: "Sees", words: sentence },
  target_folder: { verb: "Sets targets for", words: folderWords },
} as const;
const scopedOf = ({ source, scope }: Role) =>
  scope !== null && source in SCOPED
    ? { ...SCOPED[source as keyof typeof SCOPED], scope }
    : undefined;
/** True for a role that is one right with a scope, not a name for a person's job. */
export const isRight = (role: Role) => scopedOf(role) !== undefined;

/**
 * The rights on top of a role, one sentence a kind, then the attributes. Only
 * the api knows whether a row rule reads one, so here it is just named.
 */
export function extrasOf(
  roles: readonly Role[],
  attributes: readonly Readonly<Record<string, readonly string[]>>[],
): string {
  const by = new Map<string, string[]>();
  for (const role of roles) {
    const right = scopedOf(role);
    if (right === undefined) continue;
    by.set(right.verb, [
      ...(by.get(right.verb) ?? []),
      right.words(right.scope),
    ]);
  }
  const values = new Map<string, string[]>();
  for (const each of attributes)
    for (const [name, held] of Object.entries(each))
      values.set(name, [...new Set([...(values.get(name) ?? []), ...held])]);
  return [
    ...[...by].map(([verb, scopes]) => `${verb} ${named(scopes)}`),
    ...[...values].map(
      ([name, held]) => `${sentence(name)}: ${named(held) || "none"}`,
    ),
  ].join(". ");
}

export type Right = {
  label: string;
  value: string;
  /** The same names apart, for a screen that folds a long list. */
  names?: readonly string[];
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
 * What a person can do, a line for each right and what gives it. What every
 * viewer opens, runs or writes says nothing about this person and is left out.
 */
export function rightsOf(
  access: PersonAccess,
  project: AccessRoles | undefined,
  nameOf: (role: string) => string,
): Right[] {
  const { together, assignments } = access;
  const giver = (role: PersonAccess["roles"][number]) => {
    const rules = assignments.filter(({ roles }) => roles.includes(role.role));
    const own = rules.some(({ email }) => email !== null);
    // A sign-in rule is always named, also beside a rule of their own: taking
    // the role from the person leaves what the sign-in rule gives.
    const shared = rules.filter(({ email }) => email === null).map(admits);
    if (isRight(role))
      return own || shared.length === 0
        ? list.format([OWN, ...shared])
        : list.format(shared);
    if (shared.length === 0) return nameOf(role.role);
    return own
      ? `${nameOf(role.role)}, ${list.format(["given to this person", ...shared])}`
      : `${nameOf(role.role)}, ${list.format(shared)}`;
  };
  const credited = new Set<string>();
  type Held = PersonAccess["roles"][number];
  /** `adds` finds the roles that each give a part, when none gives it alone. */
  const through = (
    gives: (role: Held) => boolean,
    adds: (role: Held) => boolean = () => false,
  ) => {
    const alone = access.roles.filter(gives);
    const givers = alone.length > 0 ? alone : access.roles.filter(adds);
    for (const { role } of givers) credited.add(role);
    return (
      giversText([...new Set(givers.map(giver))]) ||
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
    of: (role: PersonAccess["roles"][number]) => readonly string[],
    words: (name: string) => string = sentence,
  ): Right[] => {
    const by = new Map<string, string[]>();
    for (const name of names) {
      const from = through((role) => of(role).includes(name));
      by.set(from, [...(by.get(from) ?? []), words(name)]);
    }
    return [...by].map(([from, values]) => ({
      label,
      value: values.join(", "),
      names: values,
      through: from,
    }));
  };
  const viewer = project?.roles.find((each) => each.role === "viewer");
  const own = (kind: "pages" | "reports" | "actions" | "record_types") =>
    together[kind].filter((name) => viewer?.[kind].includes(name) !== true);
  const open = together.datasets - together.restricted_datasets;
  const everyOpen = open === access.datasets - access.restricted_datasets;
  const count = (n: number, kind: string) =>
    `${String(n)} ${kind} ${n === 1 ? "dataset" : "datasets"}`;
  const all = together.datasets > 0 && together.datasets === access.datasets;
  // Where no single role opens it all, the parts follow, each with its giver.
  const alone = access.roles.some(
    ({ datasets }) => datasets === access.datasets,
  );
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
          ...lines(
            "Reads",
            together.restricted_domains,
            (role) => role.restricted_domains,
          ),
          // A dataset that declares no domain is restricted and has no name here.
          ...(together.restricted_datasets > 0 &&
          together.restricted_domains.length === 0
            ? [
                {
                  label: "Reads",
                  value: count(together.restricted_datasets, "restricted"),
                  through: through((role) => role.restricted_datasets > 0),
                },
              ]
            : []),
        ]),
    ...lines("Hidden values seen", together.policy_tags, (r) => r.policy_tags),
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
    ...lines(
      "Sets targets for",
      together.target_folders,
      (role) => role.target_folders,
      folderWords,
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
      through: list.format([
        ...new Set(
          assignments
            .filter((rule) => attribute in rule.attributes)
            .map((rule) => (rule.email !== null ? OWN : admits(rule))),
        ),
      ]),
      where: `Counts in ${list.format(datasets.map(sentence))}.`,
    })),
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
