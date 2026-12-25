# What an assistant may do, 23 December 2026

A person works in Claude or another assistant and has connected Metrics Book. Today the
connector gives them metrics, pages and reports. With this spec it also gives them the apps
and actions their company built, under rights of its own: **an assistant never has more than
the person, and may have less.**

It belongs to [apps and their contracts](2026-12-23-apps-and-their-contracts.md) and [what an
action can do](2026-12-23-what-an-action-can-do.md), and replaces D14 of the first.

Status, 25 December 2026: M1, M2 and M3 are built, so an assistant can look, and ask for a change
that its person then presses. **Not built:** M4, which is `run`, a change without a press:
`mb check` refuses the word (`assistants.run_not_allowed`). Nor are `press: sign_in`, a pause of
one client or of all assistants, and what `mb verify` was to say of assistants. An app or a
connection can be paused, and that stops its tools.

## The rule

What an assistant may do is the overlap of four answers. Each can only take away.

| | Who decides | Where |
|---|---|---|
| **1. The person's own rights** | the company | roles and policies, as on every screen |
| **2. The level of the thing itself** | whoever builds it, reviewed in git | `assistants:` in the action's or app's file. Left out means none |
| **3. The company's ceiling** | whoever owns `access/` | `access/policies/assistant.yaml`, by role, app, kind of action or tag |
| **4. The person's choice** | the person | when they connect, and later in Settings, per app |

All four are asked again at every call, never read from the token. A choice and a pause are
read from the database each time and count at once. A policy or a level counts from the deploy
that carries it. Nothing has to be reconnected.

**Who counts as an assistant.** Only a person's own browser session is the person alone. Every
other sign-in a person has given away is an assistant to these rules: a connector, and `mb`
too, since an agent is mostly at its keyboard and the api cannot tell. A declared app follows
them as well, unless `access/apps.yml` says that a person uses it directly. A page of
`apps/` that a person has open in our navigation is their own browser, also where it reads
through the app's server: only that browser is given the token the server shows. This is worked out
from the stored connection when a request comes in, with the client behind it. What an
assistant made keeps it: a link to a CSV and a stored result are asked with both questions
again each time they are read. An alert is checked against the ceiling when an assistant
creates it. Its messages then go to the person, as the person.

This is the model WorkOS describes for an agent that acts for a person: the person's
permissions intersected with the agent's ceiling
([Agent Blueprints](https://workos.com/docs/authkit/agent-blueprints)). Cerbos has no switch
for it, but it decides several questions in one request, and that is all it takes.

## Three levels

| Level | The assistant can | Example |
|---|---|---|
| `look` | read, and nothing else | the open purchase orders |
| `ask` | prepare a change. The person sees exactly what will happen and presses | approve order 1042 |
| `run` | make the change itself, within a limit | add a note to a customer |

```yaml
# actions/approve_order.yml
label: Approve purchase order
target: {app: purchasing, operation: approve_order}
assistants: ask
```

- An action that `does: read` can have `look`. One that writes can have `ask` or `run`.
- **`run` is never possible** for a `delete`, for a permission marked `sensitive`, for an
  action without a `limit`, or on a project that has not turned it on. The limit is per person
  and day: `assistants: {level: run, limit: 20}`.
- **The connector's own tools stay as they are.** It can already save a person's own alerts
  and questions, behind a scope that is off by default. Those are theirs alone.
- **Unattended agents stay service accounts.** They have an identity and roles of their own,
  no person to ask, and so no `ask`. Nothing in this spec gives them more than today.

## A tool is an action

There is one way to make a tool: an action, or a read, that names a level. An app gets tools
because its operations are already reached through actions. Nothing new is learned, and
everything that holds for a click holds for a tool: the checks, the signature to the app, the
limits, the masks, the audit row.

- **One named tool for each,** such as `purchasing_approve_order`, with the action's label,
  description and fields as its schema. A person's client can then allow one tool and refuse
  another, which one general `run_action` would not let them do.
- **The list is the person's own.** A tool they may not use is not listed, and calling it
  answers as an unknown tool does.
- **Not every tool at once.** Many tools make an assistant worse at choosing. An app's tools
  appear when the person has switched the app on for that connection, 40 in all as a default
  setting. Above that, the connector says which app to switch off.
- **The app never meets the assistant.** The core calls the app's backend as it does for a
  click, and tells it `via: assistant`. The assistant gets no token for the app, and the app
  gets none for Metrics Book.
- **An app's own MCP server is not passed on.** Its tools could change without a review, and
  their words are instructions to the assistant. A project declares tools in git instead.

`mb check` reads a tool's name, label and description as an assistant would: too short to
choose by, or the same as another one, is a warning.

## Asking, and pressing

1. The assistant calls the tool. The api checks all four answers, stores the exact action, key
   and values, and answers `waiting` with a link.
2. The person opens the link, or finds it in their inbox. They see what a click would show:
   what changes, from what to what, and which assistant asked.
3. Their press runs that stored request once, after a new check. It needs their own browser
   session and expires after a day. For anybody else, and for an administrator viewing as them,
   the request does not exist.
4. The assistant reads the outcome with `get_request`.

The link opens a page of ours. The connector does not send it as an MCP
elicitation of the kind `url`, since it keeps no session to know which clients take one. The answer to "may this run"
is never taken from the client, since it could be the assistant that says yes.

**What a press is bound to:** the action's definition, the person, the assistant, the key, the
typed values and the current values that were shown. If one of them has changed, the page
shows the new state and asks again. A price that moved in between is not approved unseen.

**The page and the press hold the same.** What the press is bound to and a person needs to judge
is on the page in words, and what the page shows is in the press: a digest alone tells nobody
which of two notes is hidden. So the page names the record with its key and what it holds, a
target with its metric, both ends of its period and what narrows it, that a closed period is
filled, old text under new, and that a press may delete. Where the person may not read the
record, there is nothing to approve.

**What the page may say.** Its heading and buttons come from git. What the assistant typed
stands as plain text, without links, marked as written by the assistant. A client's name is
marked as not verified unless the project registered it, since any client picks its own. A
person has at most 20 open requests, as a default setting.

**What a press does not prove.** It stops an assistant that has only its connection. One that
drives the person's signed-in browser can press as they can. For an action where that matters,
`press: sign_in` asks for a passkey or a new sign-in first.

## The ceiling

```yaml
# access/policies/assistant.yaml, the default
resourcePolicy:
  resource: assistant
  version: default
  rules:
    - actions: [look, ask]
      effect: EFFECT_ALLOW
      roles: ["*"]
```

A project narrows it there with `EFFECT_DENY`, always with `roles: ["*"]` and a role named in the
condition (`"support" in P.roles`), because Cerbos decides each role of a person by itself and
takes the first that allows. Assistants of the `support` role may look and not
ask; nobody's assistant sees columns tagged `margin`; none may do anything in the app
`payroll`. A second `EFFECT_ALLOW` beside this one narrows nothing, and `mb check` says so.

- **It is a second question to Cerbos.** The first asks about the thing itself as the person,
  unchanged. The second asks about `assistant`, with the kind and name of the thing, its app,
  `does`, tags and level, and the person's roles and values. Every attribute is always there,
  empty where it does not apply, so that a rule on `app` does not fail for a metric. Both
  must say yes. An error, or a half that is missing, is a no.
- **The authorizer asks it, not the routes.** Every way the api has of asking Cerbos goes
  through one place, which adds the second question for an assistant and joins the answers
  last. A new route gets it without anybody remembering. A test goes over every route and tool.
- **Existing policies do not change,** and there is no way to write one that gives an
  assistant more: a yes to the second question is worth nothing without the first.
- **Scoped policies of Cerbos were considered.** They can narrow a parent too, but an action a
  scope does not mention falls back to the parent's answer. For this, forgetting must mean no.
- **It covers what the connector and `mb` serve today.** Datasets, pages, reports and policy
  tags are asked with `look`. The default allows them, and `mb upgrade` adds it to an existing
  project, so an upgrade changes nothing. A column that is withheld is masked as it is for a
  person without the right, and the answer says so. The set of masked columns is worked out
  after both answers, so a person's fuller result is never the one their assistant gets.
- **A metric is withheld by its columns.** "Margin is for people and not for their assistants"
  is a tag on the columns margin is computed from. A rule on a metric's name would stop
  nobody who can subtract cost from sales, so `mb check` refuses one and names the columns.
- **A rule for one client,** such as only a certain assistant, works for clients the project
  has registered itself. Any other client chooses its own name, so a rule on it proves nothing
  and `mb check` refuses it.

## The person's choice

The page where a person connects an assistant shows each app they may open, with **Off**,
**Look** and **Look and ask**. Everything is off at first except what the connector gives
today. The same page is in Settings under My connected apps, with what each assistant did
lately and a button that stops it.

The choice is stored with the connection and not as scopes in the token. A new scope needs a
new sign-in, and clients differ in how well they handle being asked for more. The token
carries one new optional scope, `apps:use`, which says that the connection may have such
choices at all.

A person who manages access sees what assistants may do beside each role, and can pause all of
them, one client or one app at once, as they can pause an app.

## The command line

`mb` is for building the setup, and mostly an agent is at the keyboard. Two things follow.

**A way around is closed, in the api and not in the command.** An agent could call the route
with the same token, so the action service itself refuses a direct write from any sign-in that
counts as an assistant, and stores a request instead. `mb actions run` prints the link and
waits. An action that names no level is no tool in the connector, but can still be asked for
from `mb`, so nobody loses a command they use today. For a person at the keyboard it is one
press more. A development stack runs at once, which is a setting of the server. A service
account runs what its roles allow, as today.

**It sets all of this up.**

| Command | What it does |
|---|---|
| `mb assistants show [--role buyer]` | every tool a role's assistant gets, with its level, and which of the four answers holds the rest back |
| `mb assistants can approve_order --as buyer@example.com` | one case, with the reason |
| `mb assistants try purchasing` | on a development stack: lists the tools as a client sees them and calls each with sample values; one that asks for a change only with `--changes`, since a development stack runs it at once |
| `mb apps new` | writes the app's file with `assistants:` explained and left out |
| `mb verify` | says in a pull request which roles' assistants gain or lose which tool |

## Checks

| Code | When | Kind |
|---|---|---|
| `assistants.level_not_fitting` | `look` on an action that writes, `ask` or `run` on one that reads | refused, with the level that fits |
| `assistants.run_not_allowed` | `run`, until M4 exists. Then on a delete, a `sensitive` permission, without a limit, or not turned on | refused |
| `assistants.name_taken` | two tools, or a tool and one of the core's, share a name, also with an action or a read that names no level, or it is over 64 characters | refused |
| `assistants.metric_by_name` | a rule withholds a metric by its name | refused, with the columns to tag |
| `assistants.allow_without_effect` | an `EFFECT_ALLOW` that the default already covers | warned |
| `assistants.client_unproven` | a policy trusts the name of a client that nobody registered | refused |
| `assistants.sends_out` | a `look` that sends typed values to an outside service | noted in the pull request |
| `assistants.hard_to_choose` | a description that is missing, short or the same as another | warned |

## Security

| Threat | Answer |
|---|---|
| Text in an order or a product tells the assistant what to do | what comes from an app or a service is marked as data. It can start only what the four answers allow, and a change waits for a press |
| An assistant reads our numbers and sends them out through another tool | a tool that sends typed values to an outside service is named in review, and has its own limit for each person and hour. What a person's client does with other servers is outside our reach, and the docs say so |
| The person presses without reading | the page shows the exact values and what changes, one request at a time. There is no "approve all" |
| Something changed after it was shown | the press is bound to the definition and to the values shown, and one lock makes it count once |
| The assistant opens the link itself | its own sign-in cannot press, and the page cannot be framed. An assistant that controls the person's browser is the person to us: the docs say so, and `press: sign_in` is for actions where that matters |
| A person's answer is kept and handed to their assistant | the masks are part of the key a kept answer is found by, and are worked out for the assistant |
| A link outlives a ceiling that got lower | both questions are asked each time the link is opened |
| Rights are taken away while a request waits | all four are asked again at the press, and once more before it is sent. The connection and its levels are locked while the press is marked |
| A tool reveals that something exists | what is not allowed is not listed, and answers as unknown |
| Many small runs add up | `run` has a limit for each person and day, counted in the database |
| Nobody can say who did it, or why it was refused | the audit row names the person, the client, the tool, the level, who pressed, and which of the four said no |

## Delivery

It needs actions with a kind (A2), fine rights (A5) and apps with operations (7), so it comes
in round 2, before the branch lands. Each step gets a security review.
The decisions of the built steps are in `docs/decisions/access.md`: **M1** in "A person's
assistant is asked about twice", **M2** in "What a person lets their assistant do hangs on their
consent" and "An assistant's tool is a press or a read", and **M3** in "An assistant asks, and the
person presses", which says what became of the elicitation. M4 is not built.
A rule of the ceiling reads the thing's own `kind` and `name`, and the action a question is for
as `action`, `""` where there is none.

| Step | Needs | What | Proof |
|---|---|---|---|
| **M1** | A2 | the `assistant` policy with its `mb upgrade` step, and the second question in the authorizer, for what the connector and `mb` serve today | the same answers as before with the default policy; a dataset, a page and a tagged column each withheld by one rule, through every route and tool; the person asks first and their assistant second, in memory, from the database, by result id and by CSV link; an error refuses |
| **M2** | M1, B3 | named `look` tools for reads of services and apps, the choice per connection, `mb assistants show`, `can` | a person, an action, a policy and a choice that each say no; the list never shows more than a call allows |
| **M3** | M2, A5, 7, 10 | `ask`: stored requests, the page to press on, the inbox, `mb actions run` | two presses run it once; a changed action, right or value is refused; the assistant's own credential cannot press |
| **M4** | M3 | `run`, with its limit | only if decision 1 is taken |

The screens of M2 and M3 are part of the design round: the page where a person connects, the
request they press on, and what assistants may do in Access.

## Acceptance

1. A buyer asks their assistant which orders wait, and gets the app's list. They ask it to
   approve one, open the link, see the order and press. The audit log names both.
2. The same buyer may approve in the app but the company's ceiling says `look`: the assistant
   does not have the tool, and `mb assistants can` says why.
3. The company withholds margin from assistants. The person sees it on the page, their
   assistant gets the same table without it, and a CSV made by the assistant lacks it too.
4. An agent that reads only `mb help assistants` gives an app's operation a tool, and
   `mb assistants try` shows it as a client sees it.
5. A project that does nothing has the same tools and answers as before.

## Decisions for the maintainer

1. **May an assistant ever change something without a press?** `AGENTS.md` rule 14 says no
   agent holds a credential that can write in production. `look` and `ask` keep it. `run`
   needs an exception to it. Recommended: build `look` and `ask`, use them, and decide on
   `run` with real cases in hand.
2. **`mb` counts as an assistant.** A person who runs a writing action from it presses once in
   the browser, and sees there what their assistant may see. Recommended, since otherwise the
   command line is the way around every rule above. Until a project writes a ceiling, only the
   press is noticed.
