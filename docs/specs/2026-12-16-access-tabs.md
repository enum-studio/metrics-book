# One page for people, roles and policy tags

Settings gets one page, Access, with four tabs: People, Roles, Policy tags and
Sign-in rules. The list of roles shrinks to the handful people talk about, an
admin can create one in the app, and a person, a role and a tag each lead to
the other two.

Status: approved by Martin on 16 December 2026, with option A for creating a
role and yes to the two other questions. The build is at the end.

## What is wrong today

- **Too many roles.** A project with 20 metric folders can offer 40 or more
  roles in one list of checkboxes. Most come from one line: a record type with
  `owners: true` adds one role for every folder and every parent folder. Each
  restricted domain, policy tag and page audience adds one more.
- **No place for roles.** A role is only a checkbox on a person. Nothing lists
  the roles with what they give and who has them, and none can be made there.
- **Policy tags stand apart.** A tag's page in the catalog already shows the
  roles that see through it and, to an admin, the people. The list of tags does
  not show it, nothing there gives or takes the right, and neither a role nor a
  person leads back to the tag.

## The page

Settings > Access replaces Settings > People. The old address still works.

| Tab | Question it answers | What you do there |
|---|---|---|
| People | Who has access, and what can this person do? | Add, change, suspend, remove, impersonate |
| Roles | What does a role give, and who has it? | Create, edit, add people, delete |
| Policy tags | Who sees the real value, and what do the others see? | Give or take that right |
| Sign-in rules | Who gets in without an invitation? | Add or remove a company domain or group |

Since 23 December 2026 a project with actions has one more tab, Actions, which
only reads: who may do what with each action, how much each time and in total
([what an action can do](2026-12-23-what-an-action-can-do.md)).

- A person, a role and a tag open in the same side panel. Every name in it is a
  link: a person to the role, a role to the tag, a tag to both.
- There is no Invitations tab. An invited person is a person, so "Invited" and
  "No access" are choices in the filter on People.
- Catalog > Policy tags stays. It answers what a tag means and which columns
  carry it. The two pages link to each other.
- A role or a tag may be in the page address. A person's email never is.

## Far fewer roles

A role is now something a person would name: Viewer, Finance lead, Admin.
Everything the project adds by folder, domain or tag becomes a **right with a
scope**, picked in one field each:

| Right | Scope | Stored as, unchanged |
|---|---|---|
| Open data | all, or none | `viewer` |
| Restricted data | one or more domains | `<domain>_viewer` |
| Hidden values | one or more policy tags | `<tag>_reader` |
| Opens and runs | pages, reports, actions, the runs page | the audience's role, `ops_reader` |
| Sets targets for | folders, as a tree | `<folder>_budget_owner` |
| Only these rows | values such as a market | the assignment's attributes |

- A parent folder already covers the folders below it. Picking Sales is one
  choice, not seven, and the tree shows what it includes.
- "All folders" does not exist today without being an admin. It needs one new
  line in the shipped policy.
- A role comes first. Rights a role does not give go "on top of the role" on
  one person.
- The person's panel shows what they can really do and which role or rule gives
  it. It also says which values stay hidden from them. The answer comes from
  Cerbos, not from reading role names. Someone invited has no account to ask
  about yet, so their panel shows the roles the invitation gives and what each
  opens.
- The form ends with "What changes", one line for each right won or lost.
- Roles made by the project and held by nobody are left out, unless the project
  names the role itself, such as a page's audience.
- Nothing in the database is rewritten. An old assignment shows the same access
  in the new words. A role name nobody can explain still shows, as itself.

## Creating a role

In every option git still decides what each right opens, and Cerbos still
decides every request.

| | A. In the app | B. In git | C. The app opens a pull request |
|---|---|---|---|
| What it is | A named set of rights in the database | The same set in `access/roles.yml` | Option B with a form in front |
| Works | at once | after merge and deploy | after merge and deploy |
| Who can | an admin | whoever may merge | an admin, then whoever may merge |
| Trace | an audit row in the same transaction | git history | both |
| Cost | one table, one change to a database function, API, `mb`, form | a file format, a check, `mb` | B, plus a git connection for each host |
| Risk | one edit changes many people at once | an admin needs an agent or a developer | the API holds a token that can write to the repository |

**Chosen: A** (Martin, 16 December 2026). A role made here only groups rights that git already
declares. It opens nothing new, so it is the same kind of decision as giving a
person those rights, and that already lives in the database. C puts a
write token for the repository in the API, which rule 14 of `AGENTS.md` is
there to prevent.

A needs an addition to `docs/decisions/people_access.md`, because "policies
stay in git" must say that a set of rights is not a policy.

### What keeps A safe

1. A set holds only role names that git declares at that moment. `admin` can
   never be in one, so the last-admin rule and impersonation stay as they are.
2. The set's own name never reaches Cerbos. Policies match on name, so a set
   called `salary_reader` would otherwise open the Salary tag. The database
   function `access_person` swaps the set for its rights and passes only those.
3. An assignment points to the set by an id that no policy can match.
4. Creating, changing or deleting a set and its audit row are one transaction.
   The row holds the rights before and after and how many people it changed.
5. The form shows how many people an edit reaches before it is saved. Two
   admins cannot overwrite each other, as with assignments today.
6. A set that someone holds cannot be deleted. The answer says who holds it.
7. A right that git no longer declares opens nothing, and the role says so.
8. Service accounts stay in git and cannot use a set.
9. Row limits stay on the person. A set cannot hold them in the first version.

"Never more than the admin has" needs no rule of its own: only the role `admin`
can change access, and it already has every right. If access is ever delegated
to others, that rule must be added first.

## What it means elsewhere

- **`mb`**: whatever the page can do, `mb` can do too (the table below).
  Writing needs the same one-hour `access:write` sign-in. Role names typed by
  hand still work.
- **API**: the list of roles says where each comes from, its scope and how many
  people hold it. A person's answer holds their rights and the reason for each.
  Both are additions. Writing a role is new.
- **Audit**: three new events for a role: created, changed, deleted. A request's
  audit row keeps the rights it was decided on, so it stays readable after the
  set has changed.
- **Impersonation**: no new rule. It is worked out again at each request, so it
  follows a changed role at once. It stays read only for 15 minutes.
- **Existing projects**: no change to files or assignments. Only "All folders"
  needs `mb access policies sync`, and the form leaves it out until then.
- **Backup**: the new table joins the restore check's list.

### The page and `mb` can do the same

Each pull request below brings both sides.

| On the page | In `mb` |
|---|---|
| People, with what each has on top of the role | `mb access people list` |
| One person: what they can do, and what gives it | `mb access people explain ADDRESS` |
| One person: what they may do with each action, and what is left | `mb access people actions ADDRESS` |
| Each action: which roles may run it, on what and how much | `mb access actions` |
| Add a person | `mb access invitations create` |
| Give or take one role or right, and see what changes first | `mb access give` and `mb access take`, with `--dry-run` |
| Suspend, title, remove | `mb access people suspend`, `mb access title`, `mb access assignments revoke` |
| Roles, and who has each | `mb access roles list` and `show` |
| Create, change or delete a role | `mb access roles create`, `update` and `delete` |
| Policy tags, and who sees each | `mb access tags list` and `show` |
| Sign-in rules | `mb access assignments` |

Impersonation is the one exception. It stays in the browser, as
`docs/decisions/people_access.md` decides.

## The references, and what each one gives us

All from Mobbin, looked up on 16 December 2026.

1. [OpenAI Platform, People and permissions](https://mobbin.com/screens/ee05eb40-68d2-4435-a0fc-24c204df1290):
   tabs on one page, and a mark on the roles that come with the product.
2. [Vanta, Roles](https://mobbin.com/screens/8400994e-19ab-4d82-a42e-72cd23b57d85):
   a role is a name, one sentence and its members.
3. [Airwallex, Role details](https://mobbin.com/screens/20f6cf65-6657-48c5-8ab9-448a58540679):
   a role opens at the side with who has it and its rights by area.
4. [Gusto, Roles with a scope](https://mobbin.com/screens/559fdbe9-986d-4f66-b279-a55fc7e28d7b):
   one right with a scope in place of a role for each scope.
5. [Cloudflare, a policy](https://mobbin.com/screens/368d57f8-cf60-4c0b-93bd-cbf7b0b49812):
   the same idea in a form: pick the right, then where it applies.
6. [Pipedrive, Edit access](https://mobbin.com/screens/684e6e79-f99d-4fba-8b9c-a437cdf4aad3):
   one field for each area when changing one person.
7. [Jira, Create role](https://mobbin.com/screens/c79fa368-7e70-4d65-bcf4-a4266b632b7d):
   "People in this role can", written as sentences, while you make it.
8. [incident.io, a person](https://mobbin.com/screens/2614980d-d79f-40c2-9c08-e21a1e0f9f78):
   names in the panel are links to the next thing.

Left out on purpose: the grid of every role against every right, as in
[StackAI](https://mobbin.com/screens/cdb99363-8bc0-4c12-8127-96b001fae463). It
grows too wide and cannot be read on a phone.

No app we found shows who sees a kind of sensitive value next to its people and
roles. The Policy tags tab is our own.

## Decided

Martin answered on 16 December 2026:

1. An admin creates roles in the app (option A).
2. An admin may give one right straight to a person, on top of the role. The
   People list shows it. Otherwise every exception needs a role of its own, and
   the list of roles grows again.
3. "Sets targets for" offers "All folders" to people who are not admins. It is
   one line in the policy every project gets.

## The build, in small pull requests

Each one works alone. Those marked S change or show access and get a security
review before merge.

1. The API says where a role comes from, its scope, how many hold it, and what
   one person can really do, with reasons. `mb` shows the same. S
2. The Access page with People, the person's panel and Sign-in rules.
3. The new form to change access, with rights and scopes. S
4. The Roles tab and the role's panel, to read and to add or take away people. S
5. The Policy tags tab, with give and take away. S
6. Roles made in the app: table, database function, API, audit and `mb`. S
7. The form to create and edit a role.
8. "All folders" in the shipped policy. S
