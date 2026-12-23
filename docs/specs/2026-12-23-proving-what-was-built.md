# Proving what was built, 23 December 2026

An agent builds an action, an app or a rule. Before a person looks at it, the agent should be
able to run one command and know: it does what was asked, for each kind of person, through
each door, and nothing else. This page says how. It belongs to [what an action can
do](2026-12-23-what-an-action-can-do.md), [apps](2026-12-23-apps-and-their-contracts.md) and
[what an assistant may do](2026-12-23-what-an-assistant-may-do.md).

## What is missing today

- **The tests of access hold a copy.** A Cerbos test names an action and types its roles
  again. Change the roles in the action's own file, and the test still passes.
- **They prove one half.** That a role may run an action, or that a request looks right. Not
  that this person, with this row and this amount, is refused, and that nothing was sent.
- **Nobody hears what is not proven.** A green check looks the same with ten tests or none.
- **The author writes the test.** An agent that misunderstood the rule writes a test with the
  same mistake, and both agree.

## Four principles

1. **The real files, never a copy.** A test names an action, a person and values. Roles,
   levels, policies and operations come from the project.
2. **The real code, never a second version of it.** The decision is made by the api's own
   code and the pinned Cerbos, the request by the sender's own code. `mb check` runs both
   from the images the project already pins. A rule written again in the test tool would drift.
3. **What can be known from a file is tested without being asked.** The author writes only
   what the business decided.
4. **What is not proven is said.** In the answer, beside what is.

## One test, from who to what

The tests of an action stay where they were planned, in `tests/actions/`. Three words are new:
`who`, `via` and `outcome`.

```yaml
# tests/people.yml, used by every test
anna: {roles: [support], markets: [DK]}
bo: {roles: [viewer]}

# tests/actions/refund.yml
- name: Support refunds a small amount in its own market
  who: anna
  row: {key: "1001", status: paid, country: DK}
  fields: {amount: 400}
  responses: [{operation: refund, json: {id: r1}}]
  expect:
    outcome: sent
    requests: [{operation: refund, json: {order: "1001", amount: 400}}]

- name: Above 1,000 needs a lead
  who: anna
  row: {key: "1001", status: paid, country: DK}
  fields: {amount: 4000}
  expect: {outcome: refused, by: policy}

- name: Anna's assistant may only ask
  who: anna
  via: assistant
  row: {key: "1001", status: paid, country: DK}
  fields: {amount: 400}
  expect: {outcome: waits_for_press}
```

- **`via`** is `browser`, `mb`, `assistant`, `app` or `service_account`; `browser` when left
  out.
- **`outcome`** is `sent`, `refused`, `waits_for_press`, `failed` or `unknown`, the last one
  when a call that writes got no answer. **`by`** says which rule refused: `role`, `within`,
  `row`, `policy`, `level`, `ceiling`, `choice`, `field`. A test that is refused for another
  reason than it says fails, since it proves something else.
- **A refused test also proves that nothing left.**
- **Between the click and the send:** `then: {roles: []}` or `then: {row: {status: refunded}}`
  changes the world in between.
- A test without `who` proves only the request, as planned.

What somebody may see has the same words, in `tests/access/`:

```yaml
- name: Margin is for people, not for their assistants
  who: anna
  via: assistant
  can: [{page: sales/overview}, {dataset: orders}]
  cannot: [{tag: margin}]
```

## What is tested without being written

For every action, from its own files:

| The case | Expected |
|---|---|
| somebody with none of its roles, and an administrator who lacks them | refused by role |
| each required field left out, each limit passed by one | refused by field |
| a value outside what the person was given, and a person who was given none | refused by `within` |
| a row the person may not read | refused by row |
| the role taken away between the click and the send | refused, nothing sent |
| the same send twice | sent once |
| no answer to a call that writes, at each call in turn | `unknown`, never "try again" |
| the service answers with an error, with nonsense, or with the secret in its text | failed, and the secret is nowhere |
| an assistant, for an action with no level, `look` or `ask` | no tool, reads only, waits for a press |

For an app: each permission is held by the roles in its file and by nobody else, and each
screen and link follows its permission.

This list is ours to extend. A mistake one project made becomes a case every project gets with
the next version.

## Do the tests notice anything?

`mb check` takes each condition out of a project's policy, one at a time, and runs that
policy's tests again. If none fails, nobody has proven that the condition matters:

```text
warning  scenarios.nothing_notices  access/policies/refund.yaml:14
  R.attr.row.status == "paid" can be removed and every test still passes.
  Add a test to tests/actions/refund.yml with another status, refused by policy.
```

This is the answer to an agent that writes the rule and its test together. It is cheap here,
since a policy is small and Cerbos decides thousands of cases in a second.

## What an agent gets back

- **One answer per test:** what was expected, what happened, the rule that decided, the file
  and line, and what to do.
- **What is not proven,** as a list of its own: a policy with only one side tested, an action
  whose handler has a path no test takes, a connection nobody has tried with its real secret.
- **What changed for people,** against the base branch: "support gains: Refund an order, up to
  1,000". It stands in the check's answer and in the pull request.
- **Sentences for a person.** `mb actions explain refund` prints the tests as plain sentences,
  so the person who asked can say "no, 500" without reading a policy. That is the only thing
  that catches a rule that was misunderstood from the start.

## Three places to run it

| Where | What it proves | Time |
|---|---|---|
| **`mb check`**, on any machine | everything above. No stack, no network, no secret | only what the change touches, under 30 seconds for a project with 50 actions |
| **`mb actions try`**, `mb apps try`, `mb assistants try` on a development stack | the same tests through the real doors: a signed-in browser, the connector, `mb`, the app's frame, against a stand-in for the service | minutes, before a pull request |
| **`mb verify`**, after a deploy | that the deployment has the rights git says. It only reads | seconds |

The same files are used in the first two, so a test that passes in one and fails in the other
has found a mistake of ours.

A real service can still behave in another way than the answers somebody wrote down.
`mb actions record refund`, run by a person against the service's own test account, saves what
it really answered as a test, with secrets taken out and a person's yes before it is kept.

## Checks

| Code | When | Kind |
|---|---|---|
| `scenarios.failed` | a test did not end as it says | refused |
| `scenarios.wrong_reason` | refused, but by another rule | refused, with the rule |
| `scenarios.missing` | a handler or a policy without a test, a policy with only one side | refused |
| `scenarios.unknown_person` | `who` is not in `tests/people.yml` | refused, with the nearest |
| `scenarios.nothing_notices` | a condition can be removed unnoticed | warned; a project can make it a refusal |

## Delivery

| Step | With | What |
|---|---|---|
| **T1** | A1 (handlers) | `tests/actions/` for requests and results, run by `mb check` |
| **T2** | A2 and A5, their api half | `who`, `via`, `outcome`; the api's own decision code as a command in its image; the cases nobody writes; `mb actions explain` |
| **T3** | A5 | taking conditions out, what is not proven, what changed for people |
| **T4** | B3, 7 | the same tests on a development stack, for actions and apps |
| **T5** | M1 to M3 | `via: assistant`, `tests/access/` |

T1 to T3 are part of round 1. An action is not finished in this branch until its tests can say
who may not run it.

## Acceptance

1. An agent that reads only `mb help actions` builds "refund, up to 1,000, paid orders in your
   own markets" with its tests. The maintainer changes the limit in the policy alone, and
   `mb check` fails with the name of the test.
2. The roles in an action's file are widened. No test was written for it, and the check still
   says who gains what.
3. One condition is deleted from a policy with weak tests: `mb check` had already warned.
4. Every case in the table above is shown to fail against a build with that protection taken
   out, so we know that our own cases notice too.
