# Every part of the screen has a contract and a template, 23 December 2026

A project can use our whole web app, or turn it off and build its own. Between the
two there is little. Someone who likes everything except the side navigation can fill
it from `shell.yml`, colour it with brand settings, and nothing more. To move it to
the top they must rebuild every screen we have.

[Drawn blocks](2026-12-20-drawn-blocks-keep-their-block.md) answer this for charts and
tables: the block is a contract, the drawing is a template, and a project picks one,
tunes it or writes its own. This spec does the same for the frame around the pages,
and says where our best practices live so that they hold whoever draws.

It belongs with [Apps and their contracts](2026-12-23-apps-and-their-contracts.md),
because an app in the navigation makes the navigation matter more. Both land on
`feature/apps`. [The overview](2026-12-23-apps-actions-parts-overview.md) says what must stay true and in which order
this is built.

Status: written for the maintainer's review, and changed after a general and a security
review. P1, P2, P3 and P4 are built on `feature/apps`. D4 holds the measurements of a
project's own drawing, and D8 says what `mb shell preview` tests and what it cannot. Not
built: `template:` for the marks in a block, and an own frontend that can write.

## The design on one page

**The rule.** For each part of the screen a project chooses, on its own and without
touching the others:

| Choice | What the project writes | What it keeps |
|---|---|---|
| **Use ours** | nothing | everything |
| **Turn it off** | `off: true` | the rest of the screen closes up around it |
| **Tune it** | `settings:` | the part, and every later fix |
| **Style it** | a class of its own in [`styles.css`](2026-12-18-page-layouts.md) (`mb help styles`) | the part, its words and behaviour, and every later fix |
| **Draw it** | `template: <its own script>` | the data, access, behaviour, words and tests |
| **Put a screen of its own there** | `screen: {page: ...}`, an HTML app or an app | the navigation, access and address around it |

**styles.css says how a part looks. The layout says where it stands and how wide it
is. Whoever wants another shape draws the part.**

Replacing the whole frontend stays possible, to read. What it takes to let such a
frontend write is at the end, for a spec of its own.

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
| Marks in a block | yes | yes | `template:` is designed, not built | yes, `draw:`, in a sandboxed frame |
| Where a page's parts stand | | a page's `layout:` | `standard`, `fill` | yes, [`layouts/<name>.yml` and `styles.css`](2026-12-18-page-layouts.md) |
| A section, such as Goals | yes, `ui.sections.off` | | | no |
| The front screen of a section, such as Home | with its section | Home's metrics | | no |
| **Side navigation** | no | groups, order, icons, badges, `hide` | `none` | yes, also over the screen (`place: top`), `shell/<name>.js`, in a sandboxed frame |
| **Top bar on a phone** | no | no | no | only its menu, by the same drawing |
| The whole frontend | yes, `ui.enabled` | | | yes, but it can only read |

The bold rows are the gap this spec closed first. The rest gets the same words, so a
project learns the choice once.

## Decisions

### D1. The parts are named, and the list is closed

`shell.yml` gains `parts:`. A part left out is ours, as today, so no project changes.

```yaml
parts:
  nav:
    template: side            # ours: side, none. Or the project's own shell/<name>.js
    settings:
      hide: [resources, help] # also: search, alerts, teams, space, recent
      order: [search, home, teams]
  home: {screen: {page: sales/overview}}
  goals: {screen: {app: planning, screen: targets}}
```

| Part | What it is | Choices |
|---|---|---|
| `nav` | the navigation beside or above the screen, and in the phone's menu | settings, template, own drawing |
| `home`, `catalog`, `goals`, `questions`, `reports` | the front screen of the section | `screen` |

- **A drawing of the project's own takes two more settings.** `template:` names
  `shell/<name>.js` (lower case letters, digits and underscores, a letter first).
  `place` is `side`, the default, or `top`. `size` is in px: the width of a side
  drawing, 56 to 480 and 256 when left out, or the height of a top one, 40 to 120 and
  56 when left out. With `side` or `none` both are refused.

- **A bar over the screen is a drawing of the project's own.** We ship one navigation,
  at the side, so there is no `template: top`: `mb check` refuses it and says to draw
  it, with `template: shell/<name>.js` and `place: top`. `mb help parts nav` has a short
  drawing that passes the preview.

- **`hide` takes a button or list out of the navigation.** Its screen still opens by
  address and from links. `ui.sections.off` keeps its meaning: a section that is off is
  not served at all, and is not in the navigation either.
- **`order` puts lists first:** `search`, `teams`, `home`, `space`, `recent`, `groups`
  and `resources`, usually drawn in that order. The ones named come first, and the rest
  follow as they usually stand.
- **The navigation cannot be off.** Without it nobody can leave a screen. A project with
  one page uses `template: none`: the logo and the account button, no list.
- **Blocks and page layouts keep their own keys,** `template:` and `layout:`, since a
  page file chooses them. The words mean the same everywhere.
- A part we have not named cannot be replaced. The way to get one is a part with a
  contract, never a selector into our markup.

### D2. The navigation is a contract first

Our navigation is put together in the browser today, from the shell's answer, the
person, the open entity, the catalog and one query for each badge. A drawing cannot
repeat that. So the host makes one object, from `GET /api/v1/shell` and what it knows,
and every navigation draws that:

```json
{
  "contract": "trial-1",
  "brand": {"name": "Example Shop", "logo": "/brand/logo.svg", "mark": "/brand/mark.svg"},
  "teams": [{"id": "supply", "label": "Supply"}], "team": "supply", "no_team": "Your space",
  "entries": [
    {"id": "home", "kind": "home", "label": "Home", "icon": "house", "href": "/"},
    {"id": "group:Supply", "kind": "group", "label": "Supply", "open": true, "entries": [
      {"id": "page:products/stock", "kind": "page", "label": "Stock", "icon": "box",
       "href": "/pages/products/stock", "current": "page",
       "count": {"value": 12, "short": "12", "full": "12", "says": "products low on stock"},
       "entries": [{"id": "page:products/stock/late", "kind": "tab", "label": "Late",
                    "title": "Late stock", "href": "/pages/products/stock/late"}]},
      {"id": "app:purchasing/orders", "kind": "app", "label": "Purchase orders",
       "href": "/apps/purchasing/orders",
       "count": {"value": 3, "short": "3", "full": "3", "says": "orders to approve"}}
    ]}
  ],
  "tools": [
    {"id": "search", "label": "Search", "icon": "search", "href": "/search", "shortcut": "/"},
    {"id": "alerts", "label": "Alerts", "icon": "bell", "href": "/inbox"}
  ],
  "compact": false,
  "place": "side"
}
```

- **An entry the person may not open is not in it.** A template cannot show what it was
  never told, and cannot forget to hide it.
- **`entries` holds everything that is a place:** pages with their sub pages and an open
  entity's tabs, guides, the person's own space, resources and apps. `current` is `page`
  for the open one, `section` for one whose screen below it is open and has no entry
  of its own, such as Metrics on a metric's page, and `parent` for what holds the open
  one, such as Guides while a guide is open. The first two are `aria-current="page"` and the last is `"true"`. A chosen team
  filters the groups before the template sees them.
- **An `id` never clashes.** Names from the project follow a prefix (`group:`, `page:`,
  `app:`, `guide:`, `area:`, `folder:`), and so does what a person saved or opened
  (`space:`, `saved:`, `recent:`). The core's fixed rows have their own (`core:`, `resource:`, `guides:`), and Home is `home`.
- **`compact` is resolved in the object.** In a narrow column of icons every group is
  open, and tabs, counts of entries, the pages opened last and the catalog's panels are
  left out. A folder still folds: its icon stands for its pages.
- **A folder stands beside the entries, never around them.** A group's `entries` list
  every page in it, folded or not. An entry in a folder names it in `folder`, and the
  group's `folders` say each one's `id`, `label`, `icon` and whether it is `open`, with
  `current: parent` when it holds the open page and a `dot` when it is folded over a
  count, which a narrow column has none of. So a drawing made before there were folders,
  or one that wants none, still shows every page. `GET /api/v1/shell` is built the same
  way: each entry carries its folder's name and icon, so a folder a person may open
  nothing in is nowhere in the answer. Everyone may open Goals, so Goals alone never
  names a folder, except to an admin.
- **A folder is open while the open page is in it.** Going to a page in another closes
  it. What the person opens or closes by hand holds until they open another address, a
  sub page or another entity included, and only in that tab: nothing of it is stored. An
  entity page's folder is known from the address and the shell's own `[param]` paths, so
  it stays open while the page loads.
- **The pages a person opened last are a section of their own,** `core:recent`, drawn
  like one of their space: the last ordinary pages before the open one, at most five,
  without those the person's space draws above it. So no page is marked twice because of
  it. An entity page is never in it. They come from the visits the home's Recent reads,
  so nobody gets one they may no longer open, and a visitor or an administrator viewing
  as someone gets none.
- **An empty list keeps its place.** `grouped` says the project lists pages or apps in
  groups, and `own_space` that the person's own space is shown, also when the person
  sees nothing in them.
- **`label`, `count` and `says` come ready.** A template writes no words of its own for
  them, so a count is never a bare number to a screen reader. The host fills counts
  after the entries, through the same governed queries as today, since a badge follows
  the page's period and filters.
- **`note` is a word to know before an entry is opened,** such as `Paused` for an app
  somebody paused. It stands at the end of the row, where the count of such an entry would.
  It names no person.
- **Host panels are not entries.** The settings menu, the catalog's trees and a section's
  list belong to the screen that is open. The core draws them: under the entries in
  `side`, as today, and as a column beside the screen for every other navigation.
- **Two things stand outside every template:** the account button, which holds the theme
  and signing out, and the sample data notice. The host draws them below a navigation at
  the side and at the end of one at the top.

`GET /api/v1/shell` gains the app entries the companion spec adds. They are in it only
for a person's own browser session. A declared frontend, an assistant, a visitor on an
open demo and an administrator viewing as someone get no app entry and no count of
one, since a name and a number already tell that a private app exists.

### D3. Our own navigation is a template on that contract

`side` reads the contract, its settings and what the host hands it, and
nothing else. The host hands a link by entry, folding, the team switch and the icons
by name, which the frame's runtime of D4 gives a project's drawing too. It also hands
two things a frame cannot get, as components: the kit's select and the New section
button. A drawing in a frame has `mb.team(id)` for the first, and P4 names an
`mb.tool` for the second. A lint and a test hold that border, as for a block's
template.
Our navigation then proves the contract every day: if it needs something the
contract lacks, the contract gets it, and every project's drawing has it too.

Moving ours is a pull request of its own, with no visible change, that deletes the old
one. The apps spec does not wait for it.

### D4. A project's own drawing runs in a frame

`shell/<name>.js` runs in a sandboxed frame with `allow-scripts` alone, as a drawn block
does, with the kit, theme tokens, fonts, and light and dark. A script in our own page
would run with the person's session, and that rule does not change.

The script is UTF-8, a regular file and at most 262144 bytes, the block script limit.
It travels in the page catalog and in `GET /api/v1/shell`:
`parts.nav = {template, place, size, hide, order, code: {text, sha256}}`, with `place`
and `size` always filled in. A project without a script gets the answer it got before.

| The script gets | The script may ask |
|---|---|
| `Anfra.nav`: the object of D2, which says `place` (`side`, `top` or `menu`) and `compact`, and `settings` (`place`, `size`, `hide`, `order`) | `mb.go(id)`: open an entry |
| `mb.onNav(draw)`: called now and again when any of it changes | `mb.tool(name)`: open search, alerts, help, Settings or New section, or switch light and dark |
| `mb.width` and `mb.height` | `mb.fold(id, open)`, `mb.compact(bool)`, `mb.team(id)`: remembered for the person |
| `mb.icon(name)`: an SVG element for an icon the object names | |

- **It asks by `id`.** The five calls on the right act only after a fresh press inside
  that frame, one act for one press, and only on an id, tool or team in the object last
  sent. Settings and the light and dark switch are tools every object has without
  listing them.
- **A tool only opens or shows something.** After a real press the script chooses which
  act follows, so nothing that writes, signs out or changes access is ever a tool.
  The names are a closed list in `nav.yml`, and a test fails when one is added.
- **The runtime makes the links.** The script marks an element with
  `data-mb-entry="<id>"`, and the runtime gives it the address, its place in the Tab
  order, Enter, `aria-current`, and a new tab on a middle or a modified click, which the
  host opens. The script draws it.
- **Keys and focus cross the border.** The runtime passes `/`, `[`, the command menu's
  keys and Escape to the host. After `mb.go` the focus goes to the new screen, as today.
  The names beside a narrow column of icons are drawn by the host, since a frame
  cannot draw outside itself. So are search, alerts, help and the account menu.
- **What a drawing loses.** The browser's find in page and its own menu on a link may
  not work in the frame as in our page. Neither is measured yet, so the help claims
  nothing about them.
- **Its place is the layout's.** `side` is 56 to 480 px wide, `top` 40 to 120 px high.
  Below 1024 the host's bar has the menu button, and the same script draws `menu`.
- **A script that fails gives ours.** When a script throws (any uncaught error or
  rejection, at any time), or has drawn nothing 2 seconds after it was started, the host
  puts ours in its place, at the side whatever `place` says, and the person goes on
  working, until the script, person, access or view changes. The timer does not run
  while the page or the frame is hidden. Drawn means the body holds something with a
  size. Ours also stands when the frame, the fonts or the brand's pictures have not
  arrived in 20 seconds, or the code that draws them does not load. An administrator
  then reads one line: their own navigation did not start, the standard one is shown,
  and only administrators see this. The screen names no command; `mb help parts nav`
  and `mb shell preview` say why. Everyone else just sees ours.
- **An endless loop can freeze the tab.** In Chrome the frame runs apart and the page
  goes on; in Safari's engine and in Firefox the whole page freezes, timers and all
  (Firefox runs the frame in the page's own process). So the host notes
  in the browser that a script is starting, and clears the note when it has drawn or the
  person leaves the page. Each tab writes its own note and clears no other. A note still
  there later means that start never ended: that load gets ours, and the one after tries
  the drawing again, since a browser also closes tabs on its own. After two such starts
  in a row, with none drawn or given up on between them, ours stands for a day. A loop that starts
  later, in a handler, freezes such a tab each time. The note is tested without a real
  browser: that it outlives a frozen tab is not measured.
- **It is made again** when the person, their access, viewing as someone or the
  script's hash changes, so nothing of one person's navigation is left for the next.
- **Its own document, `GET /nav-frame`, with a tighter policy than a report's:** no
  script from a CDN, no `unsafe-eval`, no data call and no record call. It takes the
  credentials `/report-frame` takes, and its whole policy is `default-src 'none';
  script-src 'unsafe-inline'; style-src 'unsafe-inline' <pinned>; font-src
  <origin>/brand/fonts/ data: <pinned>; img-src data:; connect-src 'none'; frame-src
  'none'; object-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors
  'self'`. `<pinned>` is nothing unless the brand pins a fontsource font, and then that
  package's folder at its version, such as
  `https://cdn.jsdelivr.net/npm/@fontsource-variable/inter@5.1.0/`. The CDN publishes
  what each package is asked for, so naming its host would let a script write to a
  package of its author's. The document the script runs in names the same outside
  folders in a policy of its own.
- **What can still leave.** The frame knows the names and counts of private apps. The
  file is reviewed with the project, and the threat model names what follows.
  Measured on 23 December 2026 in Chrome 159, in Safari's engine on macOS 27 and in
  Playwright's build of Firefox 157.0, each way also without the policy to show that
  it was seen. "Not shown" means that nothing was seen without the policy either, so
  the measurement says nothing about that browser. A worker is not shown in any of the
  three, so no row names it. The sandbox's flags are there to refuse a new window, a
  form, `top` and `parent`; the measurement cannot show that they do, since the run
  without the policy has the same sandbox.

  A pinned font's folder is the one place a request with data in it can go: to the
  CDN, whose logs the script's author does not read.

  | What a script tries | Chrome | Safari's engine | Firefox |
  |---|---|---|---|
  | A request with data in its path or query: fetch, XHR, beacon, socket, image, style, script, frame, `a ping`, `import()` | nothing arrives; one run saw a connection for a frame | nothing arrives | nothing arrives; `a ping` not shown |
  | Sending its own frame elsewhere: `location`, meta refresh, a link | nothing arrives, but the host name is looked up and a connection opened | nothing arrives; a lookup could not be observed | nothing arrives. A link's host name was looked up without the frame's tag (below), and not with it |
  | A new window, `target`, a form, `top` or `parent` | not shown | not shown, but a `_blank` link opens a connection | not shown |
  | `preconnect` | a connection opened | a connection opened | not shown |
  | `dns-prefetch` | the name is looked up: the frame's tag closes nothing here, and `X-DNS-Prefetch-Control: off` as a header neither | not observable: the probe sees no lookups in this engine | the name was looked up without the frame's tag, and not with it; the header closed nothing |
  | A WebRTC lookup, as [measured for reports](../decisions/reports.md) | leaves | not measured | not measured |

  The frame's document carries `<meta http-equiv="x-dns-prefetch-control"
  content="off">`, before the project's look and script. Whether a script can switch
  prefetch on again in Firefox, with a tag of its own, by removing this one or from a
  frame it makes, is not measured, so count on the tag against an accident and not
  against an attempt.

  So a script can send what it knows out in a host name it chooses, in small pieces.
  No policy or sandbox flag closes that, as none closes WebRTC. A browser matches a
  path with an encoded slash against a pinned folder; jsDelivr answers 403 to it.
- **Speed.** The host keeps the space from the first paint, so nothing moves. A drawing
  has the drawn block's budgets, and the frame stays while the person moves around.

### D5. A front screen can be the project's

`screen:` puts a page, an HTML app or an app's screen where a section's front screen
is. `/` can then be
the project's own page, with the navigation, access and address as they were.

- It replaces the front screen alone. `/catalog` can be a page of the project's and a
  metric still opens on our metric screen.
- **The screen opens at its own address:** `/` leads to `/pages/sales/overview`. Filters,
  tabs, links and an app's own paths are written for that address, so the screen works
  as it does everywhere else, and Back does not stop at `/` on the way.
- A team's home stays ours. Choosing a team opens its key numbers and curated list on our
  home screen, whatever `/` shows without one. Where the person's home cannot be read and
  they asked for or remember a team, ours stands, since that team cannot be ruled out.
- A person who may not open the replacement gets our screen, and `mb check` warns when
  its audience is smaller than everyone who sees the section.
- As built, a screen is a page or a screen of an app. An HTML app as a front screen
  waits. `GET /api/v1/shell` names a screen only to a caller who may open it, under
  `parts.screens`, and none for a section that is off, a page while `pages` is off or
  an app's screen while `apps` is off.
- The warning covers what the files say: a page whose audience, or whose parent page's
  audience, is not `everyone` and does not list `viewer`, and an app's screen whose
  permission `viewer` does not hold. A rule of the project's own in Cerbos is not read.
- Search, alerts, saved items and settings are not on the list. They show what is the
  person's own, and no page or app has a contract for that yet. They can be hidden or
  turned off.

### D6. One set of names in CSS, and a clear order

A page, a report, a drawn block, an HTML app, a navigation drawing and an app with a
backend all borrow the same names: tokens (`--mb-*`) and kit classes (`.mb-*`). A maker
writes their own under names without `mb-`.

| Where | How the maker's CSS meets the kit |
|---|---|
| An app or frontend on its own origin | `/brand/app.css` holds the tokens and the kit in cascade layers, `mb.tokens` and `mb.kit`. CSS outside a layer beats one inside, so the maker's always wins, with no `!important` |
| A drawn block, a navigation, a report | as built today: the kit stands first in the frame and the maker's CSS after it. Putting it in layers would change how existing reports look, so it waits for a format change with an upgrade step |
| A page in the project | `styles.css`, checked and served in a layer and a scope of its own, as [Page layouts](2026-12-18-page-layouts.md) (L3) says |

- **The kit never styles a bare element.** It draws only what carries its class, so
  linking it into an existing app breaks nothing there. The kit's test gains this.
- **A class or token is never renamed or removed inside a contract.** This is the rule
  the apps spec has for calls and claims, now for names in CSS.
- **Where we check, and how hard:**

  | Where | A colour or size typed by hand | A class starting with `mb-` that we lack |
  |---|---|---|
  | A block, a navigation or a report in the project | refused, with the token | refused, with the nearest. Built for a navigation |
  | An app of its own | reported by `mb apps preview`, never refused | reported, with the nearest |

  An app's look is its maker's. We say what will not follow the project's colours, and
  leave it there. Built of the second row: the class, against `packages/kit/promise.yml`,
  and the colours typed by hand in the CSS of the app's frames, as `typed_colours`. Not
  built: the report of a size typed by hand.
- **Fonts must answer another origin.** `/brand/fonts/*` allowed only the sandboxed
  frame's `null` origin, so an app would have fallen back to another font without a word.
  They also answer the origin of a declared app (`apps/<name>.yml`) and each of a
  frontend's `origins` (`access/apps.yml`). Another site's ordinary pages cannot load
  them, so a licensed brand font is not offered to them; the files themselves are public.

### D7. Each part keeps its rules in one file

Best practice does not hold when it is written in one place, checked in a second and
taught in a third. Today a rule about the kit can be in its manifest, a check, a
standard and a help topic. The kit already shows the better way: `components.yml` says
what a component is for, what to do and not to do, and the help is written from it.

Each part gets one such file, `packages/parts/<part>.yml`:

```yaml
part: nav
contract: trial-1
gives: nav.schema.json
settings: {hide: {type: list, says: Buttons and lists to leave out}}
templates: [side, none]
outside: [viewing_bar, account, sample_notice, host_panels]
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

`nav.yml` is the first, and `mb help parts nav`, the refusals of `mb check` and the tests
of D8 read it. A test refuses a rule with no check, and a check on a part with no rule.
The docs page and other parts follow once this one has shown the form is right. Where a rule can be built in, it is: the runtime of D4 gives an
entry its keyboard, so a maker cannot forget it.

So the answer to "where does a best practice go" is always one of three, in this order:

1. **Into the contract or the runtime,** if it can be done for the maker.
2. **Into the part's file as a rule with a check,** if it can be tested.
3. **Into the part's file as advice,** marked `checked_by: nobody`, if only a person can
   judge it.

`components.yml` and the block contracts move to this form when they are next changed.

### D8. A template passes the tests ours pass

`mb shell preview` draws the app's front page with the project's own navigation and
entries at 1920, 1280, 768 and 375, in light and dark, and runs the part's rules in a
real browser. Below 1024 it opens the menu first. Each rule's id is the code of its
finding, with the size, the mode, what was measured and what would pass:

| Rule | What it tests |
|---|---|
| `nav.falls_back` | Whether ours stands in the drawing's place, because the script threw, drew nothing or stopped later in the shot, also while the keys are pressed. The finding holds the script's console errors, redacted |
| `nav.every_entry_reachable` | Tab from the start of the navigation stops at every entry and tool of the object, and never goes back up a column or a line. Enter on each opens an address. In the menu a drawing may leave out search, alerts and help: the host's bar beside the menu button has them, and one the drawing does hold is tested as any other. A closed folder passes with a control that has its name, or with every entry in it drawn; that control is not pressed, and one of the same name for something else, such as a group's heading, passes for it. What Tab misses, its order and Enter are a finding each. Enter is pressed in one mode, at the first size beside the screen and the first in the menu |
| `nav.current_marked` | The entry the object says is open carries `aria-current` |
| `nav.everything_fits` | 40 entries with long names and a count of 12,000 are all drawn, and no text is cut off without an ellipsis or a scroll to it. With no entries the script still draws |
| `nav.readable` | Text has a contrast of 4.5:1, or 3:1 when large, and a target is at least 24 px on its short side, 44 at 375. What is behind text in the see-through frame is the column's or the menu's own ground. The browser draws the sizes below 1024 as a touch screen, and a shot where the drawing's frame did not match `(pointer: coarse)` never passes |

- **How the entries change.** The renderer changes the `/api/v1/shell` answer on its way
  to the page. The count is the badge of one of those entries: the renderer also answers
  its metric and its query. The web app has no hook for a test.
- **Whose finding it is.** What the project's drawing does refuses. What ours or the
  host around a drawing does is the core's, is listed and leaves the exit code alone.
- **Who is looking.** The page is read as the stored previews' service account, which is
  no person. So a person's own space, alerts, New section and the entries of apps are
  not in it, and nothing tests them.
- **What the screen beside it shows.** Nothing but the counts is read, so it stands as
  loading in the pictures.
- **What it cannot test.** Whether Enter opens the right screen, only that it opens one.
  The narrow column of icons. For ours, which is given no object to read, what is tested
  is the links it drew.
- **A script that never returns.** The preview's browser runs the frame with the page, so
  nothing in the page answers any more. A heartbeat in a world no script of the page can
  see stops, and after 5 seconds of silence the preview ends that browser, reports
  `nav.falls_back` with "the script did not finish within 5 seconds" and no picture, and
  takes the next shot in a fresh one. `KIT_PREVIEW_SCRIPT_SECONDS`, 2 to 60, set when
  `mb dev up` starts the stack, changes the 5.

It writes the pictures to `.metrics_book/state/kit-preview/nav/`. It is the `kit_preview`
job of `mb kit preview` with the target `_nav`, which no page may be named, on the local
dev stack. `mb check` tests what can be read without a
browser: the setting's names and types, the file, its size, colours, classes and
network calls.

### D9. Making one is a small job

| Command | What it does |
|---|---|
| `mb shell parts` | each part, what the project chose, and what else it could choose |
| `mb shell template new tabs` | writes `shell/tabs.js`: a working navigation of about 40 lines on the contract |
| `mb shell template copy side` | writes `shell/side.js`, a copy of ours to change, whose first line records its source; `mb check` says when ours has changed since |
| `mb shell preview` | the pictures and the tests of D8, on the local dev stack |
| `mb help parts nav` | the contract, settings and rules |

With `--dry-run` over a copy that is there, `copy side` prints what ours would change
in it. Neither `template` command overwrites a file or edits `shell.yml`: both print the line
to add, and both take `--dry-run` and `--json`. Settings come before a copy: a copy
stops getting our fixes, and the help says so.

## Checks

| Code | When | Kind |
|---|---|---|
| `shell.part_unknown`, `shell.setting_unknown` | a name we lack | refused, with the nearest |
| `shell.part_choice` | a choice the part does not have, such as `nav: {off: true}` | refused, with the choices |
| `shell.template_missing` | no such file, a link, over 262144 bytes, or not UTF-8 | refused |
| `shell.template_unsafe` | `fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource`, `sendBeacon`, `RTCPeerConnection`, `localStorage`, `sessionStorage`, `indexedDB`, `document.cookie` or `import` in it, comments that start a line apart | refused |
| `shell.template_literal`, `shell.template_class` | a typed colour, or a typed size in a style property or attribute; an `mb-` class we lack | refused, with the token or class |
| `shell.template_behind` | the first line of a copy names another hash than our shipped drawing has | noted |
| `codeowners.coverage` | `shell/` has a script and no owner | warned |

| `shell.screen_audience` | fewer people may open the replacement than see the section | warned |
| `shell.screen_off` | the section, or the pages or apps the screen needs, is off | warned |

The `shell.template_*` checks read `shell/*.js` alone, never `blocks/`. They help the
maker. The frame and its policy are the boundary.

## Security

| Threat | Answer |
|---|---|
| A navigation script sends the person elsewhere | it opens entries by id, from the object it was given, after a press. The frame may not move our window or open one |
| It shows a false entry, such as "Sign in again", with a field | it can draw anything in its own area, as a drawn block can. A typed value could leave by the lookup named in D4. Sign-in never happens in the app, and the file is reviewed with the project and has an owner |
| It hides that an administrator is viewing as someone, that the data is sample data, or the way to sign out | all three are drawn by the host, outside the frame |
| One person's navigation stays for the next | the frame is made again on every change of person, access or view |
| The navigation tells that a private app exists | app entries only in the person's own browser session (D2) |

`shell/` joins the folders with an owner in `CODEOWNERS`. P1 and P4 get a security review,
and the threat model gains the navigation frame.

## Delivery

On `feature/apps`, beside the steps of the apps spec.

| Step | Needs | What | Proof |
|---|---|---|---|
| **P1** | | The navigation object, app entries in `/shell`, `packages/parts/nav.yml` | an entry a person may not open is absent; a frontend's token, a demo visitor and viewing as someone get no app entry |
| **P2** | P1 | Our navigation as the template `side` | pictures before and after are the same; the lint refuses another import |
| **P3** | P2; the apps spec's B2 for an app's screen | `parts:` with settings and `none`, `screen:` for front screens; `mb shell parts` | one case per refusal; four sizes, light and dark; a team's home |
| **P4** | P2, and the drawn blocks' `mb.tip` | A project's own drawing in its frame; `new`, `copy`, `preview` and the tests of D8 | a drawing with each fault is caught; a crash gives ours; no opening without a press; a change of person; an endless loop, find and link menus in Chrome, Firefox and Safari |

The apps spec's B2 needs P1 alone, and adds its entries there. `/brand/app.css` is built
in B2, in the layers of D6.

## Acceptance

1. A project draws its navigation across the top with a script of its own and
   `place: top`, and turns off the list of metrics and terms with one line. Everything
   else stays.
2. An agent that reads only `mb help parts nav` draws a navigation of its own that
   passes `mb shell preview`, with an app and its count in it.
3. A new kind of entry added to the core later appears in that drawing without a change
   to its script.
4. A project's own page is the home screen, and nothing else about home changed.
5. A project without `parts:` looks and works as before.

## Later: an own frontend that can write

A frontend declared in `access/apps.yml` reads what its person may read and writes
nothing, by [decision](2026-12-09-headless-contract.md) (D9). So a project that replaces
our whole frontend loses actions, records and the framed apps. Changing that moves a
security boundary, so it gets a spec and a review of its own. What the review of a first
draft here found that spec must settle:

- **Asking, not running.** The frontend asks for an action, and the person presses on a
  page of ours that cannot be framed, in their own session. That page must also stand
  against a press meant for another window.
- **Lists, and consent to them.** It names each record type, action and app. Consent
  covers those names, not a scope alone, so a longer list asks again.
- **No path around the page.** Records and actions share one route today, so the kind of
  target decides, not the address.
- **Hosting apps.** A frontend that hosts an app can act in it as its people, also when
  none of them is there, for as long as its grant lives. So an app says which frontend,
  and which permissions there, and never a `sensitive` one by default.

Until then a project gets its own look by drawing the navigation, replacing front screens
and adding apps, inside our shell, where all of it works.

## Decisions for the maintainer

Each has a recommendation, and the spec is written as if it were taken.

1. **A project's navigation runs in a sandboxed frame,** not in our page. In our page it
   would be simpler to write and could do anything the person can. Recommended:
   the frame, as for blocks.
2. **A fully own frontend that can also write comes later,** in its own spec. Recommended,
   because parts and apps give most of the freedom without moving that boundary.
