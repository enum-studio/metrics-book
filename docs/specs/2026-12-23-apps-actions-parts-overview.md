# Apps, actions and parts: what must stay true, 23 December 2026

Three specs belong together and land on one branch:

- [Apps and their contracts](2026-12-23-apps-and-their-contracts.md): tools with their own
  backend in the navigation, and pages that combine both.
- [What an action can do](2026-12-23-what-an-action-can-do.md): create, read, update and
  delete at any service, with fine rights.
- [Parts and templates](2026-12-23-parts-and-templates.md): change, turn off or redraw one
  part of the frontend.

This page is the one to read first. It says what Metrics Book is for, what in these specs
could hurt that in two years, the rules that prevent it, and the order to build in.

## What Metrics Book is for

First, governed numbers from one semantic layer, for people and for agents. Second, acting on
them. Third, room for a company's own tools around both. When two of these pull against each
other, the lower number wins.

## Five rules, each with a test

1. **The arrows point one way.** The semantic layer knows nothing of pages. Pages know nothing
   of apps. Actions know nothing of apps apart from one kind of target. Apps stand on all of
   them. *Test: an import rule, and the suites for metrics, pages, exports, alerts and MCP pass
   with the apps code switched off.*
2. **It costs nothing when it is not used.** A project with no app, handler or template of its
   own has the same requests, the same first download, the same browser policy and the same
   processes as today. *Test: a count of each on the example project, before and after.*
3. **A number has one home.** A metric comes from the semantic layer and nowhere else. An
   outside value is always called live and named for its app, and becomes a metric only through
   a feed and a model. *Test: a live value has a type of its own in the code, which no metric
   card, total, target, alert or export accepts.*
4. **The rest stands when an app falls.** An app that is down, slow or taken over can spoil its
   own screen or column. *Test: every page, export, alert and assistant answer with all apps
   stopped, and with one that never answers. A slow handler delays no load, alert or report.*
5. **Each thing has one owner.** An order lives in the app that makes orders, a note in our
   records, a definition in git. No two of them are kept in step. *Review: a pull request that
   copies an object both ways is refused.*

## What could haunt us, and what we do about it

| The risk | How it would show | What we do |
|---|---|---|
| **Too many promises** | seven app contracts, parts, methods: each must work for years, and none can be changed | a contract is a **trial** until two different apps, or two projects, have used it. A trial may change in any release, with a note. Then the rule that it only grows applies |
| **We become an app builder** | a request for states, approvals, forms with lines, a database | the "What we do not become" list. If it has a life of its own, it is an app's, and the starter makes one cheap |
| **Numbers that nobody defined** | live columns spread, since they are quicker than a model | rule 3, and `mb check` notes a live column that three pages use, with the feed to make instead |
| **Projects stuck on old versions** | own templates, scripts and policies that break on an upgrade | they use named contracts and never our markup or code; each has a test, and `mb upgrade` runs them before it changes anything |
| **Nobody can say who may do what** | policies with conditions, in many files | Access shows each action and permission with its roles, and says "with a condition" and the policy's own description where one narrows it. `mb actions can` answers for one case |
| **A leak we cannot stop quickly** | an app is taken over on a Sunday, and git needs a review | an administrator can **pause** an app or a connection at once, with an audit row. It can only take away. Starting it again is the same press, and removing it is a change in git |
| **An app that cannot leave** | its data and rights are everywhere | removing its file ends its tokens, work and frame. Its history in the audit log stays, and its feed's tables stay until somebody drops them |
| **A branch that never lands** | months beside `main` | `main` is merged in at least every other day, and the branch lands after round 2, not after everything |

## Two ways of doing a thing is one too many

When these land, the following are the only ways, and the text that teaches another goes:

| To | The way |
|---|---|
| draw something of your own | a template on a contract, in a frame |
| change something elsewhere | an action |
| bring outside data in for good | a feed, or a pipeline where the source is no app of ours |
| show an outside fact now | a live column, figure or view |
| decide who may | roles, and a Cerbos policy where roles are not enough |
| sign in to a service | a connection |

A proposal for another way must say which of these it replaces.

## Order: three rounds

All of it is designed, so that nothing built first has to be undone later. Not all of it is
built at once.

| Round | Steps | It is done when |
|---|---|---|
| **1. One action and one app, for real** | A1, A2, A3, A5; P1, B1, B2, B3, 8 | somebody creates a product in a real shop from here, under a Cerbos rule of its own; and one real app runs in the navigation with our numbers in it |
| **2. They work together** | A4 with own scripts; 7, 8b, 9, 10; P2, P3, P4 | the three flows of the back office test, a page with both sides, and a project with a navigation of its own. **The branch lands on `main`** |
| **3. When somebody needs it** | A6; the named methods for certificates and AWS; several rows at once; 11 (assistants) | each is an ordinary pull request, started by a real use |

Between rounds the maintainer sees it running, and what the first use taught changes the
contracts while they are still trials. Round 3 blocks nobody: a script (A4) can already sign
with a certificate's key or for AWS where the service allows it in a header, and most
services with a refresh token keep the same one, which is an ordinary secret for `script`.

Round 1 starts with three steps that touch different code: A1 in the runner, B1 in the
project files and policies, and P1 in the web app and the `/shell` answer.

## Decisions for the maintainer

The recommendations of the three specs, in one place. Work starts as if they were taken, and
none of the first steps rests on them.

| | Decision | Recommended | Needed by |
|---|---|---|---|
| 1 | Records do not grow into an app database | yes | round 2 |
| 2 | A project may write its own sign-in script, which holds one connection's secrets | yes | A4 |
| 3 | A project's navigation script runs in a sandboxed frame, not in our page | yes | P4 |
| 4 | An own frontend that can also write gets its own spec later | yes | after round 2 |
| 5 | The stack may store a refresh token that changes, encrypted: a third exception to rule 7 | yes, when a service needs it | A6 |
| 6 | An assistant may ask for an action that allows it, and the person presses | yes | 11 |
