# Proving what was built, 23 December 2026

An agent builds an action, an app or a rule. Before a person looks at it, the agent should be
able to run one command and know: it does what was asked, for each kind of person, through
each door, and nothing else. This page says how. It belongs to [what an action can
do](2026-12-23-what-an-action-can-do.md), [apps](2026-12-23-apps-and-their-contracts.md) and
[what an assistant may do](2026-12-23-what-an-assistant-may-do.md).

Status, 25 December 2026. **Built:** T1, and of T2 `who`, `via`, `outcome`, `missing` and `so_far`,
the decision as one function that the route and the check both ask, and cases made from the
tests that end `done` ([Calling outside APIs from an action](../decisions/connections.md)). `via`
takes `browser`, `mb` and `app`. **Not built:** the tests as plain sentences; T3, so
`scenarios.nothing_notices` and what changed for people since the base branch; T4, so
`mb actions try` and `tests/apps/`; and T5, so `via: assistant`. `mb apps try` and
`mb assistants try` exist, and compare nothing with what a test expects.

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
2. **The real code, never a second version of it.** The policy question is asked by the same
   function the api's route uses, one with no database in it, and answered by the pinned
   Cerbos. The request is built by the sender's own code. A rule written again in the test tool
   would drift.
3. **What can be known from a file is tested without being asked.** The author writes only
   what the business decided.
4. **What is not proven is said.** In the answer, beside what is.

## One test, from who to what

The tests of an action stay where they were planned, in `tests/actions/`. Three words are new:
`who`, `via` and `outcome`.

```yaml
# tests/people.yml, used by every test
anna: {roles: [support], assigned: {markets: [DK]}}
lea: {roles: [support, support_lead], assigned: {markets: [DK]}}

# tests/actions/refund.yml
- name: Support refunds up to 1,000 in its own market
  who: anna
  row: {key: "1001", status: open, country: DK}
  fields: {amount: 1000}
  responses: [{operation: refund, json: {id: r1}}]
  expect:
    outcome: done
    requests: [{operation: refund, json: {order: "1001", amount: 1000}}]

- name: One more needs a lead
  who: anna
  row: {key: "1001", status: open, country: DK}
  fields: {amount: 1001}
  expect: {outcome: refused, by: policy}

- name: A lead refunds more
  who: lea
  row: {key: "1001", status: open, country: DK}
  fields: {amount: 1001}
  responses: [{operation: refund, json: {id: r1}}]
  expect: {outcome: done}

- name: Anna's assistant may only ask
  who: anna
  via: assistant
  row: {key: "1001", status: open, country: DK}
  fields: {amount: 1000}
  expect: {outcome: waits_for_press}
```

- **`via`** is the door: `browser`, `mb`, `assistant` or `app`; `browser` when left out. `mb`
  counts as an assistant, so an action that writes waits for a press there too. A service
  account is no door but a kind of person: `kind: service_account` in `people.yml`.
- **`outcome`** is `done`, `refused`, `waits_for_press`, `failed` or `unknown`, the last one
  when a call that writes got no answer.
- **`by`** says which rule refused: `role`, `within`, `row`, `policy`, `missing_value`,
  `field`, and with assistants `level`, `ceiling` and `person_choice`. A test that is refused
  for another reason than it says fails, since it proves something else. `rule:` may name the
  rule of the policy as well.
- **A refused test also proves that nothing left.**
- **`row: hidden`** is a row this person may not read. Which rows those are is the semantic
  layer's to decide, so `mb actions try` proves it, not this test.
- **`so_far: {refunded: 4500}`** is what a running total holds before this one.
- **A test without `who`** proves only the request, as planned.

**A misspelt name must not pass as a refusal.** Cerbos refuses when a value is missing, so
`contry: DK` would be refused and the test would be green for the wrong reason. Every role,
assigned value, field and column in a test must be one a project file names. A value the
policy reads and the test leaves out is an error, unless the test says `missing: [status]`.

**A row is written as the api would hand it over.** A value has its column's AML type: a
number without quotes, `true` or `false`, a date as its day, a timestamp as the text the
warehouse answers. A row key and a `metric` are given where the route asks for them, since it
refuses such a press before it decides. A policy's refused side is a test refused `by: policy`
with every value the policy reads present.

**A limit is tested at the limit and just past it.** With 400 and 4,000, somebody could move
the limit to 3,000 unnoticed.

Where an app asks `can`, its permissions are tested in the same way, in `tests/apps/`. What an
assistant sees comes with the assistants, in the same words. The Cerbos suites in
`access/tests/` stay for the policies all actions share. An action's own policy is tested only
in `tests/actions/`, so there is one place to look.

## What is tested without being written

Each case starts from the action's first test that ends `done` for each set of roles, and
changes one thing. A handler's cases start from the first such test alone.
An action with a policy or a handler and no such test is refused.

| The case | Expected |
|---|---|
| somebody with none of its roles | refused by role |
| an administrator who lacks its roles | refused by role; a project that allows it sees it as a widened right |
| a value outside what the person was given, and a person who was given none | refused by `within` |
| a column the policy reads is masked for this person | refused, `missing_value` |
| a number the policy limits only from above, with zero and a negative one | refused, or the check asks for a `min` |
| no answer to a call that writes, at each call in turn | `unknown`, never "try again" |
| the service answers with an error, with nonsense, or with the secret in its text | ends as the handler says, and the secret is nowhere |

This list is ours to extend. A mistake one project made becomes a case every project gets with
the next version.

**What the core proves once, for everybody.** The database decides these, so a project's check
cannot answer them without one, and a copy of the rule would be a second validator:

- one press sends once, also when the browser repeats it;
- a running total counts every door, and two presses at once cannot both take what is left;
- the role, the market, the connection or the row changed between showing, pressing and
  sending; the person was suspended, or the app paused;
- somebody who views as another person, or presses what another person was shown;
- a person who may run the action and not read its dataset;
- each type, limit and choice of a field.

Our own suite holds them on a real Postgres, for every kind of action. `mb check` says in one
line that they are the core's, so nobody wonders.

## Do the tests notice anything?

For an action's own policy and an app's permissions, `mb check` makes one change at a time and
runs the tests again. If none fails, nobody has proven that this part matters:

- each entry of an `all`, `any` or `none`, and each such group, is taken out;
- each deny rule, and each role in a list, is taken out;
- each number in a comparison is moved to its nearest neighbours.

```text
warning  scenarios.nothing_notices  access/policies/actions/refund.yaml:14
  R.attr.row.status == "open" can be removed and every test still passes.
  A refused test is missing. Add one to tests/actions/refund.yml with another status.
```

- **It says which test is missing.** A condition that narrows needs a refused one, and an
  exception such as the lead's needs an allowed one.
- **It leaves guards alone.** A line such as `has(...)` only turns an error into a refusal, and
  either way the answer is no.
- **It says what it cannot take apart:** conditions joined inside one expression, and those in
  a variable. `mb access policies new` writes them as separate entries.
- **A derived role** in a shared file runs the tests of every action that uses it. The policies
  the core ships are tested by the core.

This is the answer to an agent that writes the rule and its test together.

## What an agent gets back

- **One answer per test:** what was expected, what happened, the rule that decided, the file
  and line, and what to do.
- **What is not proven,** as a list of its own: a policy with only one side tested, an action
  whose handler has a path no test takes, a connection nobody has tried with its real secret.
- **What changed for people,** against the base branch: which roles gain or lose the action, and
  which tests of the base branch now end differently: "One more needs a lead: was refused, is
  done". It stands in the check's answer and in the pull request. `mb` does not read the
  conditions themselves, so it never claims to say what a rule means.
- **Sentences for a person.** `mb actions test refund` prints the tests as plain sentences, with
  their values, so the person who asked can say "no, 500" without reading a policy. That is the only thing
  that catches a rule that was misunderstood from the start.

## Three places to run it

| Where | What it proves | Time |
|---|---|---|
| **`mb check`**, on any machine | everything above. No stack, no database, no network, no secret | the actions a change touches; all of them when a shared policy, `people.yml`, the semantic layer, a record type or the core's version changes |
| **`mb actions try`**, `mb apps try`, `mb assistants try` on a development stack | the same tests through the real doors: a signed-in browser, the connector, `mb`, the app's frame, against a stand-in for the service | minutes, before a pull request |
| **`mb verify`**, after a deploy | that the deployment has the rights git says. It only reads | seconds |

The same files are used in the first two, so a test that passes in one and fails in the other
has found a mistake of ours.

**Time.** The target is 30 seconds for all tests of a project with 50 actions, to be measured in
T2. Nothing is known yet: today's Cerbos tests take about five seconds, most of it starting.
So a run starts each image once, and all cases and all changed policies go through that one
start.

**What it needs.** Today a project pins the images of anfra and Cerbos by digest, and the core's
own by version. The check runs only images pinned by digest and never pulls one by itself, so
the api and jobs images get a digest too, and the check names the command that pulls them.

**Later: answers recorded from a real service.** A service can behave in another way than the
answers somebody wrote down. Recording them needs a live secret, a reviewed connection and
customers' data taken out, so it waits for a design of its own.

## Checks

| Code | When | Kind |
|---|---|---|
| `scenarios.failed` | a test did not end as it says | refused |
| `scenarios.wrong_reason` | refused, but by another rule | refused, with the rule |
| `scenarios.missing` | a handler or a policy without a test, a policy with only one side. It replaces `actions.policy_untested` | refused |
| `scenarios.unknown_name` | a person, role, assigned value, field or column no project file names | refused, with the nearest |
| `scenarios.value_missing` | the policy reads a value the test leaves out without saying so | refused |
| `scenarios.nothing_notices` | a part of a policy can change unnoticed | warned; a project can make it a refusal |

## Delivery

| Step | With | What |
|---|---|---|
| **T1** | A1 (handlers) | `tests/actions/` for requests and results, run by `mb check` |
| **T2** | A2 and A5, their api half | `who`, `outcome`; the decision as one function without a database, used by the route and by a command in the api's image; both images pinned by digest; the cases nobody writes; the tests as sentences |
| **T3** | A5 | changing a policy one part at a time, what is not proven, what changed for people |
| **T4** | B3, 7 | the same tests on a development stack, for actions and apps |
| **T5** | M1 to M3 | `via: assistant`, its three reasons, and what an assistant sees |

T1 to T3 are part of round 1. An action is not finished in this branch until its tests can say
who may not run it.

## Acceptance

1. An agent that reads only `mb help actions` builds "refund, up to 1,000, paid orders in your
   own markets" with its tests. The maintainer moves the limit by one in the policy alone,
   and `mb check` fails with the name of the test.
2. The roles in an action's file are widened. No test was written for it, and the check still
   says who gains what.
3. One condition is deleted from a policy with weak tests: `mb check` had already warned.
4. Every case in the table above is shown to fail against a build with that protection taken
   out, so we know that our own cases notice too.
5. A test with a misspelt column, role or market is refused with the right name, not passed.
6. The core's own policies and the example project give no warning that is not worth acting on.
