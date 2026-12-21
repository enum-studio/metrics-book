# Saved, usage, questions and the usage report

Proposed 30 November 2026, for Martin's review. The design reference is
version 20 of the prototype artifact.

Martin pointed at four Secoda features on 30 November 2026:

- popularity: which things are actually used;
- questions: a smart way to get questions answered;
- bookmarks: like pinning, but filed in folders, with sub-folders;
- an analytics dashboard: data quality, usage and internal adoption.

He asked for simple navigation, for each feature to sit where it fits, and
for a UI that explains itself. Secoda is the inspiration. Each feature here
reuses what Metrics Book already has: pins and recents (home spec), the audit
log, catalog visibility, the quality score and the admin pages.

## Where things go

No new item in the main sidebar.

| Feature | Where people meet it | Where the full list lives |
|---|---|---|
| Saved | The Save button on every resource header; a Saved card on Home | `/saved`, linked from Home and the Save popover |
| Usage | A "Read by 28 people and 4 agents" chip on every resource header; a reads count on catalog rows | The chip's popover |
| Questions | A Questions section on the metric's Definition tab; a "2 questions" chip in the header; a Questions card on Home | `/questions`, linked from Home |
| Usage report | Admins only | `/admin/usage`, in Settings under Workspace, beside Ops |

Each surface explains itself in one line: what it is, and where its numbers
come from. Each empty state says how to fill it.

## Decisions

### S1. One Save button: pinned, or filed in a folder

- The header's Pin button becomes **Save**. It opens a popover with:
  - **Pinned**, which puts the resource on your home, as the home spec's pins
    do;
  - your folders, nested;
  - a field to make a new folder;
  - "Remove from <folder>".
- `P` still pins directly. The button reads "Pinned", "Saved" or "Save".
- Pinning and filing are independent. A pinned metric can also sit in "Board
  pack". A saved item sits in at most one folder.
- Folders are personal and nest three deep. A person has at most 100 folders
  and 500 saved items. Names are unique within their parent.
- **Deleting a folder** moves its items and sub-folders to its parent. It
  can be undone.
- **A saved item you can no longer see** is hidden, not deleted. A removed
  target shows "Moved or removed", as pins do. Superseded by your-space Y3
  (20 December 2026): such an item is left out alike, and deleted once its
  target is gone for everyone.
- **The `/saved` page:**
  - the folder tree sits in the app sidebar while `/saved` is open, under
    Resources and headed Saved: All saved, Pinned, then the folders, and
    New folder (navigation spec N10);
  - the page shows the open folder only, its name as the heading, then its
    sub-folders and items. No tree column, no breadcrumb;
  - each item has a menu: Move to, Remove;
  - on a phone the tree is in the menu drawer, with no folder picker.
  - The URL holds the folder (`?folder=`).
- **Home** gains a Saved card under Recent, with the top-level folders and
  their counts.
- **Data:**
  - new tables `saved_folder` (id, user_id, parent_id, name, position) and
    `saved_item` (user_id, kind, target, folder_id, created_at);
  - a trigger refuses depth over 3 and the caps;
  - the targets reuse `pin`'s CHECKs.
- **Routes:** under `/api/v1/me/saved`, with the pins' rules: own browser or
  `mb-cli` sign-in only, refused during impersonation, audited in the same
  transaction.
- **CLI:** `mb saved --json` lists; `mb saved add|move|remove` changes, with
  the person's sign-in.

This amends the home spec's H2: the pin table and its rules stay; only the
header button changes.

### S2. Usage is counted from the audit log, and no person is named

- **Source:** every data read already passes Cerbos and is written to
  `audit_event` (load-bearing rule 5). A runner job, `jobs/usage.py`, rolls
  those rows up hourly. Nothing new is logged.
- **The door** comes from `audit_event.via`:
  - in the app (web);
  - agents through MCP;
  - API and `mb`;
  - report emails;
  - syncs.

  A service account counts as an agent.
- **Data:**
  - `usage_read` (day, resource_kind, resource_key, principal_kind,
    principal_id, door, team, reads), kept 90 days, for distinct counts.
  - `usage_day` (day, resource_kind, resource_key, door, people, agents,
    reads), kept 400 days.
  - Only the runner's role writes them. The API's role reads them, and no
    route returns a principal id.
- **On every resource header** (metric, dataset, dbt model, source, page,
  report), a chip reads "Read by 28 people and 4 agents". An unused
  resource's chip reads "Not read in 120 days". The chip's popover shows:
  - people, agents and reads in the last 30 days;
  - the rank among its type;
  - reads per week for 13 weeks;
  - reads by door;
  - people by team;
  - one line on how it is counted.
- **Teams with fewer than 3 readers** show as "Other", so a count never
  points at one person.
- **Catalog rows** show the reader count. The filter registry gains
  `reads_30d` (a number, so it can be sorted on "Most read") and
  `unused_90d` (yes or no).
- **Visibility:** usage of a resource shows only to people who may see the
  resource.
- **Quality:** the score stays about quality. `mb quality --json` carries
  `reads_30d` on each gap, so an agent can break ties by use. The usage
  report lists "Read a lot, documented little".

### S3. Questions go to the owner, and verified answers teach the next reader

- **A question** sits on one resource: a metric, dataset, page or report. It
  has a title and an optional body.
- **Routing:** it goes to the business owner (`metric_owner`). Without one,
  it goes to the owning team (the `owner:` tag), and then to the admins. The
  question page says who it went to, and why.
- **Who may see it:** whoever may see its resource. A question on a resource
  you cannot see does not exist for you.
- **Agents ask too.** A new MCP tool, `ask_question`, files a question for
  the signed-in person when the agent cannot answer from the definitions.
  The question shows "asked through Claude". This is the one MCP tool that
  writes, and it writes no definition (rule 6). It gets a security review.
- **Answering:** anyone who may see the question can answer. The assignee,
  the asker or an admin marks one answer as "the answer". The question is
  then Verified. Nobody verifies their own answer unless they are the
  assignee or an admin (decided 30 November 2026, flagged for
  Martin's review).
- **Before posting,** the ask form shows "Answered before": verified
  answers on the same resource.
- **A verified answer** shows on the resource's Questions section and in
  search, for people and for agents. MCP `search` and the metric
  description tools return verified answers, labelled as answers, not
  definitions.
- **"Belongs in the docs":** on a verified answer, this button adds a gap to
  the quality list. The gap is in git, and the section is suggested. An
  agent finds it with `mb quality --fixable --json`, together with the
  answer text.
  - The gap closes when a merged build's commit carries
    `Answers-question: <id>`.
  - It also closes when a person marks it done.
- **Statuses:** Open, Answered, Verified.
- **Notifications:** the asker and the assignee get the existing
  notifications and email.
- **Data:**
  - `question`: id, resource_kind, resource_key, title, body, asked_by,
    asked_via, assignee_kind, assignee, status, docs_state, created_at;
  - `answer`: id, question_id, author, body, created_at, verified_at,
    verified_by.
  - Both are audited. Authors can edit their own text, and admins can
    delete.
- **The CLI:** `mb questions --json` lists, with `--for-me` and `--open`.
  `mb questions answer` posts with the person's sign-in.
- **Where people meet it:**
  - the Definition tab's Questions section, with verified answers first and
    "Ask the owner";
  - the header chip;
  - a Home card, "for you to answer" and "asked by you";
  - `/questions`, with tabs For you, Asked by you, Open and All.

### S4. The usage report sits in Settings, beside Ops

- `/admin/usage`, labelled Usage, in Settings under the Workspace group, next
  to Ops (Martin, 30 November 2026). Ops is about the server. The usage
  report is about the people and agents using it. Ops' own "Usage" section
  is renamed "Server load", so the two never share a name.
- Settings opens from the person's name at the foot of the sidebar. Nothing
  admin-only sits in the main sidebar.
- **Range:** 7, 30 or 90 days, held in the URL.
- **Sections:**
  - **Four numbers:** people who read something (of those with access), active
    agents and service accounts with their MCP reads, searches that found
    nothing, and open questions with the median time to answer.
  - **Reads by door:** weekly, 13 weeks, stacked by door, with a legend.
  - **Read a lot, documented little:** reads times what the quality score
    misses. Each row links to the resource's Quality tab.
  - **Not read in 90 days:** candidates to retire, with their owner.
    Retiring is a pull request.
  - **Searches that found nothing:** the word, how often, when last, and the
    fix, such as "Add churn under Also called on customer retention rate".
  - **Agent tools:** MCP calls by tool, and how many were refused by access
    rules, linked to the audit page.
  - **Teams:** the share of each team that read something, and its most read
    metric.
- **Searches that found nothing** need one new table, `search_miss` (day,
  normalized query, count, door). The search service writes it when a search
  returns no hit. It stores no person. Queries longer than 80 characters are
  dropped. It is kept 90 days, and only admins read it.
- **For agents:** `mb usage --json` returns the same sections with an
  admin sign-in, so an agent can add the missing names in a pull request.
- **Weekly email:** admins get the report by email each Monday, through the
  digest delivery that already exists (Resend), once delivery is live.

## Not in this version

- Shared or team folders. Team homes are team curation's job.
- Naming who read something, on any page. Counts only.
- Usage in the quality score itself (see S2).
- An answer drafted by the app. The app runs no language model; agents
  answer through their person's sign-in if the person posts it.
- Upvotes on questions.

## Security

- **New person-owned tables:** `saved_folder`, `saved_item`, `question` and
  `answer`. Routes check their own credential and are refused during
  impersonation for writes. Every write is audited in its transaction.
- **Usage tables** are derived from `audit_event` by the runner's role. The
  API reads counts only. `usage_read` holds principal ids for 90 days, for
  distinct counts, and is never returned.
- **`search_miss`** holds query text, which can contain names. It is
  admin-only, kept 90 days, and capped at 80 characters.
- **MCP `ask_question`** is a new write tool. It is bound to the signed-in
  person, rate-limited, and gets a security review.
- **`docs/security/threat_model.md`** gains the new tables, routes and the
  MCP tool.

## Waves

| Wave | Area | Work |
|---|---|---|
| A | apps/api | Tables and migrations; saved, questions, usage report services and routes; `search_miss` in the search service; MCP `ask_question` and answers in search; authorization and security tests |
| B | stack/runner | `jobs/usage.py`: the rollups from `audit_event`, with 90 and 400 day retention |
| C | apps/cli | `mb saved`, `mb questions`, `mb usage`; `reads_30d` and question gaps in `mb quality`; the `Answers-question:` trailer at build |
| D | apps/web | The Save button and `/saved`; the usage chip, popover and catalog counts; Questions on the Definition tab, Home and `/questions`; `/admin/usage` in Settings |

B needs A's tables. C needs A's routes. D builds against A's shapes. A gets
a security review.
