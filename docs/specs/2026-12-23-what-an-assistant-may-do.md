# What an assistant may do, 23 December 2026

A person works in Claude or another assistant and has connected Metrics Book. Today the
connector gives them metrics, pages and reports. With this spec it also gives them the apps
and actions their company built, under rights of its own: **an assistant never has more than
the person, and may have less.**

It belongs to [apps and their contracts](2026-12-23-apps-and-their-contracts.md) and [what an
action can do](2026-12-23-what-an-action-can-do.md), and replaces D14 of the first.

## The rule

What an assistant may do is the overlap of four answers. Each can only take away.

| | Who decides | Where |
|---|---|---|
| **1. The person's own rights** | the company | roles and policies, as on every screen |
| **2. The level of the thing itself** | whoever builds it, reviewed in git | `assistants:` in the action's or app's file. Left out means none |
| **3. The company's ceiling** | whoever owns `access/` | `access/policies/assistant.yaml`, by role, app, kind of action or tag |
| **4. The person's choice** | the person | when they connect, and later in Settings, per app |

All four are asked again at every call, never read from the token. So a change to any of them
counts at the next call, with nothing to reconnect.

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
   session, expires after a day, and is refused if the action changed in between.
4. The assistant reads the outcome with `get_request`.

The link opens a page of ours. Where a client supports it, the connector sends it as an MCP
elicitation of the kind `url`, so the client offers to open it. The answer to "may this run"
is never taken from the client, since it could be the assistant that says yes.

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

A project narrows it there. Assistants of the `support` role may look and not ask; nobody's
assistant sees `cost_price`; none may do anything in the app `payroll`.

- **It is a second question, in the same request to Cerbos.** The first asks about the thing
  itself as the person, unchanged. The second asks about `assistant`, with the kind and name
  of the thing, its app, `does`, tags and level, and the person's roles and values. Both must
  say yes, and an error is a no.
- **Existing policies do not change,** and there is no way to write one that gives an
  assistant more: a yes to the second question is worth nothing without the first.
- **Scoped policies of Cerbos were considered.** They can narrow a parent too, but an action a
  scope does not mention falls back to the parent's answer. For this, forgetting must mean no.
- **It covers what the connector serves today.** Metrics, datasets, pages, reports and tagged
  columns are asked with `look`. The default allows them, so an upgrade changes nothing. This
  is where a company says that margin is for people and not for their assistants. A column that
  is withheld is masked as it is for a person without the right, and the answer says so.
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

**A way around is closed.** `mb actions run` runs an action with the person's own sign-in, and
the api cannot tell whether a person or their agent typed it. So a run from `mb` that writes
follows the same levels: `ask` prints the link and waits for the press, `run` runs. For a
person that is one press more. On a development stack it runs at once.

**It sets all of this up.**

| Command | What it does |
|---|---|
| `mb assistants show [--role buyer]` | every tool a role's assistant gets, with its level, and which of the four answers holds the rest back |
| `mb assistants can approve_order --as buyer@example.com` | one case, with the reason |
| `mb assistants try purchasing` | on a development stack: lists the tools as a client sees them and calls each with sample values |
| `mb apps new` | writes the app's file with `assistants:` explained and left out |
| `mb verify` | says in a pull request which roles' assistants gain or lose which tool |

## Checks

| Code | When | Kind |
|---|---|---|
| `assistants.level_not_fitting` | `look` on an action that writes, `ask` or `run` on one that reads | refused, with the level that fits |
| `assistants.run_not_allowed` | `run` on a delete, a `sensitive` permission, without a limit, or not turned on | refused |
| `assistants.name_taken` | two tools, or a tool and one of the core's, share a name, or it is over 64 characters | refused |
| `assistants.client_unproven` | a policy trusts the name of a client that nobody registered | refused |
| `assistants.sends_out` | a `look` that sends typed values to an outside service | noted in the pull request |
| `assistants.hard_to_choose` | a description that is missing, short or the same as another | warned |

## Security

| Threat | Answer |
|---|---|
| Text in an order or a product tells the assistant what to do | what comes from an app or a service is marked as data. It can start only what the four answers allow, and a change waits for a press |
| An assistant reads our numbers and sends them out through another tool | a tool that sends typed values to an outside service is named in review, and has its own limit for each person and hour. What a person's client does with other servers is outside our reach, and the docs say so |
| The person presses without reading | the page shows the exact values and what changes, one request at a time. There is no "approve all" |
| A request is changed after it was shown | the press names a digest of the stored request |
| The assistant opens the link itself | the press needs the person's browser session and a real press, and the page cannot be framed. An assistant that controls the person's browser is the person to us: the docs say so, and `sensitive` permissions ask for a new sign-in |
| Rights are taken away while a request waits | all four are asked again at the press, and once more before it is sent |
| A tool reveals that something exists | what is not allowed is not listed, and answers as unknown |
| Many small runs add up | `run` has a limit for each person and day, counted in the database |
| Nobody can say who did it | the audit row names the person, the client, the tool, the level and who pressed |

## Delivery

It needs actions with a kind (A2), fine rights (A5) and apps with operations (7), so it comes
in round 2, before the branch lands. Each step gets a security review.

| Step | Needs | What | Proof |
|---|---|---|---|
| **M1** | A2 | the `assistants` policy and the second question, for what the connector serves today | the same answers as before with the default policy; a tool, a metric and a column each withheld by one rule; an error refuses |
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
2. **A person who runs a writing action from `mb` presses once in the browser.** Recommended,
   since otherwise the command line is the way around every rule above.
