# Sidebar and home

mb writes this file and `mb upgrade` rewrites it, so never edit it by hand.
Read it before you change the sidebar, another part of the screen, the home, a team's key numbers, the web app's sections or how long it keeps an answer.

Name a page's sidebar icon with `icon` on its `shell.yml` entry, beside `badge`:
`{page: partners/cost, icon: coins, badge: number_of_orders}`. The value is a
lucide.dev icon name in kebab-case from the list in
`metrics_book/assets/shell_icons.json`; a page without `icon` keeps the icon
guessed from its path. `mb check` refuses another name with `pages.unknown_icon`
and the nearest allowed names.
Put a long group's pages in folders: an entry of `pages:` may be
`{folder: Orders, icon: package, pages: [...]}`, whose `pages` take every entry
a group takes but no folder. Only the folder of the open page stands open; one a
reader opens or closes by hand stays so until they open another address, in that
tab. One whose pages a reader may not open is not in their menu, and Goals alone
in a folder stands outside it for everyone but an admin. A page keeps its
address, and its group decides its access policy and its layout as before.
`mb check` refuses an empty folder (`pages.folder_empty`), a folder in a folder
(`pages.folder_nested`), two of one name in a group (`pages.folder_repeated`),
one in the book's group (`pages.folder_in_book`) and an entry listed twice in a
group with folders (`pages.listed_twice`, a warning without).
List the home's key numbers under `home: {metrics: [...]}` in `shell.yml`,
as `dataset.metric` names in the order they show, at most 8. The home shows
each as a tile with its value, change on last year and trend, skipping one
the reader may not see. Without the list it shows the `tier:north_star`
metrics. `mb check` refuses an unknown or hidden metric
(`shell.home_metric_unknown`, with the nearest name), a repeat
(`shell.home_metric_repeated`) and more than 8
(`shell.home_metrics_too_many`).
A team's own key numbers go under `home.teams` in `shell.yml`:
`teams: [{team: partnerships, metrics: [dataset.metric, ...]}]`, one entry per
team, with the same rules and refusals as `home.metrics` at the team's path.
The team is a role named on `teams:` of a group; `mb check` refuses another
(`shell.home_team_unknown`, with a close team name or how to declare it) and
a team listed twice (`shell.home_team_repeated`). A team's list leads the home
of whoever picks the team in the sidebar. With no team picked, the person's
first team in `shell.yml`'s order leads, never another team. The title names
the team, and each number is one the reader may see. Before it comes a list an admin
curated on the team's home (`mb curation teams view ROLE`), and before that a
person's own pins. `home.metrics` is for a reader in no team, a team with no
list and the demo's visitor. `mb curation home --json` gives each curated team's
`key_numbers`. Declaring a team's list in `shell.yml` is a definition change;
changing its curated list is curation: only when a person tells you.
`shell.yml`'s `ui` block says which web app sections are served. Edit it with
`mb shell ui on|off`, `mb shell sections off|on <section>...` and
`mb shell links set <kind> <https template>|--none` (also `unset`); `--dry-run`
shows the diff and `--json` the before and after. A section that is off
hides screens only: groups and the home stay valid, and a link into it goes to
the kind's template or nowhere. A refusal (`shell.link_placeholder`,
`shell.link_not_https`) names what to change. `mb shell --help` lists the
sections and link kinds.
`parts:` in `shell.yml` chooses each part of the screen; a part left out is
ours. `nav: {template: side|none, settings: {hide: [...], order: [...]}}`
is the navigation. `hide: [recent]` takes out the last ordinary pages a person
opened. A navigation of the project's own is `template: shell/<name>.js`: read
`mb help parts nav` first, start with `mb shell template new <name>`, name an
owner for `/shell/` in `CODEOWNERS`, and on the running dev stack run `mb shell
preview --json`: it shoots the navigation and tests keys, fit, contrast and
targets, that a closed folder has a control with its name or its pages drawn,
and says why a script did not start (`nav.falls_back`). `home`, `catalog`,
`goals`, `questions` and `reports` take
`{screen: {page: <page path>}}` or `{screen: {app: <name>, screen: <screen>}}`
as the section's front screen; who may not open it gets ours. `mb shell parts`
lists what is chosen and what else can be, `mb help parts nav` the settings
and rules. `mb check` refuses another name or choice (`shell.part_unknown`,
`shell.setting_unknown`, `shell.part_choice`) and warns when fewer people may
open a screen than see the section (`shell.screen_audience`) or when what it
needs is off (`shell.screen_off`).

Set how long the web app shows an answer it already read, after a reload or
a return to the page, without asking the API again: `cache: {fresh_seconds:
300}` in `shell.yml`, 0 to 3600, default 300. Each answer is kept per page,
filter values and reader, in that browser tab only. A publish, a catalog
sync, a deploy or a change to the reader's own access ends the window
within a minute: the tab checks `GET /api/v1/cache` every minute and on
returning to it. A screen with a window of its own asks again after every
reload. Lower it for numbers people watch move; 0 asks every time.
`mb check` refuses a value outside the range.
