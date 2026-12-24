import { z } from "zod";
import { Hono } from "hono";
import type { Context } from "hono";
import type { AppEnv } from "../app.js";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import type { Principal } from "../access/principal.js";
import { answer, credentialRefusal, describeAdmin } from "../admin/routes.js";
import {
  actionAnswer,
  actionBody,
  continueBody,
  sendBody,
  singleActionBody,
  type ActionService,
} from "../services/actions.js";
import { actionLimits } from "../services/action-limits-shown.js";
import { sendAnswer } from "../services/action-send.js";
import { sentAnswer, sentQuery } from "../services/action-sent.js";
import { invalidInput, callers } from "./validation.js";
// Who may call these: any credential the resource takes
callers(
  "any",
  "run_action",
  "get_action_limits",
  "get_action_send",
  "continue_action_send",
  "list_action_sends",
);

/**
 * POST /api/v1/actions/:name, the one route that runs a declared action. The
 * service decides, audits, checks the input and writes (services/actions.ts).
 */
// An unconstrained OpenAPI value admits every JSON value. Postgres keeps
// authority over field types; the generated client can submit them unchanged.
const documentedFields = z
  .record(z.string(), z.unknown())
  .meta({ id: "ActionFields" });
const documentedBody = z.union([
  singleActionBody.options[0].extend({ fields: documentedFields }),
  singleActionBody.options[1].extend({ fields: documentedFields }),
  singleActionBody.options[2],
  singleActionBody.options[3].extend({ fields: documentedFields }),
  actionBody.options[4],
  sendBody.extend({ fields: documentedFields }),
]);

export function actionRoutes(
  authenticate: Authenticate,
  resource: Resource,
  service: ActionService,
  crossSite: (c: Context) => Response | null,
  /**
   * The caller as the guest their cookie names, on an open demo with an action that
   * takes guests; anyone else as they came. Only a press, what its dialog asks before
   * one and its status go by it: to every other route here a guest has no credential.
   */
  asGuest: (c: Context<AppEnv>, principal: Principal) => Promise<Principal> = (
    _,
    principal,
  ) => Promise.resolve(principal),
) {
  const routes = new Hono<AppEnv>();
  const refusal = (c: Context<AppEnv>, principal: Principal) =>
    principal.guest === undefined ? credentialRefusal(c, principal) : null;
  routes.post(
    "/actions/:name",
    describeAdmin(
      "run_action",
      {
        summary: "Run a declared action",
        description:
          "Answers 202 when the send is queued; read it with get_action_send. Also 202, with status waiting, where the person has to approve it first; read that with get_request.",
      },
      200,
      async (c: Context<AppEnv, "/actions/:name">) => {
        const principal = await asGuest(c, await authenticate(c, resource));
        return (
          refusal(c, principal) ??
          crossSite(c) ??
          answer(c, async () => {
            const dryRun = c.req.query("dry_run");
            if (dryRun !== undefined && dryRun !== "true" && dryRun !== "false")
              return invalidInput(
                c,
                "dry_run",
                dryRun,
                "true or false",
                "Send dry_run=true, or leave it out.",
              );
            const body: unknown = await c.req.json().catch(() => undefined);
            const result = await service.run(
              principal,
              c.get("requestId"),
              c.req.param("name"),
              body,
              dryRun === "true",
              c.get("arrivedAt"),
            );
            return c.json(
              result,
              ["pending", "waiting"].includes(result.status) ? 202 : 200,
              {
                "cache-control": "no-store",
              },
            );
          })
        );
      },
      {
        response: actionAnswer,
        body: documentedBody,
        accepted: true,
        parameters: [
          {
            in: "path",
            name: "name",
            required: true,
            schema: { type: "string" },
          },
          {
            in: "query",
            name: "dry_run",
            schema: { type: "boolean", default: false },
          },
        ],
        description:
          "Runs a declared action that writes records: Cerbos decides the action and the entity's dataset, audit_event records the decision, the input is checked against the action's fields, then the record is written in the audit row's transaction. Budget period actions also accept {items: [...]} with 1 to 400 exact-decimal items, applying all or none. Each item has its own record decision and audit. Budget values have at most 38 digits across integer and fraction, and duplicate targets are refused with both indexes. Single budget creates and record-id edits also require exact decimal strings. Setting an existing period versions it; an equal value is unchanged. A month set by day needs every one of its days in the same write. replace: true beside items also hides the budgets at another grain that the items cover whole, so a month becomes its days, or days become a month, in one write. backfill: true beside items also fills periods that have already closed and hold no target, under the backfill action of the record type's policy (budget owners and admin by default) and audited as a backfill; a closed period that already has a target stays refused with records.period_closed_has_target. Batch answers carry changes with old, new and version, the replaced budgets and summary counts. A hidden or unknown action answers like a missing one. dry_run=true runs every decision and check and writes only the audit row marking it. A change that is not sent from the person's own browser session, but by mb, an assistant or another client they signed in, does not happen: the answer is 202 with status `waiting` and `request`, whose `link` opens the page where the person approves or declines it. A service account's call and one of a frontend that people use directly happen as asked. A connection action queues one bound, single-use grant and answers 202 with a send_id. It takes press_id, a UUID new for each press: the same press_id with the same values answers with the first send (repeated: true) and queues nothing, so repeat a request whose answer was lost with it; with other values it is refused (actions.press_reused). A create, and a read about something new, takes no entity_key. A value in a field with `within` must be one the caller was given (actions.outside_within). An action with a policy of its own is decided on the values and the row too, and a refusal carries the rule's sentence (actions.refused). Where it has running totals, the rule is asked with each total as it would be with this press, over every door together, and a batch counts as a whole. A send of such an action, or of one with a field of type row or with `within` or `options_from`, is asked about again just before it leaves. A delete is refused until it carries `confirm`, the value the refusal or a dry run gives for exactly these values (actions.unconfirmed). An action on an app's operation with an entity is held to the caller's rows as any action on an entity is, and is refused where the key's column carries a tag that the operation does not unmask or the caller does not see in the clear (actions.key_held). The key of a row picked in a field of type row is held alike, for a connection by the action's own unmask. A choice of a field with options_from is one of the caller's own newest answer of that read with no field typed, for the same row and at most 24 hours old (actions.choice_not_fetched). app_version is the app's version in the shell the press was drawn from: where that is no longer the caller's, nothing is sent (actions.app_changed). A caller that drew no menu leaves it out. An action with from_row sends columns of its row to an outside service. The api reads them itself, at the press, as the caller, and takes none from the request. Where the project's pages name the row, get_action_limits, a dry run and both refusals below give its `name` as the caller sees it, and the digest covers it: an action with confirm: true is refused without it, any action with one from before a rename, and a press of an action that does not ask to confirm runs without one. A key that no row has is `not_in_data: true` with a null `text`, where no row rule is on any dataset of the entity and the action needs nothing of the row (`from_row`, `decide_on: row`): the action goes on with the key, and the digest covers that state. With a rule, or where that cannot be told, a missing row and one that is not the caller's answer alike, as a missing action. A read that failed answers 503, and nothing is sent. Where the row has arrived since, a press with the old digest is 409 actions.row_changed with the name. The press carries row_digest, the digest get_action_limits gives beside the values for that row: without it the answer is 409 actions.row_unconfirmed, and where the api now reads something else 409 actions.row_changed, both with the values and their digest in `row`, and nothing is sent. A dry run gives the same `row`. A repeat of a press with from_row carries the same row_digest: another one, or none, is 409 actions.press_reused. A value with a NUL character cannot be sent and is refused (actions.row_unsendable). A column the caller sees masked, or whose policy tag the action does not unmask, refuses the press and is named (actions.row_held), in `columns` with the label the catalog has for it. A record action ignores press_id: where nobody can tell whether its write was saved, the answer is 500 actions.outcome_unknown, and the row has to be looked at before it is sent again. Agents run it against a production project only when a person tells them to.",
      },
    ),
  );
  routes.get(
    "/actions/:name",
    describeAdmin(
      "get_action_limits",
      {
        summary: "Get what you may do with an action",
        description:
          "Answers the limits that hold for you, before anything is typed.",
      },
      200,
      async (c: Context<AppEnv, "/actions/:name">) => {
        const principal = await asGuest(c, await authenticate(c, resource));
        return (
          refusal(c, principal) ??
          answer(c, async () => {
            const target: { entity_key?: string; metric?: string } = {};
            for (const key of ["entity_key", "metric"] as const) {
              const given = c.req.query(key);
              if (given === undefined) continue;
              if (
                given === "" ||
                given.length > 1024 ||
                // Postgres takes no NUL in a text.
                given.includes("\0")
              )
                return invalidInput(
                  c,
                  key,
                  given,
                  "1 to 1024 characters, none of them NUL",
                  `Send ${key} with a value, or leave it out.`,
                );
              target[key] = given;
            }
            return c.json(
              await service.limits(
                principal,
                c.get("requestId"),
                c.req.param("name"),
                target,
              ),
              200,
              { "cache-control": "no-store" },
            );
          })
        );
      },
      {
        response: actionLimits,
        parameters: [
          {
            in: "path",
            name: "name",
            required: true,
            schema: { type: "string" },
          },
          {
            in: "query",
            name: "entity_key",
            description: "The key of the row the action would start from.",
            schema: { type: "string", minLength: 1, maxLength: 1024 },
          },
          {
            in: "query",
            name: "metric",
            description:
              "The bare metric name, for an action on a metric, such as a budget.",
            schema: { type: "string", minLength: 1, maxLength: 1024 },
          },
        ],
        description:
          "What the caller may do with an action before anything is typed: `limits` are plain conditions that must all hold, read from the action's own policy as Cerbos leaves it for this person and this door. It is a help and never the decision, which run_action makes with the real values. A limit is stated only where it can be read exactly; `more_rules: true` says that others apply. `allowed: false` says that no value could pass. With entity_key the row is read as the caller, as a press reads it, decided and audited, and its columns are part of the question; a row they may not see answers like a missing action. A number carries its unit: where the row says it (`unit_column`) and no row was named, the limit has a null value. `fields` has each number with a most, all in its unit: `per_press`, `left`, which is what the running total over it still takes from this caller now (the least of several) with `per`, `person` for their own total or `everyone` for a shared one, and `tighter`, which of the two is the lower. A sum counts each unit on its own, so `left` is of the unit of the row. `presses_left` is how many more times it may be run: 0 where `allowed` is false, and null where no total counts how many or one that does cannot be said; `presses_per` is the `per` of the total that leaves that few. A total that everyone shares (`per: everyone`) has its cap among the limits, and what is left of it only beside a named row, where the action starts from one. Nothing left is `allowed: false`: no press left, or less left of a sum than the field takes at least. A total that cannot be read exactly gives no number, for itself or for the field it sums. Asking holds nothing, so somebody else may take what is left first. An action without a policy has no limits. A field with `within` gives `more_rules: true`, and `allowed: false` to somebody who was given no such value. For an action on a record the answer holds for a new one and for a change alike, so a policy that tells them apart (`does`) states no limit. With entity_key, `row` gives what the project's pages call the row, `name`, as the caller sees it: `hidden` is true where it is masked for them, and `key_label`, beside a name, is the label of the key's own column, where it has one. A key that no row has is `not_in_data: true` with a null `text`, where no row rule is on any dataset of the entity and the action needs nothing of the row (`from_row`, `decide_on: row`): the action goes on with the key, and the digest covers that state. With a rule, or where that cannot be told, a missing row and one that is not the caller's answer alike, as a missing action. A read that failed answers 503. For an action with from_row it also holds every value of the row that a press would send to the service, read as the caller, with read_at and the digest the press carries as row_digest. A column the caller may not send refuses the question as it refuses the press (actions.row_held), and `row` is absent where `allowed` is false. `deletes: true` says that it deletes: a press is refused without `confirm`, which a dry run gives for the very values. A hidden or unknown action answers like a missing one. Counted with the caller's runs, 120 a minute.",
      },
    ),
  );
  routes.get(
    "/actions/sends/:id",
    describeAdmin(
      "get_action_send",
      "Get the status of an action send",
      200,
      async (c: Context<AppEnv, "/actions/sends/:id">) => {
        const principal = await asGuest(c, await authenticate(c, resource));
        return (
          refusal(c, principal) ??
          answer(c, async () =>
            c.json(
              await service.status(
                principal,
                c.get("requestId"),
                c.req.param("id"),
                c.req.query("app"),
              ),
              200,
              { "cache-control": "no-store" },
            ),
          )
        );
      },
      {
        response: sendAnswer,
        parameters: [
          {
            in: "path",
            name: "id",
            required: true,
            schema: { type: "string" },
          },
          {
            in: "query",
            name: "app",
            description:
              "The name of a project's app whose page will be told the answer.",
            schema: { type: "string", minLength: 1, maxLength: 200 },
          },
        ],
        description:
          "Reads an action send's status, effect, reason and times for its requester or an admin. Other callers receive the same answer as a missing send. status `unknown` means it may have gone through: check the service before doing it again. status `waiting` means that the action's handler ended a run and is run again at `wakes_at`, by itself: it needs nothing from the caller. `waits` counts how often it has. A send that waited is asked about again at each wake, and ends there where the action changed, what it calls was paused, or the caller may no longer do it; `reason` says which and `advice` in a sentence, and `effect` what was done before. `effect` says what it did at the service: `none`, `part` (at least one write was done, and the run did not finish cleanly or another write was not done), `all`, or `unknown`, where nobody can tell. It is null before the send ended. It is kept with the send, so it reads the same after 24 hours, when the record of the calls is gone. What counts as a write is what the connection does not declare as a read. For 24 hours the requester also reads what it gave back in `result`, tagged columns masked (listed in `masked`), and how a handler's run went in `run`, each call with `write` and, where it waited, the calls of every run together, while they may still run the action on that row. Where a handler said done and the send failed, or its effect is `part` or `unknown`, there is no `result`: status, effect and advice say how it stands, and what the handler said is in `run.result`. `result_shape` stands beside `result` and says what each value is, by the action's file. `answer` says what became of what a send that did all of it gave back: `shown` in `result`, `expired` once its 24 hours are over, `theirs` where only whoever asked may read it, as for an admin who reads another person's send, and `withheld` where the caller asked for it and may not be told now. `does` stands beside it: whether the action creates, reads, updates or deletes. With `app` the answer is for the page of that app, which is another origin. The caller has to be in their own browser session and able to open the app, else the answer is 404 app_not_found, and while the app is paused it is 409 apps.paused. It is told only of a send the caller made, of an action that app's file lists, else the answer of a missing one; every tagged column of `result` is masked, also for a caller who may see it, and there is no `run`, no `steps`, no `last_finished` and no `waits`, and one that waits reads `sending`. `steps` is there for an action whose file names steps: each step the run of its handler came to, once, in the file's order, in the words the file had when the send was queued. `state` is `running` for the one it is on, `finished` for one after which the next was named or the run ended done, and `stopped` for the one in which it ended otherwise; `finished` counts how many times it finished, which a loop makes more than one. A step the run has not come to is not in it. `last_finished` names the step that finished last of a run that ended without doing all of it, and is null where none did. Both say where the handler was; what was done at the service is for `effect` alone. They are kept with the send. `continue_until` is there for whoever sent it, where it stopped at a place its handler can go on from: until then they may go on with continue_action_send, which does not repeat what is done. It is never there after a call that nobody can tell of. `continues` names the send this one goes on from, whose steps and calls stand with its own, and `continued_by` the one that goes on from this. The page of an app is told none of the three.",
      },
    ),
  );
  routes.post(
    "/actions/sends/:id/continue",
    describeAdmin(
      "continue_action_send",
      {
        summary: "Continue a send that stopped",
        description:
          "Goes on with your own send from the step it stopped in, as a new send.",
      },
      200,
      async (c: Context<AppEnv, "/actions/sends/:id/continue">) => {
        const principal = await authenticate(c, resource);
        return (
          credentialRefusal(c, principal) ??
          crossSite(c) ??
          answer(c, async () => {
            const dryRun = c.req.query("dry_run");
            if (dryRun !== undefined && dryRun !== "true" && dryRun !== "false")
              return invalidInput(
                c,
                "dry_run",
                dryRun,
                "true or false",
                "Send dry_run=true, or leave it out.",
              );
            const body: unknown = await c.req.json().catch(() => undefined);
            const result = await service.continueSend(
              principal,
              c.get("requestId"),
              c.req.param("id"),
              body,
              dryRun === "true",
              c.get("arrivedAt"),
            );
            return c.json(result, result.status === "pending" ? 202 : 200, {
              "cache-control": "no-store",
            });
          })
        );
      },
      {
        response: actionAnswer,
        body: continueBody,
        accepted: true,
        parameters: [
          {
            in: "path",
            name: "id",
            required: true,
            schema: { type: "string" },
          },
          {
            in: "query",
            name: "dry_run",
            schema: { type: "boolean", default: false },
          },
        ],
        description:
          "Goes on with a send that stopped where its handler can go on, which get_action_send says with `continue_until`. Only the person who sent it may, once, within 24 hours, and while they still have the roles, the assigned values and the sign-in they had then. It is a new send: it is decided, limited, audited and sent like any other press of the action, its audit row names the send it goes on from and the first of the chain, and it has a press_id of its own. The action, the row and the typed values are those of the first send: the request names none. Values of the row under `from_row` are read again, and have to be confirmed again with row_digest. Its handler gets what the run before kept, the steps that finished stay finished, and calls and time count from zero. What the first send holds of a running total passes to the new one, so it counts once. dry_run=true sends nothing and gives what a person confirms: `row`, and in `continues` the steps that `finished`, the typed `fields`, the columns that `changed` since with what each was, and the `services` it goes to. Refused with actions.not_continued, whose `value` says why: `again` (continued already), `nothing` (it did not stop where it can go on), `untold` (nobody can tell how far it came), `often` (continued 5 times), `late` (over 24 hours), `access` (the person has lost access they had) or `changed` (the action is another one now). A send of somebody else answers as a missing one. The same press_id answers with the send it queued (repeated: true). Agents run it against a production project only when a person tells them to.",
      },
    ),
  );
  // Not under /actions, where it would hide an action named sends.
  routes.get(
    "/action-sends",
    describeAdmin(
      "list_action_sends",
      {
        summary: "List what was sent",
        description: "Answers your own sends, newest first.",
      },
      200,
      async (c: Context<AppEnv, "/action-sends">) => {
        const principal = await authenticate(c, resource);
        return (
          credentialRefusal(c, principal) ??
          answer(c, async () => {
            const given = c.req.query();
            const query = sentQuery.safeParse(given);
            if (!query.success) {
              const [issue] = query.error.issues;
              const field = String(
                issue?.path[0] ??
                  (issue?.code === "unrecognized_keys"
                    ? issue.keys[0]
                    : undefined) ??
                  "query",
              );
              return invalidInput(
                c,
                field,
                given[field],
                issue?.message ?? "everyone, limit and cursor",
                "Send everyone as true or false, limit from 1 to 100 and cursor as the last answer gave it.",
              );
            }
            return c.json(
              await service.sent(principal, c.get("requestId"), query.data),
              200,
              { "cache-control": "no-store" },
            );
          })
        );
      },
      {
        response: sentAnswer,
        parameters: [
          {
            in: "query",
            name: "everyone",
            description: "true for what everyone sent, administrators only.",
            schema: { type: "boolean", default: false },
          },
          {
            in: "query",
            name: "limit",
            schema: { type: "integer", minimum: 1, maximum: 100, default: 25 },
          },
          {
            in: "query",
            name: "cursor",
            description: "The next_cursor of the page before.",
            schema: { type: "string", maxLength: 256 },
          },
        ],
        description:
          "What went to a service through an action on a connection, a handler or an app, newest first. Sends are never deleted, so the list has no first day. It holds the caller's own sends; everyone=true gives everyone's, with `who`, to an administrator in their own browser session or mb, and is refused to anybody else. Each line has the status, effect, reason and advice that get_action_send gives, with `wakes_at` and `waits` of one whose handler waits. `on` names the row by its entity and key, and in `name`, beside `key`, by what the project's pages call it (`name_hidden` where that is masked for the caller, `not_in_data` where the row was not in the data when it was sent, which stays so and gives no name), where the caller may run the action on that row and see its key now; otherwise its label says why it is not named (they can no longer see it, the action has changed since, or it could not be checked), `unnamed` says which as `hidden`, `changed` or `unread`, and the key is nowhere in the answer. It is null for an action that starts from no row. `when_done` is what to say once all of it was done: the action's own `done` line as `title`, and `confirmed`, whether the service itself answers for it; it is absent where the action has changed since. `message` is the handler's own sentence, for 24 hours and only to whoever asked. `steps` and `last_finished` are those of get_action_send, where that answers the caller, and also on a send of their own whose action has changed since. `continue_until`, `continues` and `continued_by` are those of get_action_send, on the caller's own sends. No value that was typed is in the answer. `local` is there, for 24 hours, where a developer's own machine delivered the send to an app that runs on it, and not the sender. `opens` says whether get_action_send answers the caller for that send. Follow next_cursor for older ones; null is the last page. Each call takes one token of the caller's query allowance, 60 a minute; over it the answer is 429 rate_limited with Retry-After.",
      },
    ),
  );
  return routes;
}
