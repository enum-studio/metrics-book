import { type PlanExpressionOperand, PlanKind } from "@cerbos/core";
import { HTTP } from "@cerbos/http";
import {
  type DecisionMemo,
  createSharedDecisions,
  decisionMemo,
  SHARED_MAX_AGE_MS,
  MAX_AGE_MS,
} from "./decision-scope.js";
import { accessAttributes } from "./labels.js";
import { EVERYONE, type Principal } from "./principal.js";

/** What a policy condition reads: any JSON, so a policy meets a malformed value as it would in AML. */
export type AttributeValue =
  | string
  | number
  | boolean
  | null
  | AttributeValue[]
  | { [key: string]: AttributeValue };

/** Something Cerbos decides on: a kind the policies name, and its attributes. */
export type AccessResource = {
  kind:
    | "team_alert"
    | "dataset"
    | "report"
    | "page"
    | "ops"
    | "admin"
    | "sync"
    | "record_type"
    | "metric"
    | "action"
    | "policy_tag"
    | "secret"
    | "app"
    | "app_permission"
    | "app_service";
  id: string;
  /** The version of the policy that decides; Cerbos takes `default` without one. */
  policyVersion?: string;
  attr: Record<string, AttributeValue>;
};

/**
 * One question whole, for a caller that puts it together itself
 * (action-question.ts): Cerbos is sent exactly this.
 */
export type Question = {
  principal: {
    id: string;
    roles: string[];
    attr: Record<string, AttributeValue>;
  };
  resource: AccessResource;
  action: string;
};

/** Cerbos could not decide: unreachable, erroring, or an answer that does not name the action. */
export class AuthorizerUnavailable extends Error {
  constructor(options?: { cause: unknown }) {
    super("Cerbos could not decide", options);
    this.name = "AuthorizerUnavailable";
  }
}

/** A batch named one kind and id twice: a bug in the caller, not a Cerbos failure. */
export class DuplicateResource extends Error {
  constructor() {
    super("authorize takes each kind and id once in a batch");
    this.name = "DuplicateResource";
  }
}

export interface Authorizer {
  /**
   * Whether a shared policy file may read the clock, so that what Cerbos says of
   * an action without a policy of its own may be another answer a moment later.
   */
  sharedReadsMore?: boolean;
  hasAdminPermission: (
    principal: Principal,
    actions: readonly string[],
  ) => Promise<boolean>;
  /**
   * Whether principal may do action (any when several are given) to each resource, in the order given.
   * Fails closed: anything but a clear answer throws AuthorizerUnavailable,
   * which the service turns into a 503 and never into an allow.
   */
  authorize(
    principal: Principal,
    action: string | Partial<Record<AccessResource["kind"], readonly string[]>>,
    resources: AccessResource[],
    /** Internal sync lane: one active decision, no queue and a 1,000 ms cap. */
    options?: { signal: AbortSignal },
  ): Promise<boolean[]>;
  /**
   * Whether principal may do action to one resource, and the outputs of the
   * rules that decided it, for a caller that audits what an allow rested on.
   * An authorizer without it gives no basis, so such a caller refuses.
   */
  decide?: (
    principal: Principal,
    action: string,
    resource: AccessResource,
  ) => Promise<Decision>;
  /**
   * Asks a whole question, always of Cerbos itself and never of a kept answer.
   * Without it a caller has no answer, so it refuses.
   */
  ask?: (question: Question) => Promise<Decision>;
  /**
   * What is left to decide of a question with values left out: an attribute it
   * does not carry is open, not missing. Never a decision, since `ask` is made
   * with the real values. Asked of Cerbos itself each time.
   */
  plan?: (question: Question) => Promise<Plan>;
}

/** Whatever the open values are, yes or no, or the condition they must meet. */
export type Plan = (
  | { kind: "allowed" }
  | { kind: "denied" }
  | { kind: "conditional"; condition: PlanExpressionOperand }
) & {
  /** The policy reads more than the question, so a moment later it may differ. */
  readsMore?: true;
};

/**
 * Whether the action is for every signed-in person and this caller is none. The
 * shared policy says so too, but a project edits that file, so a service account,
 * a visitor and a channel are refused here before Cerbos is asked anything.
 */
const closedTo = (
  kind: AttributeValue | undefined,
  resource: AccessResource,
): boolean =>
  resource.kind === "action" &&
  resource.attr.roles === EVERYONE &&
  kind !== "person";

/** One decision and the values its activated rules output for the action. */
export type Decision = {
  allowed: boolean;
  outputs: unknown[];
  /** The rule each output is of, as Cerbos names it: `<policy>#<rule>`. */
  sources?: string[];
};

/** A decision is one local round trip; a Cerbos that takes longer is as good as down. */
const DECISION_TIMEOUT_MS = 2000;
const SYNC_DECISION_TIMEOUT_MS = 1000;
const MAX_IN_FLIGHT = 8;
const MAX_QUEUED = 512;
const MAX_WAIT_MS = 10_000;
/** Cerbos refuses a check with more resources (requestLimits.maxResourcesPerRequest). */
const CHECK_MAX_RESOURCES = 50;

/**
 * A check exactly as Cerbos receives it, copied when it is asked: a caller
 * that changes its principal or resource later, or while the check waits for
 * a slot, changes neither what Cerbos decides nor the memo's key for it.
 */
type CerbosCheck = {
  principal: {
    id: string;
    roles: string[];
    attr: Record<string, AttributeValue>;
  };
  resources: {
    resource: AccessResource;
    actions: string[];
  }[];
};

/** The principal as every check sends it to Cerbos. */
export function cerbosPrincipal(
  principal: Principal,
): CerbosCheck["principal"] {
  return structuredClone({
    id: principal.id,
    roles: principal.roles,
    attr: {
      ...principal.attributes,
      principal_kind: principal.kind,
    },
  });
}

/**
 * A resource as every check sends it: its kind, id, attributes and the
 * version of the policy that decides it.
 * Labels organize and never decide access: no label: tag reaches Cerbos,
 * whichever service built the resource.
 */
function cerbosResource(
  resource: AccessResource,
): CerbosCheck["resources"][number]["resource"] {
  return structuredClone({
    kind: resource.kind,
    id: resource.id,
    ...(resource.policyVersion !== undefined && {
      policyVersion: resource.policyVersion,
    }),
    attr: accessAttributes(resource.attr),
  });
}

/** One check of resources, each with its actions, as Cerbos receives it. */
function cerbosCheck(
  principal: Principal,
  asked: { resource: AccessResource; actions: readonly string[] }[],
): CerbosCheck {
  return {
    principal: cerbosPrincipal(principal),
    resources: asked.map(({ resource, actions }) => ({
      resource: cerbosResource(resource),
      actions: [...actions],
    })),
  };
}

export type AuthorizerOptions = {
  /**
   * How long a decision may be taken from an earlier request: milliseconds,
   * 0 for never. A decision is kept only while Cerbos's answer to the exact
   * same question could not have changed (decision-scope.ts).
   */
  sharedMaxAgeMs?: number;
  /**
   * Whether the action's policy of this name reads more than the question, such
   * as the clock (policy-reads.ts). Its plans say so, since Cerbos does not.
   * Without a name: whether the files every action shares do.
   */
  readsMore?: (policy?: string) => boolean;
};

export function createAuthorizer(
  cerbosUrl: URL,
  options: AuthorizerOptions = {},
): Authorizer {
  const cerbos = new HTTP(cerbosUrl.origin);
  const shared = createSharedDecisions(
    options.sharedMaxAgeMs ?? SHARED_MAX_AGE_MS,
  );
  let active = 0;
  let syncActive = false;
  const waiting = new Set<() => void>();
  async function limited<T>(
    work: () => Promise<T>,
    syncSignal?: AbortSignal,
  ): Promise<T> {
    // Export work has one reserved slot and cannot join the interactive queue.
    if (syncSignal) {
      if (syncActive || syncSignal.aborted) throw new AuthorizerUnavailable();
      syncActive = true;
      try {
        return await work();
      } finally {
        syncActive = false;
      }
    }
    let waitUntil = Infinity;
    if (active < MAX_IN_FLIGHT) active++;
    else {
      if (waiting.size >= MAX_QUEUED) throw new AuthorizerUnavailable();
      waitUntil = performance.now() + MAX_WAIT_MS;
      await new Promise<void>((resolve, reject) => {
        const admit = () => {
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          waiting.delete(admit);
          reject(new AuthorizerUnavailable());
        }, MAX_WAIT_MS);
        waiting.add(admit);
      });
    }
    try {
      if (performance.now() >= waitUntil) throw new AuthorizerUnavailable();
      return await work();
    } finally {
      const next = waiting.values().next().value;
      if (next === undefined) active--;
      else {
        waiting.delete(next);
        next();
      }
    }
  }
  /**
   * One checkResources round trip. Cerbos answers in the order asked: take
   * each answer by position, and only when it names the resource asked about.
   */
  async function check(request: CerbosCheck, syncSignal?: AbortSignal) {
    const asked = request.resources;
    const response = await limited(
      () =>
        cerbos
          .checkResources(request, {
            signal: syncSignal ?? AbortSignal.timeout(DECISION_TIMEOUT_MS),
          })
          .catch((cause: unknown) => {
            // A Cerbos that could not answer may be one that just restarted
            // with other policies: nothing kept from before it is trusted.
            shared.clear();
            throw new AuthorizerUnavailable({ cause });
          }),
      syncSignal,
    );
    if (syncSignal?.aborted) throw new AuthorizerUnavailable();
    // An answer that does not match what was asked is as untrusted as none.
    if (response.results.length !== asked.length) {
      shared.clear();
      throw new AuthorizerUnavailable();
    }
    return asked.map(({ resource }, index) => {
      const result = response.results[index];
      if (
        result?.resource.kind !== resource.kind ||
        result.resource.id !== resource.id
      ) {
        shared.clear();
        throw new AuthorizerUnavailable();
      }
      return result;
    });
  }
  /**
   * The questions a request asked in this turn of the event loop and has not
   * sent yet, by the principal that asked them. They go to Cerbos together
   * once the turn ends, so asks a request starts at once (a page read's
   * page, datasets, actions and record types) share one round trip.
   */
  const unsent = new WeakMap<DecisionMemo, Map<string, Unsent>>();
  type Asked = {
    resource: CerbosCheck["resources"][number]["resource"];
    /** Each action asked, with where its answer goes. */
    actions: Map<
      string,
      { resolve: (allowed: boolean) => void; reject: (cause: unknown) => void }
    >;
  };
  type Unsent = {
    principal: CerbosCheck["principal"];
    /** By resource kind, id, policy version and attributes. */
    resources: Map<string, Asked>;
  };
  /** Sends a request's unsent questions: one check per principal, split only where Cerbos needs it. */
  function send(memo: DecisionMemo) {
    const asking = unsent.get(memo);
    unsent.delete(memo);
    try {
      sendEach(asking);
    } catch (cause) {
      // Whatever went wrong, no question is left waiting: each is refused.
      for (const { resources } of asking?.values() ?? [])
        for (const { actions } of resources.values())
          for (const answer of actions.values())
            answer.reject(new AuthorizerUnavailable({ cause }));
    }
  }
  function sendEach(asking: Map<string, Unsent> | undefined) {
    for (const { principal, resources } of asking?.values() ?? []) {
      // Cerbos takes at most CHECK_MAX_RESOURCES resources in one check, and
      // answers by kind and id, so one kind and id asked with two sets of
      // attributes goes in two checks.
      const checks: Asked[][] = [];
      for (const each of resources.values()) {
        const id = `${each.resource.kind}\0${each.resource.id}`;
        const into = checks.find(
          (batch) =>
            batch.length < CHECK_MAX_RESOURCES &&
            !batch.some(
              (other) => `${other.resource.kind}\0${other.resource.id}` === id,
            ),
        );
        if (into) into.push(each);
        else checks.push([each]);
      }
      for (const batch of checks) {
        check({
          principal,
          resources: batch.map(({ resource, actions }) => ({
            resource,
            actions: [...actions.keys()],
          })),
        }).then(
          (results) => {
            batch.forEach(({ actions }, position) => {
              for (const [action, answer] of actions) {
                let decision: boolean | undefined;
                try {
                  decision = results[position]?.isAllowed(action);
                } catch {
                  decision = undefined;
                }
                // An answer that does not name the action decides nothing.
                if (decision === undefined) {
                  shared.clear();
                  answer.reject(new AuthorizerUnavailable());
                } else answer.resolve(decision);
              }
            });
          },
          (cause: unknown) => {
            for (const { actions } of batch)
              for (const answer of actions.values()) answer.reject(cause);
          },
        );
      }
    }
  }
  /**
   * authorize inside a request's decision scope (decision-scope.ts): each
   * question this request already asked takes its answer, the rest go to
   * Cerbos with the other questions the request asks in this turn of the
   * event loop, and each answer is kept while it is fresh. Answers are the
   * same booleans a check gives: any allowed action allows.
   */
  async function remembered(
    memo: DecisionMemo,
    principal: Principal,
    resources: AccessResource[],
    actionsFor: (resource: AccessResource) => readonly string[],
  ): Promise<boolean[]> {
    const now = performance.now();
    // The key is built from the copy the check sends, so it names exactly
    // what Cerbos decided. The principal is written once, as a prefix.
    const sent = cerbosPrincipal(principal);
    const prefix = JSON.stringify(sent);
    const decided = await Promise.all(
      resources.map((original) => {
        const resource = cerbosResource(original);
        const asked = JSON.stringify([
          resource.kind,
          resource.id,
          resource.policyVersion ?? null,
          resource.attr,
        ]);
        return Promise.all(
          actionsFor(original).map((action) => {
            const key = `${prefix}\0${asked}\0${JSON.stringify(action)}`;
            const kept = memo.get(key);
            if (kept !== undefined && now - kept.at < MAX_AGE_MS)
              return kept.allowed;
            // An answer an earlier request got for this exact question, while
            // it is fresh. It keeps the age it had when it was asked.
            const earlier = shared.get(key, now);
            if (earlier !== undefined) {
              const answer = {
                at: earlier.at,
                allowed: Promise.resolve(earlier.allowed),
              };
              memo.set(key, answer);
              return answer.allowed;
            }
            let asking = unsent.get(memo);
            if (asking === undefined) {
              asking = new Map();
              unsent.set(memo, asking);
              setImmediate(send, memo);
            }
            let mine = asking.get(prefix);
            if (mine === undefined) {
              mine = { principal: sent, resources: new Map() };
              asking.set(prefix, mine);
            }
            let entry = mine.resources.get(asked);
            if (entry === undefined) {
              entry = { resource, actions: new Map() };
              mine.resources.set(asked, entry);
            }
            const target = entry;
            const allowed = new Promise<boolean>((resolve, reject) => {
              target.actions.set(action, { resolve, reject });
            });
            const generation = shared.generation;
            const answer = { at: now, allowed };
            memo.set(key, answer);
            // A failed check is not an answer: the next question asks again.
            // An answer is offered to later requests as of when it was asked.
            allowed.then(
              (decision) => {
                shared.keep(key, decision, now, performance.now(), generation);
              },
              () => {
                if (memo.get(key) === answer) memo.delete(key);
              },
            );
            return allowed;
          }),
        );
      }),
    );
    return decided.map((decisions) => decisions.some((each) => each));
  }
  /** One question asked of Cerbos now, with what its rules output. */
  async function decided({
    principal,
    resource,
    action,
  }: Question): Promise<Decision> {
    // No policy can allow a principal without a role, and Cerbos refuses one.
    if (
      principal.roles.length === 0 ||
      closedTo(principal.attr.principal_kind, resource)
    )
      return { allowed: false, outputs: [] };
    const [result] = await check({
      principal: structuredClone(principal),
      resources: [{ resource: cerbosResource(resource), actions: [action] }],
    });
    const allowed = result?.isAllowed(action);
    if (allowed === undefined) throw new AuthorizerUnavailable();
    // An output whose expression failed says nothing about the allow.
    const outputs = (result?.outputs ?? []).filter(
      (each) => each.action === action && each.error === undefined,
    );
    return {
      allowed,
      outputs: outputs.map((each) => each.value),
      sources: outputs.map((each) => each.source),
    };
  }
  /** One planResources round trip. */
  async function planned(
    request: Extract<
      Parameters<typeof cerbos.planResources>[0],
      { actions: string[] }
    >,
  ) {
    const plan = await limited(() =>
      cerbos
        .planResources(request, {
          signal: AbortSignal.timeout(DECISION_TIMEOUT_MS),
        })
        .catch((cause: unknown) => {
          shared.clear();
          throw new AuthorizerUnavailable({ cause });
        }),
    );
    if (plan.validationErrors.length > 0) {
      shared.clear();
      throw new AuthorizerUnavailable();
    }
    return plan;
  }
  const authorizer: Authorizer = {
    sharedReadsMore: options.readsMore?.() === true,
    async hasAdminPermission(principal, actions) {
      if (!principal.roles.length) return false;
      const plans = await Promise.all(
        actions.map((action) =>
          planned({
            principal: {
              id: principal.id,
              roles: principal.roles,
              attr: {
                ...principal.attributes,
                principal_kind: principal.kind,
              },
            },
            resource: { kind: "admin" },
            actions: [action],
          }),
        ),
      );
      // Conditional resource grants also make the person an admin target.
      return plans.some((plan) => plan.kind !== PlanKind.ALWAYS_DENIED);
    },
    decide: (principal, action, resource) =>
      decided({ principal: cerbosPrincipal(principal), resource, action }),
    ask: decided,
    async plan({ principal, resource, action }) {
      // As in `ask`: no policy can allow a principal without a role.
      if (
        principal.roles.length === 0 ||
        closedTo(principal.attr.principal_kind, resource)
      )
        return { kind: "denied" };
      const { kind, policyVersion, attr } = cerbosResource(resource);
      const plan = await planned({
        principal: structuredClone(principal),
        resource: {
          kind,
          attr,
          ...(policyVersion !== undefined && { policyVersion }),
        },
        actions: [action],
      });
      const beyond =
        kind === "action" &&
        policyVersion !== undefined &&
        options.readsMore?.(policyVersion) === true
          ? { readsMore: true as const }
          : {};
      if (plan.kind === PlanKind.CONDITIONAL)
        return { kind: "conditional", condition: plan.condition, ...beyond };
      return {
        ...beyond,
        kind: plan.kind === PlanKind.ALWAYS_ALLOWED ? "allowed" : "denied",
      };
    },
    async authorize(principal, action, resources, options) {
      const syncSignal = options
        ? AbortSignal.any([
            options.signal,
            AbortSignal.timeout(SYNC_DECISION_TIMEOUT_MS),
          ])
        : undefined;
      const actionsFor = (resource: AccessResource): readonly string[] => {
        const actions =
          typeof action === "string" ? [action] : action[resource.kind];
        if (actions === undefined || actions.length === 0)
          throw new Error("authorize needs actions for every resource kind");
        return actions;
      };
      if (resources.length === 0) return [];
      // Cerbos answers by kind and id, so a repeat would make two questions one
      // answer. Asking twice is a bug in the caller, not something to settle.
      const asked = new Set(
        resources.map((each) => `${each.kind}\0${each.id}`),
      );
      if (asked.size !== resources.length) throw new DuplicateResource();
      // Cerbos refuses a principal with no role. No policy can allow one: every
      // rule names a role, and the derived roles need one too.
      if (principal.roles.length === 0) return resources.map(() => false);
      const open = resources.filter(
        (resource) => !closedTo(principal.kind, resource),
      );
      if (open.length < resources.length) {
        const answers = await authorizer.authorize(
          principal,
          action,
          open,
          options,
        );
        return resources.map(
          (resource) => answers[open.indexOf(resource)] ?? false,
        );
      }
      // The sync lane keeps its one reserved slot and deadline: no memo.
      const memo = syncSignal ? undefined : decisionMemo();
      if (memo !== undefined)
        return remembered(memo, principal, resources, actionsFor);
      const results = await check(
        cerbosCheck(
          principal,
          resources.map((resource) => ({
            resource,
            actions: actionsFor(resource),
          })),
        ),
        syncSignal,
      );
      return resources.map((resource, index) => {
        const result = results[index];
        if (result === undefined) throw new AuthorizerUnavailable();
        const decisions = actionsFor(resource).map((name) =>
          result.isAllowed(name),
        );
        if (decisions.some((decision) => decision === undefined))
          throw new AuthorizerUnavailable();
        return decisions.some((decision) => decision === true);
      });
    },
  };
  return authorizer;
}
