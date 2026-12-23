# Every part of the screen has a contract and a template, 23 December 2026

A project can use our whole web app, or turn it off and build its own. Between the
two there is little. Someone who likes everything except the side navigation can fill
it from `shell.yml`, colour it with brand settings, and nothing more. To move it to
the top they must rebuild every screen we have.

[Drawn blocks](2026-12-20-drawn-blocks-keep-their-block.md) solved this for charts and
tables: the block is a contract, the drawing is a template, and a project picks one,
tunes it or writes its own. This spec does the same for the frame around the pages,
and says where our best practices live so that they hold whoever draws.

It belongs with [Apps and their contracts](2026-12-23-apps-and-their-contracts.md),
because an app in the navigation makes the navigation matter more. Both land on
`feature/apps`.

Status: written for the maintainer's review. Nothing here is built.

## The design on one page

**The rule.** For each part of the screen a project chooses, on its own and without
touching the others:

| Choice | What the project writes | What it keeps |
|---|---|---|
| **Use ours** | nothing | everything |
| **Turn it off** | `off: true` | the rest of the screen closes up around it |
| **Tune it** | `settings:` | the part, and every later fix |
| **Pick another of ours** | `template: top` | the same |
| **Draw it** | `template: <its own script>` | the data, access, behaviour, words and tests |
| **Put a screen of its own there** | `screen: {page: ...}`, an HTML app or an app | the navigation, access and address around it |

Replacing the whole frontend stays possible, and D8 makes it a full one.

**The border.** Look, layout and motion are free. Five things are not, in any choice:

1. **Access.** What a person may see and do is decided by the api.
2. **Numbers and their words.** The value, its short and full text, unit, name and
   what is withheld come from the contract.
3. **Asking before something is sent,** and the audit row after.
4. **Honest notices:** viewing as someone else, offline, late data, a failed block,
   the sample data notice, and which app a screen belongs to.
5. **Being usable by everyone:** keyboard, focus, contrast, screen readers and the
   four screen sizes.

The first four are kept by the core drawing or deciding them itself. The fifth is
kept by tests that run on a project's template as they run on ours.

## What a project can choose today

| Part | Off | Settings | Other template | Own drawing |
|---|---|---|---|---|
| Colours, fonts, corners, density | | yes, `brand:` | palettes | no, by [decision](../decisions/brand.md) |
| Marks in a block | yes | yes | yes | yes, in a sandboxed frame |
| Where a page's parts stand | | a page's `layout:` | `standard`, `fill` | project layouts and `styles.css` are [designed](2026-12-18-page-layouts.md), not built |
| A section, such as Goals | yes, `ui.sections.off` | | | no |
| The front screen of a section, such as Home | with its section | Home's metrics | | no |
| **Side navigation** | no | groups, order, icons, badges | no | **no** |
| **Top bar on a phone** | no | no | no | **no** |
| The whole frontend | yes, `ui.enabled` | | | yes, but it can only read (D8) |

The bold rows are the gap this spec closes first. The rest gets the same words, so a
project learns the choice once.

## Decisions

### D1. The parts are named, and the list is closed

`shell.yml` gains `parts:`. A part left out is ours, as today, so no project changes.

```yaml
parts:
  nav:
    template: side            # ours: side, top. Or the project's own shell/<name>.js
    settings:
      resources: false        # no list of metrics, terms and models
      order: [search, home, groups]
  bar: {settings: {title: section}}
  home: {screen: {page: sales/overview}}
  goals: {screen: {app: planning, screen: targets}}
```

| Part | What it is | Choices |
|---|---|---|
| `nav` | the navigation beside or above the screen, and in the phone's menu | all but `off` and `screen` |
| `bar` | the bar over the screen below 1024 | settings |
| `search`, `alerts`, `help`, `teams` | their buttons and menus in the navigation | off |
| `home`, `catalog`, `goals`, `questions`, `reports` | the front screen of the section | off with the section, `screen` |

- **`nav` cannot be off.** Without it nobody can leave a screen. A project with one
  page uses `template: none`, a core template that draws the logo and the account
  menu alone.
- **`ui.sections.off` keeps its meaning.** A section that is off is not served. A
  part that is off is a button nobody sees, and its screen still opens by address.
- **Blocks and page layouts keep their own keys,** `template:` and `layout:`, since a
  page file chooses them. The words mean the same everywhere.
- A part we have not named cannot be replaced. The way to get one is a part with a
  contract, never a selector into our markup.

### D2. The navigation is a contract first

Our navigation is put together in the browser today, from the shell, the brand, the
person, the catalog tree and one query for each badge. A drawing cannot repeat that.
So the api answers it whole, in `GET /api/v1/shell/nav`, decided for the person:

```json
{
  "contract": 1,
  "brand": {"name": "Example Shop", "logo": "/brand/logo.svg", "mark": "/brand/mark.svg"},
  "entries": [
    {"id": "home", "kind": "home", "label": "Home", "icon": "house"},
    {"id": "supply", "kind": "group", "label": "Supply", "entries": [
      {"id": "products/stock", "kind": "page", "label": "Stock", "icon": "box",
       "count": {"value": 12, "short": "12", "full": "12", "says": "products low on stock"}},
      {"id": "app:purchasing/orders", "kind": "app", "label": "Purchase orders",
       "count": {"value": 3, "short": "3", "full": "3", "says": "orders to approve"}}
    ]}
  ],
  "tools": ["search", "alerts", "help", "account"]
}
```

- An entry the person may not open is not in the answer. A template cannot show what
  it was never told, and cannot forget to hide it.
- `label`, `count` and `says` come ready. A template writes no words of its own for
  them, so a count is never a bare number to a screen reader.
- Counts may arrive after the entries, so the navigation never waits for a query.
- `id` is the name of an entry. Which one is current, and which groups are open, is
  the host's to say, as it holds the address and what the person chose last time.
- The route joins the published contract, so an own frontend, a phone app or an
  assistant reads the same navigation.

### D3. Our own navigation is a template on that contract

`side` and `top` read the contract, their settings and the kit, and nothing else. A
lint and a test hold that border, as for a block's template. Our navigation then
proves the contract every day: if it needs something the contract lacks, the
contract gets it, and every project's drawing has it too.

The first pull request moves today's navigation onto the contract with no visible
change and deletes the old one.

### D4. A project's own drawing runs where a drawn block runs

`shell/<name>.js` runs in a sandboxed frame without `allow-same-origin`, with the
drawn block's runtime: kit, theme tokens, fonts, `mb.tip` and light and dark. A script
in our own page would run with the person's session, and that rule does not change.

| The script gets | The script may ask |
|---|---|
| `Anfra.nav`: the contract of D2, `current`, `open`, `place` (`side`, `top` or `menu`), `compact`, `settings` | `mb.go(id)`: open an entry |
| `mb.onNav(draw)`: called again when any of it changes | `mb.tool("search")`: open search, alerts, help or the account menu |
| `width` and `height` | `mb.fold(id, open)`, `mb.compact(true)`: remembered for the person |

- **It asks by `id`, never by address.** The host opens an entry only if it is in the
  answer it sent.
- **Menus are the host's.** Search, alerts, the account and theme open over the
  screen, drawn by the core, since a frame cannot draw outside itself.
- **A real link stays a real link.** The runtime gives an element marked
  `data-mb-entry` its role, its place in the Tab order, Enter, a middle click for a new
  tab, and `aria-current`. The script draws it.
- **Its place is the layout's.** `side` is 56 to 480 px wide, `top` 40 to 120 px high.
  Below 1024 the host's bar has the menu button, and the same script draws `menu`.
- **It cannot take the app down.** When a script throws, or has drawn nothing after 2
  seconds, the host puts our `side` in its place, says so in the console and in
  `mb ops`, and the person goes on working.
- **Speed.** The host keeps the space from the first paint, so nothing moves. A drawing
  has the drawn block's budgets, and the frame lives as long as the tab.

### D5. A front screen can be the project's

`screen:` puts a page, an HTML app or an app's screen where a section's front screen
is. `/` can then be the project's own page, with the navigation, access and address as
they were.

- It replaces the front screen alone. `/catalog` can be a page of the project's and a
  metric still opens on our metric screen.
- A person who may not open the replacement gets our screen, and `mb check` warns when
  its audience is smaller than everyone who sees the section.
- Search, alerts, saved items and settings are not on the list. They show what is the
  person's own, and no page or app has a contract for that yet. They can be turned
  off, and an own frontend can draw them (D8).

### D6. One stylesheet contract, with layers

A page, a report, a drawn block, an HTML app, a navigation drawing, an app with a
backend and an own frontend all borrow the same names:

| Layer, lowest first | Holds | Who writes it |
|---|---|---|
| `mb.tokens` | `--mb-*`: colour, type, space, corners, in light and dark | the core and the project's `brand:` |
| `mb.kit` | `.mb-*`: table, card, button, field, label, heading, legend | the core |
| the maker's own CSS | anything | the maker, under names without `mb-` |

- **The maker's CSS always wins over the kit,** since a layer is weaker than CSS outside
  it. Nobody needs `!important` or a longer selector to change a button.
- **The kit never styles a bare element.** It draws only what carries its class, so
  linking it into an existing app breaks nothing there.
- **A class or token is never renamed or removed inside a contract.** This is the rule
  the apps spec has for calls and claims, now for names in CSS.
- **Where we check, and how hard:**

  | Where | A colour or size typed by hand | A class starting with `mb-` that we lack |
  |---|---|---|
  | A block, a navigation or a report in the project | refused, with the token | refused, with the nearest |
  | An app or a frontend of its own | reported by `mb apps verify` and `preview`, never refused | reported, with the nearest |

  An app's look is its maker's. We say what will not follow the project's colours, and
  leave it there.
- `/brand/app.css` is that file for a page on another origin. Its fonts must answer
  such an origin too: today `/brand/fonts/*` allows only the sandboxed frame's `null`
  origin, so an app would fall back to another font without a word. The fonts are
  public, so they answer `*`.

### D7. Each part keeps its rules in one file

Best practice does not hold when it is written in one place, checked in a second and
taught in a third. Today a rule about the kit can be in its manifest, a check, a
standard and a help topic. The kit already shows the better way: `components.yml` says
what a component is for, what to do and not to do, and the help is written from it.

Each part gets one such file, `packages/parts/<part>.yml`:

```yaml
part: nav
contract: 1
gives: nav.schema.json
settings: {resources: {type: boolean, default: true, says: List metrics, terms and models}}
templates: [side, top, none]
sealed: [viewing_bar, account]
rules:
  - id: nav.every_entry_reachable
    says: Every entry can be reached and opened with the keyboard.
    why: A person who cannot use a mouse has no other way out of a screen.
    checked_by: preview
  - id: nav.count_has_words
    says: A count carries the contract's words for a screen reader.
    why: A bare 3 says nothing.
    checked_by: preview
```

From that one file come the types a script is written against, `mb help parts nav`, the
page in the docs, the refusals of `mb check`, the tests of D9 and the starter that
`mb shell template new` writes. A test refuses a rule with no check, and a check on a
part with no rule. Where a rule can be built in, it is: the runtime of D4 gives an
entry its keyboard, so a maker cannot forget it.

So the answer to "where does a best practice go" is always one of three, in this order:

1. **Into the contract or the runtime,** if it can be done for the maker.
2. **Into the part's file as a rule with a check,** if it can be tested.
3. **Into the part's file as advice,** marked `checked_by: nobody`, if only a person can
   judge it.

`components.yml` and the block contracts move to this form when they are next changed.

### D8. An own frontend becomes a whole one

A frontend declared in `access/apps.yml` can read everything its person may read and
write nothing. It cannot run an action, leave a note or open one of the project's
apps. With apps in the picture that is too little: replacing our frontend would mean
losing them. Three additions, each listed in the file and denied when left out:

```yaml
apps:
  - name: portal
    redirect_uris: [https://portal.example.com/auth/callback]
    origins: [https://portal.example.com]
    scopes: [metrics:read, offline_access, records:write, actions:ask, apps:open]
    records: [product_note]
    actions: [approve_order]
```

- **Records.** It may write the record types it lists, as the person, with the same
  checks, history and audit row as our screen.
- **Actions.** It asks and does not run. `POST /api/v1/actions/{name}/requests` stores
  the exact key and values and answers an address on the stack, `/confirm/{id}`. The
  person sees what will be sent and presses, in their own session, and returns to the
  frontend, which follows the send. This is the path an assistant's request takes in
  the apps spec (D14). `/confirm` is always served, as `/consent` is.
- **Apps.** `@metrics-book/host` is the frame, the handshake and the bridge our own
  shell uses, with no look of its own. A frontend mounts an app with it and draws the
  states itself. An app's file names the frontends it lets in, `hosts: [portal]`. The
  token of D3 there is then given to that frontend for that person, names the
  frontend in a `host` claim, and the app adds its origin to `frame-ancestors`. An
  action such an app asks for goes through `/confirm` too.

Search, the navigation of D2, goals and pages are read as today. Alerts, saved items
and follows stay with the person's own session until someone needs them elsewhere.

### D9. A template passes the tests ours pass

`mb shell preview` draws the project's navigation with the project's own entries at 1920,
1280, 768 and 375, in light and dark, and runs the part's rules in a real browser:

- every entry and tool is reached with Tab and opened with Enter, in reading order;
- the current entry is marked, also for a screen reader;
- 40 entries with long names, no entries, and a count of 12,000 all fit or scroll;
- text has a contrast of 4.5:1, and a target is at least 24 px, 44 on a touch screen;
- a script that throws, or draws nothing, gives our navigation.

It writes the pictures, and one line for each rule that failed with what would pass. It
runs on the same server as page previews. `mb check` tests what can be read without a
browser: the setting's names and types, the file, its size, colours, classes and
network calls.

### D10. Making one is a small job

| Command | What it does |
|---|---|
| `mb shell parts` | each part, what the project chose, and what else it could choose |
| `mb shell template new tabs` | writes `shell/tabs.js`: a working navigation of about 40 lines on the contract |
| `mb shell template copy side` | a copy of ours to change, which records its source; `mb check` says when ours has changed since |
| `mb shell preview` | the pictures and the tests of D9 |
| `mb help parts nav` | the contract, settings and rules |

Settings come before a copy: a copy stops getting our fixes, and the help says so.

## Checks

| Code | When | Kind |
|---|---|---|
| `shell.part_unknown`, `shell.setting_unknown` | a name we lack | refused, with the nearest |
| `shell.part_choice` | a choice the part does not have, such as `nav: {off: true}` | refused, with the choices |
| `shell.template_missing`, `shell.template_unsafe` | no such file; a network call, storage or an import in it | refused |
| `shell.template_literal`, `shell.template_class` | a typed colour or size; an `mb-` class we lack | refused, with the token or class |
| `shell.template_behind` | ours changed since the copy | noted, with the difference |
| `shell.screen_audience` | fewer people may open the replacement than see the section | warned |
| `apps.host_unknown` | `hosts:` names no declared frontend | refused, with the nearest |
| `access.app_write_unlisted` | a write scope with no list beside it, or a list without its scope | refused |

## Security

| Threat | Answer |
|---|---|
| A navigation script sends the person elsewhere | it opens entries by id, from the answer it was given; the frame may not navigate the window, open a window or reach the network |
| It shows a false entry, such as "Sign in again" | it can draw any text, as a page's text can. It has no field the host reads, sign-in never happens in the app, and the file is reviewed with the project |
| It hides that an administrator is viewing as someone | that bar is above the frame, outside its reach |
| It hides the way to sign out | the account menu must be reachable (D9), and the browser's address `/settings` always works |
| An own frontend is taken over | it can write the record types and open the apps it lists, as people who visit it. It cannot run an action without the press on our page, or read an administrator's screens |
| A person is tricked into pressing Confirm | `/confirm` cannot be framed, names the frontend that asked, shows every value, and works only in the session of the person who asked |

`shell/` joins the folders with an owner in `CODEOWNERS`. D8 moves trust boundary B1 and
gets its own security review.

## Delivery

On `feature/apps`, beside the steps of the apps spec.

| Step | Needs | What | Proof |
|---|---|---|---|
| **P1** | | The nav contract and route, `packages/parts/nav.yml`, our navigation as the template `side` | pictures before and after are the same; the lint refuses another import; an entry a person may not open is absent |
| **P2** | P1 | `parts:` with off, settings, the templates `top` and `none`, `screen:` for front screens; `mb shell parts` | one case per refusal; four sizes, light and dark |
| **P3** | P1 | A project's own drawing in its frame; `new`, `copy`, `preview` and the tests of D9 | a drawing with each fault is caught; a crash gives ours; the sandbox's security tests |
| **P4** | the apps spec's B2 | `@metrics-book/host`, `hosts:`, and records and actions for own frontends | an unlisted app, record or action is refused; `/confirm` under another person's session is refused; the example frontend runs all three |

P1 comes before the apps spec's B2, which puts apps in the navigation: one of them has
to build on the other, and the contract is the better ground. `/brand/app.css` is
built there, in the layers of D6.

## Acceptance

1. A project moves its navigation to the top with one line, and turns off the list of
   metrics and terms with another. Everything else stays.
2. An agent that reads only `mb help parts nav` draws a navigation of its own that
   passes `mb shell preview`, with an app and its count in it.
3. A new kind of entry added to the core later appears in that drawing without a change
   to its script.
4. A project's own page is the home screen, and nothing else about home changed.
5. The example frontend, with our web app off, shows a page, saves a note, asks for an
   action and opens an app.
6. A project without `parts:` looks and works as before.

## Decisions for the maintainer

Each has a recommendation, and the spec is written as if it were taken.

1. **A project's navigation runs in a sandboxed frame,** not in our page. In our page it
   would be simpler to write and could do anything the person can. Recommended:
   the frame, as for blocks.
2. **Own frontends may write the records they list and ask for actions** (D8). Until now
   they only read. Recommended, and last, so it can wait.
