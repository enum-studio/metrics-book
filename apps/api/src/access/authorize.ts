import { PlanKind } from "@cerbos/core";
import { HTTP } from "@cerbos/http";
import {
  type DecisionMemo,
  decisionMemo,
  MAX_AGE_MS,
} from "./decision-scope.js";
import { accessAttributes } from "./labels.js";
import type { Principal } from "./principal.js";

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
    | "policy_tag";
  id: string;
  attr: Record<string, AttributeValue>;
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
}

/** One decision and the values its activated rules output for the action. */
export type Decision = { allowed: boolean; outputs: unknown[] };

/** A decision is one local round trip; a Cerbos that takes longer is as good as down. */
const DECISION_TIMEOUT_MS = 2000;
const SYNC_DECISION_TIMEOUT_MS = 1000;
const MAX_IN_FLIGHT = 8;
const MAX_QUEUED = 512;
const MAX_WAIT_MS = 10_000;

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
    resource: Pick<AccessResource, "kind" | "id" | "attr">;
    actions: string[];
  }[];
};

/** The principal as every check sends it to Cerbos. */
function cerbosPrincipal(principal: Principal): CerbosCheck["principal"] {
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
 * A resource as every check sends it: its kind, id and attributes alone.
 * Labels organize and never decide access: no label: tag reaches Cerbos,
 * whichever service built the resource.
 */
function cerbosResource(
  resource: AccessResource,
): CerbosCheck["resources"][number]["resource"] {
  return structuredClone({
    kind: resource.kind,
    id: resource.id,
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

export function createAuthorizer(cerbosUrl: URL): Authorizer {
  const cerbos = new HTTP(cerbosUrl.origin);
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
            throw new AuthorizerUnavailable({ cause });
          }),
      syncSignal,
    );
    if (syncSignal?.aborted) throw new AuthorizerUnavailable();
    if (response.results.length !== asked.length)
      throw new AuthorizerUnavailable();
    return asked.map(({ resource }, index) => {
      const result = response.results[index];
      if (
        result?.resource.kind !== resource.kind ||
        result.resource.id !== resource.id
      )
        throw new AuthorizerUnavailable();
      return result;
    });
  }
  /**
   * authorize inside a request's decision scope (decision-scope.ts): each
   * question this request already asked takes its answer, the rest go to
   * Cerbos in one check, and each answer is kept while it is fresh. Answers
   * are the same booleans the check gives: any allowed action allows.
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
    const asked = resources.map(cerbosResource);
    const prefix = JSON.stringify(sent);
    const answers = asked.map((resource, index) =>
      actionsFor(resources[index] ?? resource).map((action) => {
        const key = `${prefix}\0${JSON.stringify([resource.kind, resource.id, resource.attr, action])}`;
        const kept = memo.get(key);
        return {
          action,
          key,
          kept:
            kept !== undefined && now - kept.at < MAX_AGE_MS
              ? kept.allowed
              : undefined,
        };
      }),
    );
    const missing = asked.flatMap((resource, index) => {
      const actions = (answers[index] ?? [])
        .filter((each) => each.kept === undefined)
        .map((each) => each.action);
      return actions.length ? [{ resource, actions, index }] : [];
    });
    if (missing.length) {
      const results = check({
        principal: sent,
        resources: missing.map(({ resource, actions }) => ({
          resource,
          actions,
        })),
      });
      missing.forEach(({ actions, index }, position) => {
        for (const each of answers[index] ?? []) {
          if (!actions.includes(each.action)) continue;
          const allowed = results.then((answered) => {
            const decision = answered[position]?.isAllowed(each.action);
            if (decision === undefined) throw new AuthorizerUnavailable();
            return decision;
          });
          const entry = { at: now, allowed };
          memo.set(each.key, entry);
          // A failed check is not an answer: the next question asks again.
          allowed.catch(() => {
            if (memo.get(each.key) === entry) memo.delete(each.key);
          });
          each.kept = allowed;
        }
      });
    }
    const decided = await Promise.all(
      answers.map((each) =>
        Promise.all(
          each.map(
            ({ kept }) => kept ?? Promise.reject(new AuthorizerUnavailable()),
          ),
        ),
      ),
    );
    return decided.map((decisions) => decisions.some((each) => each));
  }
  return {
    async hasAdminPermission(principal, actions) {
      if (!principal.roles.length) return false;
      const plans = await Promise.all(
        actions.map((action) =>
          limited(() =>
            cerbos
              .planResources(
                {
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
                },
                { signal: AbortSignal.timeout(DECISION_TIMEOUT_MS) },
              )
              .catch((cause: unknown) => {
                throw new AuthorizerUnavailable({ cause });
              }),
          ),
        ),
      );
      if (plans.some((plan) => plan.validationErrors.length > 0))
        throw new AuthorizerUnavailable();
      // Conditional resource grants also make the person an admin target.
      return plans.some((plan) => plan.kind !== PlanKind.ALWAYS_DENIED);
    },
    async decide(principal, action, resource) {
      if (principal.roles.length === 0) return { allowed: false, outputs: [] };
      const [result] = await check(
        cerbosCheck(principal, [{ resource, actions: [action] }]),
      );
      const allowed = result?.isAllowed(action);
      if (allowed === undefined) throw new AuthorizerUnavailable();
      return {
        allowed,
        // An output whose expression failed says nothing about the allow.
        outputs: (result?.outputs ?? [])
          .filter((each) => each.action === action && each.error === undefined)
          .map((each) => each.value),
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
}
