# Apps, actions and parts: what must stay true, 23 December 2026

Five specs belong together and land on one branch:

- [Apps and their contracts](2026-12-23-apps-and-their-contracts.md): tools with their own
  backend in the navigation, and pages that combine both.
- [What an action can do](2026-12-23-what-an-action-can-do.md): create, read, update and
  delete at any service, with fine rights.
- [Parts and templates](2026-12-23-parts-and-templates.md): change, turn off or redraw one
  part of the frontend.
- [What an assistant may do](2026-12-23-what-an-assistant-may-do.md): the apps and actions as
  tools of the MCP connector, with rights of their own.
- [Proving what was built](2026-12-23-proving-what-was-built.md): how an agent tests who may do
  what, and hears what it has not proven.

This page is the one to read first. It says what Metrics Book is for, what in these specs
could hurt that in two years, the rules that prevent it, and the order to build in.

Status, 25 December 2026: of round 1, A1 to A3, A5, P1, B1 to B3, 8 and T1 are built, and most
of T2. Of round 2, 7, 8b, 9, 10, P2 to P4 and M1 to M3 are built. Not built: A4, which is a sign-in
script of the project's own and passing a file on; T3; and all of round 3. Each spec says in its
own status what a built step still lacks.

## What Metrics Book is for

First, governed numbers from one semantic layer, for people and for agents. Second, acting on
them. Third, room for a company's own tools around both. When two of these pull against each
other, the lower number wins.

## Five rules, each with a test

1. **The arrows point one way.** The semantic layer knows nothing of pages. Pages and
   actions each have one named opening that an app may fill, a live part and a target, and
   know nothing else of apps. Apps stand on all of them. *Test: an import rule, and the suites for metrics, pages, exports, alerts and MCP pass
   with the apps code switched off.*
2. **It costs nothing when it is not used.** A project with no app, handler or template of its
   own has the same requests, the same first download and the same
   processes as today. *Test: a count of each on the example project, before and after.*
   Three things change once for everybody, and are named here so the test is not loosened
   for others: the session cookie's name (everyone signs in again once), one header that
   keeps other windows away from ours, and Cerbos's own log going off, since `audit_event`
   holds the same decisions.
3. **A number has one home.** A metric comes from the semantic layer and nowhere else. An
   outside value is always called live and named for its app, and becomes a metric only through
   a feed and a model. *Test: a live value has a type of its own in the code, which no metric
   card, total, target, alert or export accepts.*
4. **The rest stands when an app falls.** An app that is down, slow or taken over can spoil its
   own screen or column. *Test: every page, export, alert and assistant
   answer with all apps stopped, and with one that never answers. The nightly chain
   publishes while every feed hangs. A slow handler delays no load, alert or report.*
5. **Each thing has one owner.** An order lives in the app that makes orders, a note in our
   records, a definition in git. No two of them are kept in step. *Review: a pull request that
   copies an object both ways is refused.*

## What could haunt us, and what we do about it

| The risk | How it would show | What we do |
|---|---|---|
| **Too many promises** | seven app contracts, parts, methods: each must work for years, and none can be changed | a contract starts as a **trial** and says so in the file (`trial-1`). It may change in a minor version with an `mb upgrade` step. A named release makes it `1`, after two different apps have used it, and then it only grows |
| **We become an app builder** | a request for states, approvals, forms with lines, a database | the "What we do not become" list. If it has a life of its own, it is an app's, and the starter makes one cheap |
| **Numbers that nobody defined** | live columns spread, since they are quicker than a model | rule 3, and `mb check` notes a live column that three pages use, with the feed to make instead |
| **Projects stuck on old versions** | own templates, scripts and policies that break on an upgrade | they use named contracts and never our markup or code; each has a test, and `mb upgrade` runs them before it changes anything |
| **Nobody can say who may do what** | policies with conditions, in many files | Access shows each action and permission with its roles, and says "with a condition" and the policy's own description where one narrows it. `mb actions can` answers for one case |
| **A leak we cannot stop quickly** | an app is taken over on a Sunday, and git needs a review | a person who manages access can **pause** an app or a connection at once, with an audit row, and a restore keeps it paused. Removing it is a change in git |
| **An app that cannot leave** | its data and rights are everywhere | removing its file ends its tokens, work and frame. Its history in the audit log stays, and its feed's tables stay until somebody drops them |
| **A branch that never lands** | months beside `main` | `main` is merged in at least every other day, and the branch lands after round 2, not after everything |
| **Staging talks to production** | a test stack approves real orders | the production address stands in git, and each other deployment names its own |

## Two ways of doing a thing is one too many

When these land, the following are the only ways, and the text that teaches another goes:

| To | The way |
|---|---|
| draw something of your own | a template on a contract, in a frame |
| change something elsewhere | an action |
| bring outside data in for good | a pipeline; a feed where the source is an app declared here |
| show an outside fact now | a live column, figure or view |
| decide who may | roles, and a Cerbos policy for the filter and the size of the right |
| sign in to a service | a connection |

A proposal for another way must say which of these it replaces.

## Order: three rounds

All of it is designed, so that nothing built first has to be undone later. Not all of it is
built at once.

| Round | Steps | It is done when |
|---|---|---|
| **1. One action and one app, for real** | A1, A2, A3, A5; P1, B1, B2, B3, 8; T1, T2, T3 | somebody creates a product in a real shop from here, under a Cerbos rule of its own; and one real app runs in the navigation with our numbers in it |
| **2. They work together** | A4; 7, 8b, 9, 10; P2, P3, P4; 11 (assistants, M1 to M3); then 12 | the three flows of the back office test, a page with both sides, and a project with a navigation of its own. **The branch lands on `main`** |
| **3. When somebody needs it** | A6; certificates; several rows at once; an assistant that changes something without a press (M4) | each is an ordinary pull request, started by a real use |

Between rounds the maintainer sees it running, and what the first use taught changes the
contracts while they are still trials.

What waits for round 3 is a real limit until then. A service whose refresh token changes at
each use, as many accounting systems have it, cannot be used from an action before A6, nor
one that asks for a certificate. If the first company needs one of them, that step moves up.

Round 1 starts with three steps that touch different code: A1 in the runner, B1 in the
project files and policies, and P1 in the web app and the `/shell` answer.

## Decisions for the maintainer

The recommendations of the five specs, in one place. Work starts as if they were taken, and
none of the first steps rests on them.

| | Decision | Recommended | Needed by |
|---|---|---|---|
| 1 | Records do not grow into an app database | yes | round 2 |
| 2 | A project may write its own sign-in script, which holds one connection's secrets | yes | A4 |
| 3 | A project's navigation script runs in a sandboxed frame, not in our page | yes | P4 |
| 4 | An own frontend that can also write gets its own spec later | yes | after round 2 |
| 5 | The stack may store a refresh token that changes, encrypted: a third exception to rule 7 | yes, when a service needs it | A6 |
| 6 | An assistant may ask for an action that allows it, and the person presses | yes | 11 |
| 7 | An assistant may change something small without a press, within a limit: an exception to rule 14 | not yet, decide after real use | M4 |
| 8 | A writing action run from `mb` waits for a press in the browser | yes | M3 |
| 9 | A prepared action can be passed to a colleague who may do it: one step, one press | yes | with M2 |
