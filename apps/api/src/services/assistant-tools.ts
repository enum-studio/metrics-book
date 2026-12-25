import { sentence } from "@metrics-book/charts";
import { HOLDS, onlyForPeople } from "../access/action-runs.js";
import type { AccessResource, Authorizer } from "../access/authorize.js";
import type {
  CatalogAction,
  PageCatalog,
  ProjectApp,
} from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import type { ActionDecision } from "./action-decision.js";
import { serviceName } from "./action-words.js";
import { alone } from "./assistant-alerts.js";
import { resourcesOf, servedApps } from "./apps.js";
import { unavailable } from "./service-error.js";
import { mayRunEach } from "./visibility.js";

/*
 * The tools a project gives to a person's assistant
 * (docs/specs/2026-12-23-what-an-assistant-may-do.md, M2). A tool is an action or a
 * read of an app whose file names a level. Four answers must all be yes, at every list
 * and at every call: the person's own rights, the file's level, the company's ceiling
 * (access/policies/assistant.yaml) and what the person chose for this connection.
 * `mb check` holds the files to the same names (project/assistant_tools.py).
 */

export type AssistantLevel = "look" | "ask";
/** Which of the four said no. */
export type Refuser = "person" | "file" | "ceiling" | "choice";

/** What a person switches on for an action that writes our own records. */
export const RECORDS = "@records";
/** What a tool calls the key of the row its action starts from, beside its fields. */
export const ROW_KEY = "entity_key";
/** What clients take as the name of a tool. */
const MOST_CHARACTERS = 64;

type Read = NonNullable<ProjectApp["reads"]>[string];
export type AssistantTool = {
  name: string;
  /** What its file gives an assistant; null where it says nothing that can be served. */
  level: AssistantLevel | null;
  /** The app, each service it calls or our records: every one has to be switched on. */
  switches: readonly string[];
  /** Its name in plain words, and that of what it is in. */
  label: string;
  about: string;
  description: string;
} & (
  | { kind: "action"; action: CatalogAction }
  | { kind: "read"; app: ProjectApp; read: string; declared: Read }
);

type Declared = Pick<
  PageCatalog,
  "actions" | "connections" | "record_types" | "apps" | "shell"
>;

/**
 * The level the file gives, where it fits what the action does. `mb check` refuses the
 * rest, and a project that skipped it gets no tool here.
 */
function levelOf(action: CatalogAction): AssistantLevel | null {
  if (action.does !== "read") return action.assistants === "ask" ? "ask" : null;
  // Nobody is there to confirm what an assistant looks up.
  return action.assistants === "look" &&
    action.confirm !== true &&
    action.fields.every(({ name }) => name !== ROW_KEY) &&
    action.from_row === undefined
    ? "look"
    : null;
}

/** One action as a tool, by the name it has or would have. */
export function toolOf(
  { connections }: Pick<Declared, "connections">,
  action: CatalogAction,
): AssistantTool & { kind: "action" } {
  const { target } = action;
  const switches =
    "app" in target
      ? [target.app]
      : "records" in target
        ? [RECORDS]
        : "connections" in target
          ? [...target.connections]
          : [target.connection];
  return {
    kind: "action",
    action,
    name: "app" in target ? `${target.app}_${action.name}` : action.name,
    level: levelOf(action),
    switches,
    label: action.label,
    about:
      "app" in target
        ? target.label
        : switches.map((each) => switchLabel(connections, each)).join(", "),
    description: action.summary ?? action.label,
  };
}

/** Every action and every read of an app, by the name its tool has or would have. */
export function assistantTools(pages: Declared): AssistantTool[] {
  const { actions } = pages;
  const found: AssistantTool[] = [
    ...actions.map((action): AssistantTool => toolOf(pages, action)),
    ...servedApps(pages).flatMap((app) =>
      Object.entries(app.reads ?? {}).map(
        ([read, declared]): AssistantTool => ({
          kind: "read",
          app,
          read,
          declared,
          name: `${app.name}_${read}`,
          level: declared.assistants === "look" ? "look" : null,
          switches: [app.name],
          label: declared.label ?? sentence(read),
          about: app.label,
          description: declared.description ?? declared.label ?? sentence(read),
        }),
      ),
    ),
  ];
  const names = found.map(({ name }) => name);
  // Of two tools by one name nobody could say which is called, so neither is served.
  return found.filter(
    ({ name }) =>
      name.length <= MOST_CHARACTERS &&
      names.indexOf(name) === names.lastIndexOf(name),
  );
}

/** Every name a person's choice can be about today: each app, each service and our records. */
export const switchNames = ({
  apps = [],
  connections,
}: Pick<Declared, "apps" | "connections">): string[] => [
  ...apps.map(({ name }) => name),
  ...connections.map(({ name }) => name),
  RECORDS,
];

const switchLabel = (connections: PageCatalog["connections"], name: string) =>
  name === RECORDS ? "Records" : serviceName(connections, name);

/** One thing a person may switch on for an assistant, in the words they read. */
export type Switch = {
  name: string;
  label: string;
  asks: boolean;
  /** It is a service outside, and Look sends it what the assistant types. */
  sends_out?: true;
};

/** Whether a look takes what the assistant types to a service outside, a row's key too. */
const sendsOut = (tool: AssistantTool): boolean =>
  tool.kind === "action" &&
  tool.level === "look" &&
  !("app" in tool.action.target || "records" in tool.action.target) &&
  (tool.action.fields.length > 0 || tool.action.starts_from !== "nothing");

export function createAssistantAccess(deps: {
  authorizer: Authorizer;
  pages: Declared;
  decision: Pick<ActionDecision, "mayRun">;
}) {
  const { authorizer, pages, decision } = deps;
  const tools = assistantTools(pages);
  const labels = new Map([
    ...servedApps(pages).map(({ name, label }) => [name, label] as const),
  ]);
  const labelOf = (name: string) =>
    labels.get(name) ?? switchLabel(pages.connections, name);

  /** May this caller use the tool's action or read at all? The authorizer asks twice for an assistant. */
  async function may(principal: Principal, tool: AssistantTool) {
    if (tool.kind === "action") {
      if (onlyForPeople(principal, tool.action)) return false;
      const { target } = tool.action;
      const type =
        "records" in target
          ? pages.record_types.find(({ name }) => name === target.records)
          : undefined;
      // Which dataset a record on a metric is about is known with the metric alone.
      if (type?.attach !== undefined)
        return (
          (
            await mayRunEach(
              authorizer,
              principal,
              [tool.action],
              pages.actions,
            )
          )[0] === true
        );
      return (
        await decision.mayRun({ principal, action: tool.action, type }, {})
      ).all;
    }
    const { app, declared } = tool;
    // To open the app, and the one permission the read takes.
    const asked = resourcesOf(app)
      .filter(
        ({ kind, id }) =>
          kind === "app" || id === `${app.name}.${declared.permission}`,
      )
      .map((resource): AccessResource => ({
        ...resource,
        asking: { does: "read", level: declared.assistants },
      }));
    const allowed = await authorizer.authorize(
      principal,
      { app: ["open"], ...HOLDS },
      asked,
    );
    return allowed.length > 1 && allowed.every(Boolean);
  }

  /**
   * What each of these tools answers for this assistant, before its person's choice:
   * null for yes, else which said no first. Every tool is asked the same questions,
   * whatever the answer, so what is withheld takes as long as what is not.
   */
  async function verdicts(
    principal: Principal,
    asked: readonly AssistantTool[],
  ): Promise<(Exclude<Refuser, "choice"> | null)[]> {
    const person = alone(principal);
    try {
      return await Promise.all(
        asked.map(async (tool) => {
          const [mine, theirs] = await Promise.all([
            may(person, tool),
            may(principal, tool),
          ]);
          if (!mine) return "person";
          if (tool.level === null) return "file";
          return theirs ? null : "ceiling";
        }),
      );
    } catch (cause) {
      throw unavailable(cause);
    }
  }

  /**
   * Whether this assistant may ask its person for an action, before what they chose for
   * it: who says no first, or null. A connector is held to the action's file. Any other
   * sign-in, such as `mb`, may ask for an action that names no level: it is no tool, and
   * the press is asked for all the same.
   */
  async function mayAsk(
    principal: Principal,
    action: CatalogAction,
  ): Promise<Exclude<Refuser, "choice"> | null> {
    const tool = toolOf(pages, action);
    try {
      const [mine, theirs] = await Promise.all([
        may(alone(principal), tool),
        may(principal, tool),
      ]);
      if (!mine) return "person";
      if (principal.via === "mcp" && tool.level !== "ask") return "file";
      return theirs ? null : "ceiling";
    } catch (cause) {
      throw unavailable(cause);
    }
  }

  return {
    tools,
    labelOf,
    verdicts,
    mayAsk,
    /** What a person switches on for an action, and what it is in. */
    toolOf: (action: CatalogAction) => toolOf(pages, action),
    /**
     * What this person may switch on for this assistant: each app, service or our
     * records where at least one tool would be theirs, and whether one of them asks.
     */
    async switches(principal: Principal): Promise<Switch[]> {
      const served = tools.filter(({ level }) => level !== null);
      const said = await verdicts(principal, served);
      const found = new Map<string, Switch>();
      served.forEach((tool, index) => {
        if (said[index] !== null) return;
        for (const name of tool.switches) {
          const held = found.get(name);
          found.set(name, {
            name,
            label: labelOf(name),
            asks: held?.asks === true || tool.level === "ask",
            ...((held?.sends_out === true || sendsOut(tool)) && {
              sends_out: true,
            }),
          });
        }
      });
      return [...found.values()].sort((a, b) => a.label.localeCompare(b.label));
    },
  };
}
export type AssistantAccess = ReturnType<typeof createAssistantAccess>;
/** What a list of tools and a person's choice are made from. */
export type AssistantOffers = Omit<AssistantAccess, "mayAsk" | "toolOf">;
