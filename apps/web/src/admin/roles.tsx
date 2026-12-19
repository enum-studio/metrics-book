import { useQuery } from "@tanstack/react-query";
import { ChevronRight } from "lucide-react";
import { type ReactNode, useRef, useState } from "react";
import { sentence } from "../shell/text";
import { accessRolesQuery, type AccessRoles } from "./access";
import { BUTTON, INPUT, Refused } from "./ui";

const list = new Intl.ListFormat("en-GB");
export const named = (names: readonly string[], most = 3) =>
  list.format(
    names.length <= most
      ? names
      : [...names.slice(0, most), `${String(names.length - most)} more`],
  );

type Role = AccessRoles["roles"][number];
/** A metric folder as its parents lead to it: sales.orders is Sales › Orders. */
export const folderWords = (folder: string) =>
  folder.split(".").map(sentence).join(" › ");
/**
 * A folder's targets are what the policies let someone set. The write also
 * refuses a metric whose value they cannot see, which no list here knows.
 */
export const TARGETS_LIMIT = "except for metrics whose values they cannot see";
export const OPS = {
  read: "sees runs and system health",
  queue: "starts runs",
  rollback: "rolls builds back",
  discard: "discards deliveries",
} as const;
export const ADMIN = {
  manage_access: "decides who has access",
  impersonate: "impersonates other people",
  manage_credentials: "makes keys for service accounts",
  revoke_connection: "disconnects apps",
  read_access: "reads who has access",
  read_audit: "reads the audit log",
  test_alerts: "tests alert rules",
} as const;
export const asSentence = (parts: readonly string[]) => {
  const text = list.format(parts);
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;
};

const datasetsWord = (n: number) => (n === 1 ? "dataset" : "datasets");
export const count = (n: number, kind: string) =>
  `${String(n)} ${kind} ${datasetsWord(n)}`;

type DomainCounts = AccessRoles["restricted_domain_datasets"];
/** A domain's count: none where the answer does not name it. */
export const inDomain = (counts: DomainCounts, domain: string) =>
  Object.hasOwn(counts, domain) ? (counts[domain] ?? 0) : 0;
/** A domain that opens in part, such as 1 of 3 datasets in Finance. */
export const partOfDomain = (n: number, total: number, domain: string) =>
  `${String(n)} of ${String(total)} ${datasetsWord(total)} in ${sentence(domain)}`;

function dataOf(role: Role, project: AccessRoles) {
  if (role.datasets === 0) return false;
  if (role.datasets === project.datasets) return "Reads all data.";
  const open = role.datasets - role.restricted_datasets;
  const everyOpen = open === project.datasets - project.restricted_datasets;
  const domains = role.restricted_domains.map((domain) => ({
    domain,
    opens: inDomain(role.restricted_domain_datasets, domain),
    of: inDomain(project.restricted_domain_datasets, domain),
  }));
  const full = domains.filter(({ opens, of }) => opens === of);
  // A dataset that declares no domain is restricted, and has no name here.
  const unnamed =
    role.restricted_datasets -
    domains.reduce((sum, { opens }) => sum + opens, 0);
  return `Reads ${list.format([
    ...(open > 0 ? [everyOpen ? "all open data" : count(open, "open")] : []),
    ...(full.length > 0
      ? [`${named(full.map(({ domain }) => sentence(domain)))} data`]
      : []),
    ...domains
      .filter(({ opens, of }) => opens !== of)
      .map(({ domain, opens, of }) => partOfDomain(opens, of, domain)),
    ...(unnamed > 0 ? [count(unnamed, "restricted")] : []),
  ])}.`;
}

/**
 * What a role opens by itself, in a sentence or two. What every role opens,
 * such as a page for everyone, says nothing about this one and is left out.
 */
export function meaningOf(
  role: Role,
  project: AccessRoles,
): string | undefined {
  const everything =
    role.datasets > 0 &&
    role.datasets === project.datasets &&
    Object.keys(ADMIN).length === role.admin_actions.length &&
    Object.keys(OPS).length === role.ops_actions.length;
  if (everything)
    return "Decides who has access, sees everything and can impersonate other people.";
  const own = (kind: "pages" | "reports" | "actions" | "record_types") =>
    role[kind].filter(
      (name) => !project.roles.every((each) => each[kind].includes(name)),
    );
  const opens = [...own("pages"), ...own("reports")];
  // Setting targets says more than the name of the action behind it.
  const runs =
    role.target_folders.length > 0 ? [] : own("actions").map(sentence);
  const writes = own("record_types").map(sentence);
  const said = [
    role.admin_actions.length > 0 &&
      asSentence(role.admin_actions.map((action) => ADMIN[action])),
    dataOf(role, project),
    opens.length > 0 && `Opens ${named(opens)}.`,
    role.ops_actions.length > 0 &&
      asSentence(role.ops_actions.map((action) => OPS[action])),
    runs.length > 0 && `Runs ${named(runs)}.`,
    writes.length > 0 && `Writes ${named(writes)}.`,
    role.target_folders.length > 0 &&
      `Sets targets for ${named(role.target_folders.map(folderWords))}, ${TARGETS_LIMIT}.`,
    role.secrets && "Opens Secrets.",
    role.policy_tags.length > 0 &&
      `Sees hidden values tagged ${named(role.policy_tags.map(sentence))}.`,
  ].filter((part) => part !== false);
  if (said.length > 0) return said.join(" ");
  // A team opens nothing by itself. Any other role may still be one a policy of
  // the project asks for, which this answer cannot know.
  return role.team
    ? undefined
    : "No data, page or action names it. A policy may.";
}

/** Every role of the project: its name, whether it is a team, what it opens. */
export function useRoles() {
  const { data } = useQuery(accessRolesQuery);
  const find = (name: string) => data?.roles.find(({ role }) => role === name);
  return {
    /** A team goes by the name its home and the sidebar give it. */
    nameOf: (name: string) => find(name)?.heading ?? sentence(name),
    find,
    isTeam: (name: string) => find(name)?.team === true,
    /** How many datasets each restricted domain has. */
    domainDatasets: data?.restricted_domain_datasets ?? {},
    hasTeams: data?.roles.some(({ team }) => team) === true,
    meaning: (name: string) => {
      const role = find(name);
      return data === undefined || role === undefined
        ? undefined
        : meaningOf(role, data);
    },
  };
}

/** A filter earns its place once the list no longer fits at a glance. */
const FILTER_FROM = 9;

/** `<team>_budget_owner` sets a team's targets: one role a team or folder. */
const isBudgetOwner = (role: string) => role.endsWith("_budget_owner");

/** Roles to tick under one heading, each with what it opens. */
function Choices({
  legend,
  find: findLabel,
  names,
  folded,
  chosen,
  onChange,
  children,
}: {
  legend: string;
  /** What the search field is called, once the list is long enough for one. */
  find: string;
  names: readonly string[];
  /** Many alike roles, kept in one group that the search opens. */
  folded?: { label: string; names: readonly string[] } | undefined;
  chosen: readonly string[];
  onChange: (roles: string[]) => void;
  children?: ReactNode;
}) {
  const { nameOf, meaning } = useRoles();
  const [find, setFind] = useState("");
  const matches = (name: string) =>
    `${name} ${nameOf(name)}`.toLowerCase().includes(find.toLowerCase());
  // What is ticked stays in sight: it is what will be saved.
  const inSight = (name: string) => chosen.includes(name) || matches(name);
  const inside = folded?.names ?? [];
  const ticked = inside.filter((name) => chosen.includes(name)).length;
  const [opened, setOpened] = useState(ticked > 0);
  // A search opens the group. Closing it then holds until the search changes.
  const [closed, setClosed] = useState(false);
  const choice = (name: string) => {
    const text = meaning(name);
    return (
      <label
        key={name}
        className="flex min-h-(--tap) cursor-pointer items-start gap-3 py-1"
      >
        <input
          type="checkbox"
          className="mt-0.5 size-4 shrink-0 accent-accent"
          checked={chosen.includes(name)}
          onChange={(event) => {
            onChange(
              event.target.checked
                ? [...chosen, name]
                : chosen.filter((role) => role !== name),
            );
          }}
        />
        <span className="min-w-0 [overflow-wrap:anywhere]" title={name}>
          <span className="block font-medium text-ink">{nameOf(name)}</span>
          {text !== undefined && (
            <span className="block text-meta text-ink-secondary">{text}</span>
          )}
        </span>
      </label>
    );
  };
  const all = [...names, ...inside];
  return (
    <fieldset className="flex min-w-0 flex-col gap-2">
      <legend className="look-label mb-1 text-label text-ink-secondary">
        {legend}
      </legend>
      {all.length >= FILTER_FROM && (
        <input
          type="search"
          className={INPUT}
          aria-label={findLabel}
          placeholder={findLabel}
          value={find}
          onChange={(event) => {
            setFind(event.target.value);
            setClosed(false);
          }}
          onKeyDown={(event) => {
            // Enter ends the search; it does not send the form around it.
            if (event.key === "Enter") event.preventDefault();
          }}
        />
      )}
      {names.filter(inSight).map(choice)}
      {folded !== undefined && inside.some(inSight) && (
        <details
          className="group"
          open={find === "" ? opened : !closed}
          onToggle={(event) => {
            const { open } = event.currentTarget;
            if (find === "") setOpened(open);
            else setClosed(!open);
          }}
        >
          <summary className="flex min-h-(--tap) cursor-pointer list-none items-center gap-2 text-ink [&::-webkit-details-marker]:hidden">
            <ChevronRight
              size={14}
              aria-hidden="true"
              className="shrink-0 text-ink-muted group-open:rotate-90"
            />
            <span className="font-medium">{folded.label}</span>
            <span className="text-meta text-ink-secondary">
              {inside.length} {inside.length === 1 ? "role" : "roles"}
              {ticked > 0 && `, ${String(ticked)} ticked`}
            </span>
          </summary>
          <div className="flex flex-col gap-2 ps-4">
            {inside.filter(inSight).map(choice)}
          </div>
        </details>
      )}
      {all.length > 0 && !all.some(matches) && (
        <p className="text-ink-secondary">Nothing matches.</p>
      )}
      {children}
    </fieldset>
  );
}

/**
 * Team and Access apart: a team decides what comes first, an access role what
 * opens. Both are roles to the api. The teams are the ones the project
 * declares; an access role somebody holds is listed too, and one only a
 * policy names can be typed: the api decides what is valid, not this list.
 */
export function RolePicker({
  chosen,
  held,
  onChange,
}: {
  chosen: readonly string[];
  /** Roles in use, so they are offered even where the project's list is missing. */
  held: readonly string[];
  onChange: (roles: string[]) => void;
}) {
  const roles = useQuery(accessRolesQuery);
  const { isTeam } = useRoles();
  const [typed, setTyped] = useState<string | null>(null);
  const [added, setAdded] = useState<readonly string[]>(chosen);
  const other = useRef<HTMLButtonElement>(null);
  const names = [
    ...new Set([
      ...(roles.data?.roles.map(({ role }) => role) ?? []),
      ...[...held].sort(),
      ...added,
    ]),
  ];
  const teams = names.filter(isTeam);
  const access = names.filter((name) => !isTeam(name));
  const budgetOwners = access.filter(isBudgetOwner);
  const add = () => {
    const role = (typed ?? "").trim();
    if (role !== "") {
      setAdded([...added, role]);
      onChange([...new Set([...chosen, role])]);
    }
    setTyped(null);
    // The focus goes on from where it was.
    requestAnimationFrame(() => other.current?.focus());
  };
  return (
    <>
      {teams.length > 0 && (
        <Choices
          legend="Team"
          find="Find a team"
          names={teams}
          chosen={chosen}
          onChange={onChange}
        />
      )}
      <Choices
        legend="Access"
        find="Find an access role"
        names={access.filter((name) => !isBudgetOwner(name))}
        folded={
          budgetOwners.length > 0
            ? { label: "Budget owners", names: budgetOwners }
            : undefined
        }
        chosen={chosen}
        onChange={onChange}
      >
        {roles.isPending && (
          <p role="status" className="text-ink-secondary">
            Reading what each role opens.
          </p>
        )}
        <Refused error={roles.error} />
        {roles.data?.truncated === true && (
          <p className="text-meta text-ink-secondary">
            Only the first {roles.data.roles.length} roles say what they open.
          </p>
        )}
        {typed === null ? (
          <button
            ref={other}
            type="button"
            className="link self-start text-meta"
            onClick={() => {
              setTyped("");
            }}
          >
            Use a role that is not listed
          </button>
        ) : (
          <span className="flex gap-2">
            <input
              className={INPUT}
              aria-label="Role name"
              placeholder="Role name"
              autoComplete="off"
              autoFocus
              value={typed}
              onChange={(event) => {
                setTyped(event.target.value);
                // A name left here would not be given, so the form waits.
                event.target.setCustomValidity(
                  event.target.value.trim() === ""
                    ? ""
                    : "Press Add role first, or clear this.",
                );
              }}
              onKeyDown={(event) => {
                // Enter adds the role; it does not send the form around it.
                if (event.key !== "Enter") return;
                event.preventDefault();
                add();
              }}
            />
            <button type="button" className={BUTTON} onClick={add}>
              Add role
            </button>
          </span>
        )}
      </Choices>
    </>
  );
}
