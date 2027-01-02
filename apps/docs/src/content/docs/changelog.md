---
title: Changelog
description: What each release of Metrics Book changes, newest first, and what an existing project must do to upgrade.
---

Each release gets an entry here, newest first, with what it adds, what it changes and what an existing project must do to upgrade. Before a release is tagged, `release.py prepare` writes its entry from merged pull requests for review. The release workflow uses that reviewed entry for the GitHub release and what `mb upgrade` shows. Metrics Book follows [semantic versioning](https://semver.org): a change an existing project would fail is a major version (below 1.0, a minor one, such as 0.1 to 0.2), with an `mb upgrade` migration. The [design](https://github.com/enum-studio/metrics-book/blob/main/docs/specs/2026-10-25-open-data-stack.md) describes every phase in full, with the reasons behind each decision.

## Unreleased

Nothing yet.

## 0.11.0 (2027-01-02)

Project format 7. To upgrade: `mb upgrade 0.11.0`.

This is a breaking change.

- **`mb check` refuses an average of averages.** The average of several rates weighs a small group as much as a large one, so it looks right and is wrong. A metric, measure or dimension in AQL that averages or sums a ratio, an average or a median is now refused (`semantic.average_of_averages`). An average of totals, such as the average day, is still fine, and so are the highest, the lowest and the median of several ratios, and money per row such as an amount without VAT or in another currency. It cannot see a rate that a model or an `@sql` field has already worked out, except an `@sql` dimension that is one division of two columns.
- **Upgrade notes.** Run `mb check` on the new version before you deploy it. For each metric it refuses, divide the total of the top by the total of the bottom, `safe_divide(sum(a), sum(b))`, at the level the number is read. That moves the number, also for closed periods, so list the metric in `expected_changes`. Where one case is meant as it is, such as each order counting alike however large, name it under `exceptions` in `conventions.yml` with `rule: semantic.average_of_averages` and the reason. No migration and no change to a file format.
- **Folders in the left menu.** A group in `shell.yml` may hold folders: `{folder: Orders, icon: package, pages: [...]}` among its `pages`. Only the folder of the page you read stands open, so a menu with many pages stays short. A folder you open or close by hand stays so until you open another page, in this tab alone. A folder shows only the pages its reader may open, and one with none of them is nowhere in their answer. Goals is open to everyone, so where it is all a reader may open in a folder, it stands outside the folder for everyone but an administrator. A closed folder shows a dot when something in it has a number, but not in the narrow column of icons, which shows no numbers. `mb check` refuses an empty folder, a folder in a folder, two of one name in a group and a page listed twice in a group with folders. A menu without folders looks as before, apart from Recent below, and a page listed twice in one of its groups is now noted as a warning. [Put pages in folders](/docs/guides/pages/#put-pages-in-folders).
- **Recent in the left menu.** Under Your space stands a list of the ordinary pages you opened before this one, at most five. A page that Your space shows there is left out, and so is a page that opens for one product or customer. Take the list out with `parts.nav.settings.hide: [recent]` in `shell.yml`, or move it with `order`.
- **A navigation of your own gets folders.** A group in the navigation object names its `folders`, and each entry the `folder` it is in. The group's `entries` still list every page, so a script that knows no folders draws what it drew before. `mb.fold(id, open)` takes a folder's id. `mb shell preview` reports a closed folder that your script draws neither a control nor the pages for. Recent comes as one more `space` entry, `core:recent`. Our side navigation has changed, so `mb check` notes a copy of it (`shell.template_behind`).
- **`GET /api/v1/shell` names an entry's `folder`,** and `GET /api/v1/me/home` answers up to 30 recent things instead of 8.
- **Right-click a row of a table to see what you can do with it.** A small menu opens its page, splits it, shows it over time, lists the rows behind a number, or filters the whole page to it. The trend and the split open in a sheet at the side, with the page's filters, period and comparison. The menu key, a held finger and, on a phone, a button at the end of the row's name open it too. It holds only what works for that row, and a project declares nothing. A share of a total, a running total and any number Metrics Book cannot tell to be the row's own has no trend and no split, and a table of every date has no trend. [Open a row's menu](/docs/guides/pages/#open-a-rows-menu).
- **Upgrade notes.** Every table gets the menu. Write `menu: false` on one that should keep the browser's own. A table a script draws gets it once the script marks each row with its key, `data-mb-key` (drawing contract 1.10); until then it works as before. `mb.contract` is a version, so a script compares it part by part: as a number, 1.10 is less than 1.9. Write `const [major, minor] = mb.contract.split(".").map(Number)`, or ask for the call itself, such as `typeof mb.tip === "function"`.

## 0.10.1 (2027-01-01)

Project format 7. To upgrade: `mb upgrade 0.10.1`.

- **Month to date is no longer empty on the 1st.** On the first day of a month no day of it is complete, so a page on Month to date covered a few hours of today: balances read 0 and rates had no value. It now shows the whole month before until the first day is complete, with the comparison Last month has. Week, Quarter and Year to date do the same. The period chip keeps its name and shows the dates covered, and its tooltip says why: "January has no complete day yet, so this is December." On a screen narrower than 1280 px, and on a page with no period chip, a line under the title says it. A block kept in Your space and an answer of Ask AI say it too. `get_page` and every export cover the same days and say so. An app's own reads step back the same way, and their answer holds the sentence in `period.stepped_back`. All blocks of a page change together, also where one source is late. Today is unchanged: it shows the day so far and compares with nothing. [Arrange sections, filters and exports](/docs/guides/pages/#arrange-sections-filters-and-exports)
- **Weeks on a metric's page are compared with the right weeks.** Weeks are compared with the same week 52 weeks earlier, so weekdays line up. Until now the whole last-year line stood a week off for a number read at the end of each week, such as units in stock, and its last point added two weeks together. For a sum, each week was compared with seven days that began on another weekday. So every weekly last-year line on a metric's page changes, and so do its CSV, its picture and `mb metric values`. A previous period that is not a number of whole weeks, such as 90 days, had the same fault and now reads 91 days back. Lines by day do not change. [See a metric's values](/docs/use/metrics/#see-its-values-over-any-period)
- **Months are compared with whole months.** A period counted in days, such as 90 days, was compared with the previous period by moving each month back by those days. A month then took days of two months, and a number read at the start or end of each month could be two months added together. Each month now meets the one a whole number of months back: in the 90 days to 31 December, October meets July. Last-year lines by month, and periods counted in months, do not change.
- **Twelve months by week draw one line for both comparisons.** The previous period of 12 months now reads the weeks 52 weeks earlier, as last year does. It read 53 weeks back, so the two lines differed under the same headline. Each further year, such as in 24 months, adds 52 weeks.
- **The headline does not change.** The number beside the chart and the breakdown table still compare the exact days. There is one exception: an opening figure (`rollup:first`) read by week, or by month against a previous period in days, took its comparison from the line, where it could be two days added together, and now reads the exact first day.
- **A reader under row rules can read a number by week.** Every view by week was refused for them, with "could not prove every row restriction", while days and months worked. The check did not know how a week is worked out.
- **Clicking quickly through pages with drawings of their own no longer runs into the query limit.** A page whose script asks 12 to 20 questions used up a person's 60 queries a minute after a few clicks, and the next page stood empty until the minute was over. What a signed-in person's own browser asks for pages and reports now counts apart, up to 240 questions a minute. API keys, service accounts, MCP, `mb` and the public demo keep their limits, and so do a person's search and alerts. An answer of more than 1,000 rows still reads its further rows under the 60.
- **A drawing says when it has to wait.** When the query limit holds its questions back, the block says "Busy, trying again in 8 seconds." If the last try is refused too, it offers Try again. A drawing whose questions fail and that says nothing itself says "This drawing could not read its numbers." A drawing you have left, such as the last place you clicked on a map, asks nothing more.
- **A block that waits shows the outline of what is coming.** Tiles, tables, charts, maps and a project's own drawings each show a shimmering shape in the block's own size, so the page does not move when the numbers arrive. Before, a drawing stood as an empty white box until its script was done.
- **A page's filter bar is one line on a wide window.** From 1280 px the filters and the buttons share a line, also with the sidebar open and three filters chosen. When there is less room, the bar gives up the least it can: first the buttons' words, then the buttons themselves, which move into one "More actions" menu, then the dates of the comparison, the words "Period" and "Compare", and the dates of the period. They come back with the room. Export and the freshness mark always stay in the bar, and pointing at a chip says its dates. With more filters than fit, they still wrap. Nothing changes on a phone, and a project changes nothing. [Filters](/docs/use/dashboards/)
- **The Secrets page keeps what you do not use out of the way.** An optional secret that every container reports as missing now waits in a closed row at the end of its group, "3 optional, not in use". Opened, each says what it is for. A search finds them too. The tile "Not set or not reported" became two: "Optional, not in use", and "Not reported" when there is any.
- **A long page name in the sidebar stays on one line.** The name is cut with "..." where it pushed the arrow that opens its sub pages down to a line of its own. Pointing at it shows the whole name.
- **Upgrade notes.** A number read with `month_to_date` on the 1st is now last month's. An agent or a script that writes the month beside it should take the dates from the answer, not from the name of the period. A drawing script finds the sentence in `filters.steppedBack`. The `ecommerce` template's `blocks/net_sales_walk.js` no longer says "This year" for the year before; `mb templates install ecommerce` brings it to a project that has not edited its copy.

## 0.10.0 (2026-12-31)

Project format 7. To upgrade: `mb upgrade 0.10.0`. This is a breaking change.

- **The sidebar takes your brand's colour.** It is now a deep version of your palette's main colour, with white pages beside it, in light and dark mode. Orange, yellow and olive have no good deep version, so those brands get a near-black sidebar with the current page in their own colour. Every text on it stays readable, whatever the colour. A page printed from the browser keeps it. Reports, PDFs and exports do not change. [The sidebar](/docs/guides/appearance/#set-typography-shape-and-colour-mode)
- **Your sidebar changes at this upgrade, unless you have set its style.** To keep the light one, add `components: { rail: { style: light } }` under `brand:` in `stack.yml`. A project that sets `light` or `dark` sees no change. If your logo would not be readable on the new colour, the sidebar keeps your palette's own colours and `mb check` warns with the fix, such as a `brand/logo-dark.svg`. With `material: glass`, the phone's top bar is now solid in the sidebar's colour, and `style: light` keeps it frosted.
- **The phone menu opens without a frame around your logo.** An iPhone drew the keyboard's focus frame there, because the logo is the menu's first link.
- **A palette's `selected` colours now mark Home too.** Until now they marked every current item in the sidebar but Home.
- **`codex mcp add` ends cleanly on a project that is open without sign-in,** such as the public demo. The connector still told a client where to sign in, although such a project takes no new client, so Codex ended with "Dynamic client registration not supported". It now offers no sign-in there. Nothing changes on a project where people sign in.
- **A Page refuses a filter it cannot read.** `get_page`, the page read of the API and every export left out an unknown filter and read `last month` as the Page's own period, without a word, so an agent could quote the wrong month. They now refuse, and the refusal says what the Page takes and gives a call that works. `get_page` and the Markdown export also refuse a value that no row has, such as a misspelled country, and a currency the numbers are not in. [Filters in a call](/docs/guides/pages/#filters-in-a-call)
- **Upgrade notes.** Check what your own client sends. A call that worked before can now answer 400: an unknown filter (`pages.filter_not_offered`), a period or comparison that is no name the Page knows (`pages.filter_value_unknown`), and a `parameter` for a Page that is not about one entity (`pages.parameter_unused`). Leave such a filter out to get the answer you got before. Links in the web app still open: a period or filter the Page no longer has is left out there, as before.
- **dbt no longer reads a `.env` file.** dbt loads such a file from its folder or a folder above it, so a check on your own machine could use values that your server never has. `mb check` and the server now give dbt the same variables and nothing from a file. If `mb check` fails with `Env var required but not provided`, it names the variable: put a plain value under `vars:` in `transform/dbt_project.yml` and read it with `var()`, and never put a secret there. To see every place that asks for a variable, run `grep -rn "env_var(" transform --exclude-dir=dbt_packages`. One with a default now uses that default on your machine too, as the server does.
- **A period may be sent as a list of one,** as a dimension's value is: `{"period": ["last_month"]}`. It was read as the default.
- **An assistant's `search` refuses a label the project does not have** and names the ones there are, where it answered an empty list.

## 0.9.1 (2026-12-29)

Project format 7. To upgrade: `mb upgrade 0.9.1`.

- **The controls inside an answer in search work.** Pressing Table on a chart, or sorting a table, left the search page and ended on an error. The answer now changes where it stands, and so does a block you added to Your space. A shared link to a page still carries the view and the sorting.
- **More steps open only the files they need.** This is a security fix: upgrade soon if people you don't fully trust can change your project's dbt code or the packages it installs, above all if it builds in BigQuery. The step that copies marts from BigQuery opens the lake's folder and nothing else, publish refuses a lake whose catalog is not plain tables, and a load opens its own load files, not dlt's working folder around them. A source that reads another file through `dlt.current.pipeline().sql_client()` needs a connection of its own, as since 0.9.0. Nothing to change in other projects.

## 0.9.0 (2026-12-29)

Project format 7. To upgrade: `mb upgrade 0.9.0`. This is a breaking change.

- **A load's own DuckDB connection no longer opens every file the load can read.** In 0.9.0, besides the database it loads into and DuckDB's own temporary files, a load's DuckDB connection opens the pipeline's whole dlt working folder. From 0.9.1 it opens only the load files in that folder. If the pipeline stores its raw data in a lake, it also opens the lake's folder, in both versions. Upgrade to 0.9.1 if one of your sources writes a login to a file in dlt's working folder. If a source keeps a login in its dlt state, change the source: dlt also stores the state in the warehouse, so upgrading does not hide it. The limit in 0.9.0 closes a security gap: up to 0.8.0, code in a project's dbt models or in a dbt package it installs could make a later load read more than its own files. Upgrade soon if people you don't fully trust can change either. A source that reads another file or attaches a database through `dlt.current.pipeline().sql_client()` now fails with "file system operations are disabled by configuration". Open a connection of the source's own for that, and yield the rows or hand over a file. Close every `sql_client()` before the source ends. Asking the warehouse's own tables works as before.
- **`mb check` refuses a column when it cannot tell which columns its value comes from.** This holds in projects with policy tags. Up to 0.8.0 it could pass such a column without the tag, so a project with policy tags should upgrade and run it again. It now reads each query twice, and where the two readings do not agree, the column needs every policy tag above its model, or a declassify with a reason. It does not catch every query, so have a person review each model that reads private columns. In a project without policy tags nothing new is refused, and the lineage graph may leave out a few column links.
- **Upgrade notes.** Run `mb check` on the new version before you deploy it. Where it cannot trace a column, it fails with `policy_tags.lineage_untagged`, names the column and says why. It also names every column made from that one, so a long list often has one or two causes: start with the lines that say `mb check cannot trace it`. The most common cures: name the columns in each half of a `union` instead of `*`, give each computed column an alias, cast a list column to its type before you `unnest` it, give two columns of one select different names, and write a column's table before it where the message asks for it. Where the SQL is right as it is, tag the column or declassify it. Changes to the SQL can go in before the upgrade. Put a new declassify in the same pull request as the new core version, because the older version refuses it as not needed. Once the server has built with the new version, it refuses such a column in queries, exports and syncs until it is tagged or declassified. No migration and no change to a file format.
- **Give the assistant in search a name.** Set `name` under `ask_in_search` in `stack.yml`, such as `Mira`, and the button says Ask Mira. The line under it then says that Mira is an AI. Without a name it says Ask AI, as before. [Ask AI in search](/docs/guides/ask-ai/)
- **The public demo has an assistant in search.** Mira answers five prepared questions about the sample shop with charts of its data. No AI is asked there, and the page says so.
- **An app's page keeps its own title when a reader clicks on quickly.** A reader who left a page before it had finished loading kept that page's title, and its mark for unsaved changes, over the next one. The page now says that it is being left. An app gets this with the `@metrics-book/app` of this release: [make the package's file again](/docs/guides/apps-with-a-backend/) and install it.

## 0.8.0 (2026-12-28)

Project format 7. To upgrade: `mb upgrade 0.8.0`. This is a breaking change.

- **A link to a metric is a normal Markdown link.** Write `[net sales](/catalog/metrics/orders/net_sales)` in a metric's or a field's description, a term, a guide or a hint, as you link a term or a page. `[[net_sales]]` is refused, with the link to write as the suggestion, and so is an address that names no metric or the wrong dataset. [How to link](/docs/guides/catalog/)
- **Upgrade notes.** `mb upgrade` rewrites every `[[net_sales]]` in `semantic/`, `terms/`, `pages/` and `blocks/`, with the metric's short name as the words. It lists what it could not move. The words stay as written when a metric gets a new name. [Upgrading to format 7](/docs/guides/upgrading/#upgrading-to-format-7) has the rest.
- **A link to a term or a metric says what it means.** Point at one in a metric's description, a guide or another term and a small box shows its name and the first sentence of its definition, as a metric's name on a page already does. [How to link a term](/docs/guides/catalog/)
- **`mb check` warns of metric texts that read badly.** A Question that opens with "Use it to", and "Not for" in Use instead or Watch out, say what the section's name already says. `mb upgrade` to format 6 leaves such words behind, because it moves text by rule. A Formula that links a metric of another dataset is warned about too, unless its AQL names that metric: a reader who may not see it loses Formula and AQL. So are a bracket that nothing closes, because the catalog leaves out what follows it, and a link to a metric in the description of a stored value, which is plain text. These are warnings, so a project that passed still passes.
- **What a stored value means keeps to what the reader may see.** `get_dataset` left in a value's description that links a metric of a dataset the reader may not see. Pages already left it out.

## 0.7.0 (2026-12-28)

Project format 6. To upgrade: `mb upgrade 0.7.0`. This is a breaking change.

- **Every metric has one short template.** A description starts with Definition, Question and Formula. Then come Decision, Left out, Watch out, Use instead, When it moves, Short name, Also called and Read it by. Each fact has one place.
- **A metric's page opens with its number.** It shows the short name, the definition beside the number and a chart against last year, then how the number adds up, what to watch out for and where to look for another number. The side column, the file path and the command are gone from the page.
- **The API's field names change.** A metric answers `question` where it answered `when_to_use`, and has a new `use_instead` list. In `search` and `get_dataset` a metric has `use_instead` where it had `not_the_same_as`. In the answer of your own metrics, `caveats` is now `watch_out`.
- **Upgrade notes.** `mb upgrade` moves your text: When to use goes to Question, Use instead and Watch out. Decisions and Why it matters go to Decision. Caveats and Not for go to Watch out. Not the same as goes to Use instead. Moves with joins When it moves. No written text is lost. It moves by rule, so read the moved texts afterwards. [Upgrading to format 6](/docs/guides/upgrading/#upgrading-to-format-6) has the rest.
- **Two sections are never asked for.** The quality score leaves out Left out and Short name, since many metrics have nothing to say there. A Left out of more than one line, or with a metric link, is refused as `semantic.left_out_form`.
- **`mb check` lints a project's models on several processors.** SQLFluff took one model after the other. Now up to eight processes share them, fewer where mb runs in a container with a limit on processors or memory. The findings and their order stay the same.

## 0.6.2 (2026-12-27)

Project format 5. To upgrade: `mb upgrade 0.6.2`. A project on 0.6.1 has nothing to change.

- **A project that builds in BigQuery has row previews and column profiles of its tables.** Finished tables are read from the copy in DuckDB, and other stored tables through Google's free read of a table's first rows, so BigQuery bills nothing for them. A view has neither yet. [How it works](/docs/guides/cloud-warehouse/#what-previews-and-profiles-cost).
- **A running month is set against the plan of the same days.** A plan holds all of today from midnight, while today's sales come with the next load, so a running month, quarter or year looked further behind its plan than it was. A block that shows a metric beside its `plan_<metric>`, or its `plan_variance_of_<metric>`, now ends all of them on the last complete day and says which, such as "to 26 Dec". The screen, exports, previews and `get_page` show the same numbers. Months that are over do not change, and there is nothing to set. On a period's first day, and under Today, the plan and the gap are empty and the block says so. A table keeps its rows and today's actuals. The sample shop's plan charts name that day when you point at the last bar: `mb templates install ecommerce` brings the new drawing, unless you changed yours.
- **A slow database holds up the api's start and does not end it.** After a missed deadline or a lost connection the api asks again, for up to 20 seconds in all, and its log names the step that waits. A wrong password or a missing right still stops the start at once, and the migration before the start still runs once.
- **The jobs service names the settings its sender lacks.** It refused to start with `sync.unavailable` and a text about authorization. The refusal now lists the names that have no value.
- **The [feeds of an app](/docs/guides/apps-with-a-backend/) are proven on BigQuery.** On a real account, new, changed and deleted rows arrived as they do on DuckDB. Until 0.6.1 the guide said that feeds had never been loaded there.
- **Following columns through a project's models takes about a quarter of the time.** `mb check`'s policy tag check, the check in front of each publish and the catalog of a new image all do it. On a project with about 400 models, reading every model went from 17 to 4 seconds on a laptop, and wide models gain most. Which columns are masked does not change.
- **A source that has nothing new no longer counts as behind.** A table that seldom changes, such as holidays or prices, put a warning on every Page that reads it 36 hours after its last row. When its source was asked and had nothing new, **Data freshness** now says "No new rows since 16 Dec. Checked 26 Dec, 06:35". A table that never had a row counts as checked too. The Targets tab, a metric's page, the home and the quality score go by the same time, so a score can rise. A resource that asks nobody, one that only reads rows it already had, one that fills several tables, shares its table with another resource or replaces it on each load, a failed load and a table with no load on record still warn. A source's own `warn_after` still goes by loads alone in the quality score. In the API's `data_freshness`, an input has the new `checked_at` where this is so, and `loaded_at` keeps its meaning. The new times come with the first load and build after the upgrade.
- **A visitor of an open project can open Guides by its address.** With anonymous access on, a shared link to `/guides` or a reload of it asked for a sign-in, while the link in the menu worked. The guides themselves opened, and signed-in people were never affected.
- **What an assistant asks you for no longer changes under your press.** Other values could arrive while the page was open, for instance after you had looked at another tab, and Approve then stood for those. The page now stays as you read it. If other values do arrive, it says so and holds Approve for half a second, and a double click approves once.
- **The browser no longer keeps what an assistant asked you for, or the list of what waits for you in an app,** in the tab's storage.
- **An app's feed can no longer fill the memory of the jobs service.**
- **A hidden metric's key is now also replaced where Markdown formats it.**

## 0.6.1 (2026-12-26)

Project format 5. To upgrade: `mb upgrade 0.6.1`. A project on 0.6.0 has nothing to change, unless it keeps its own copy of `compose.yml` (see the api's two minutes below).

**Fixed**

- **A large project's build reaches the size limit of its record much later.** The record a build keeps of what it built may be at most 32 MiB, and a larger one fails the run, so nothing is published even when every test passed. The record no longer repeats compiled SQL and takes less space. The run's log warns above 80% of the limit, and the error says how large the record is.
- **An open project whose app sends actions can be built again.** `mb build` wrote its guest rules with an extra empty line and then refused them. The demo with the Orders app has what its sender needs to start.
- **`mb assistants try` connects.** It stopped with an error before it reached the project.
- **The starter app shows its orders to whoever set the project up**, also when they are an administrator without the viewer role. An app made earlier gets this with `roles: [viewer, admin]` on `see_orders` in its file.
- **The starter app says when an order was not sent**, that the draft is saved and where to read why.
- **The step that confirms an app's action writes 245 DKK and 22 Jan 2027**, where it wrote 245 and 2027-01-22. The unit is the one the action's file names.
- **Alerts no longer says that there is nothing yet** below a list of what waits for you.
- **The api gets two minutes to start** before it counts as unhealthy, up from 30 seconds, so a slow machine or a long migration no longer ends a deploy that would have worked. A project that keeps its own copy of `compose.yml` gets this only by taking the value over: set `start_period: 120s` in the `healthcheck` of `api`.
- The sample shop's question on why customers send items back is now two questions, one for money and one for items. Since 0.6.0 the api answers these two rates by return reason only apart, so a direct query with both was refused with `measures_not_together`.
- A metric's description no longer shows `[[some_metric]]` with its brackets. A metric marked `hidden: true` has no page to link, so its label stands there as plain words. A name the app does not know, or that the reader may not see, reads as its words.

**Added**

- A drawing can show its hover box over the whole page: `mb.tip({title, rows: [{name, value, color}]}, {x, y, touch})`, and `mb.tip(null)` closes it. A box a script drew in its own frame was cut off when the drawing was lower than the box. The page now draws it, in the look's own tooltip, as plain text. A script that draws its own box works as before. The contract is 1.9 (`mb help reports`).

## 0.6.0 (2026-12-25)

Project format 5. To upgrade: `mb upgrade 0.6.0`, then the steps below. This is a breaking change.

Apps of your own run inside Metrics Book, with their own backend, screens and permissions. People act on what they see, assistants ask before they change anything, and a project can build in BigQuery. DuckDB serves every project.

There are database migrations, which the api applies when it starts. They add two indexes to the audit log, so with a long audit log the first start takes longer.

**What stops working**

- **The Postgres warehouse is removed.** A project on it loses rows that no source still holds unless they are exported before the upgrade. Postgres stays as the app database.
- **BigQuery and Snowflake no longer serve.** BigQuery now only builds: see [Build in BigQuery](/docs/guides/cloud-warehouse/). Snowflake is planned, and `mb check` refuses it with `warehouse.build_not_ready`. A Snowflake project stays on the version it runs, or sets `warehouse.type: duckdb`.
- **The Railway target is removed**, and with it the option `--target` of `mb build`. Take `--target compose` out of your scripts too: Compose is all it builds for.
- The warehouse gateway, the relay, the reader credentials and the outbound allowlist for anfra are removed. anfra has no route out.

**To upgrade**

Take a backup of the app database first. Do the steps in this order:

- first, steps 1 and 2
- before the build, step 3 with `sops`, and steps 7, 8, 9, 12, 14 and 16: `mb check` and `mb build` refuse what is left
- with the deploy, step 3 with Infisical or `env`, and steps 4, 5, 11, 13, 15, 18, 19 and 20
- last, once the new version serves, step 6

Steps 10 and 17 are what people notice.

1. On a Postgres project, export every row that no source still holds. Do this first.
2. Run `mb upgrade` and read its notices. On a Postgres project it sets `type: duckdb` and lists the marts and SQL to rewrite. On a cloud project it keeps the type and removes `reader_service_account`, `extra_outbound_hosts`, `reader_user` and `reader_role`. On every project it deletes `compose.warehouse_gateway.yml`.
3. Remove the secret names this version no longer has: before the build with `sops`, at the deploy with Infisical or `env`. With `sops`, `mb upgrade` lists each one with its `mb secrets remove` command, and `mb check` and `mb build` refuse a name that is left. [Every project](/docs/guides/upgrading/#every-project) has the order for each provider. A project that was already on DuckDB has none of these names, so this step asks nothing of it: it only deletes the six old `*_PASSWORD` lines from the host's environment file after step 6.
4. Take `compose.warehouse_gateway.yml` out of `COMPOSE_FILE` and any `-f` list, and the network `warehouse` out of any Compose override of your own: it no longer exists.
5. A deployment with `MB_DELIVERY_ROLES=sync_postgres` runs `mb secrets provision --enable-delivery` again. With Infisical a person changes it to `sync` by hand.
6. After the new version serves, drop the databases `warehouse` and `warehouse_benchmark` and their roles. Every deployment has them, on DuckDB too.
7. To declare an app in `apps/`, first merge owners for `/apps/`, `/handlers/`, `/actions/` and `/connections/` in `CODEOWNERS`, then add the folder in a second change and run `mb access policies sync`. A project without `apps/` and `handlers/` passes every check as before and needs no new owner. One that keeps anything else in a folder of either name at its root must move it. The same holds for `.yml` files in `layouts/`, now read as page layouts, for a `styles.css` at the root, now read as your pages' stylesheet, and for files in `shell/`, now read as your navigation drawings: in a project with syncs, adding the folder needs an owner for `/shell/` in `CODEOWNERS` and a new activation.
8. `mb upgrade` adds to the project's `CODEOWNERS` an owner for each of `apps/`, `handlers/`, `actions/`, `connections/`, `layouts/`, `shell/` and `styles.css` that your project holds and nobody owns. A folder you do not have, or one with only `.gitkeep`, gets nothing. The owner is the one of your `/access/` rule, or else of the rule for that `CODEOWNERS` file itself, such as `/.github/CODEOWNERS`. With neither, nothing is written, and `mb check` reports a missing owner of `apps/`, `handlers/` or `shell/`. The new lines go above your rules, so each rule of yours still wins. A path with a line of its own is left alone. Review and merge what it adds. In a project with syncs, a changed `CODEOWNERS` pauses exports until a person records a new activation, and the check `mb upgrade` runs asks you to commit the file for review. The file is the one GitHub reads, the first of `.github/CODEOWNERS`, `CODEOWNERS` and `docs/CODEOWNERS`. Only a project with none of them gets a new `.github/CODEOWNERS`. `mb check` still asks `.github/CODEOWNERS` to own `/secrets/`, `/secrets.yml` and itself, so a project that keeps the file in its root or in `docs/` moves it to `.github/` rather than starting a second one. If you have more than one of them, perhaps from an earlier upgrade, GitHub reads only the first and asks no owner named in the others. `mb upgrade` and `mb check` (`codeowners.shadowed`) name them. A person moves the lines that still count into the first, above its own lines since the last match wins, and removes the rest.
9. A path under `allow` in `connections/<name>.yml` may no longer have a `.` between slashes, as in `/v1/./tasks`. `mb check` refuses it (`connections.path_invalid`), and an action over it sends nothing. Remove the `/.`: a server reads both paths as one.
10. Over https everyone signs in again once after the upgrade, because the session cookie has a new name. The old one is cleared.
11. Code of your own that calls `POST /api/v1/actions/{name}` for an action on a connection now sends `press_id`, a new UUID for each press. Without it the answer is 400 `actions.press_id_required`. The same id again answers with the first send, so send it again after a lost answer. A delete also sends back the `confirm` value that its refusal gives. Any action with `confirm: true`, also one that writes a record, needs `row_digest` too when its row has a name or its key is not in your data yet. Without it the answer is 409 `actions.row_unconfirmed`, which holds what to show the person and the digest to send back. `mb actions run`, the screens and HTML apps do both already.
12. A `min` or `max` of a field in `actions/` or `records/` is a finite number. `mb check` refuses `.nan` and `.inf` (`actions.field_bound`, `records.field_bound`): `.nan` held nothing back.
13. Code of your own that reads `layout_definition` in the answer of a page: at each of the three `widths`, `parts` is now `settings`, and `order` of the filters, `period_first` or `as_listed`, is now `period_first`, `true` or `false`. Every part is in `settings` with its `class`, a list. `body` also holds `columns`, `stack`, `tiles` and `top_band` beside `scroll`. `@metrics-book/client` has the new types.
14. A table that lists an action on a connection with an `entity` now needs a key that is the primary key of the entity's model, since the button sends the row's key and the api reads it as a value of that primary key. Before, a table of customers could list an action about orders, and the button sent a customer's key as an order's. `mb check` and `mb build` refuse it (`pages.app_action`) and name the action, its `entity`, the table's `rows` and the fix. Set `rows` to the primary key, or to another dimension of the same model where the table has no breakdown and no link that opens a page by another name, or remove the action from the table's `actions:`. Where the model has no primary key, set `rows` to the `entity`. An action with no `entity`, and one that starts from nothing, needs no change. A row whose key is masked for the person now draws no button for a connection's action, as for an app's. For an action that writes a record, `mb check` only warns (`pages.record_key`): nothing fails, and you fix the table when you choose.
15. In a project with actions that send to a service or an app, `jobs` runs one more process, `mbr action-worker`. It starts by itself, with the logins and secrets you have. A sync child and a handler can now run at the same time, also beside a build. If `jobs` is close to its memory limit, allow for about the memory of one more idle worker, and of a handler (up to 512 MiB) beside a sync and a build. If you keep an `alerts.yml` of your own, copy the rule `metrics_book_action_lane_stopped` into it. Let the old `jobs` container stop before the new one starts, as Compose does.
16. `mb upgrade` adds `access/policies/assistant.yaml` and its test. Commit them: `mb check` refuses a project without the policy (`assistants.policies_outdated`), and a deployment without it would refuse every connector and `mb`. As shipped it takes nothing from anybody. Deploy the api and Cerbos together, as `mb build` makes them.
17. An assistant that is connected already keeps what it has. To use tools of your project (below) it is connected again, since it then asks for the new scope `apps:use`.
18. `mb actions run`, a declared frontend and any other client a person signed in no longer change something at once. They ask, and the person approves it in their browser: the answer is 202 with `status: waiting` and `request.link`, and `mb actions run` prints the link and waits. `mb budgets set` does the same. What the person did not approve is refused with `actions.not_approved`, and `mb actions run --no-wait` does not wait. `POST /api/v1/actions/sends/{id}/continue` is refused for them with 403 `assistants.press_required`. A frontend with `used_directly: true` in `access/apps.yml`, a service account and the screens press as before. On a development stack of `mb dev up` a change still happens at once.
19. Open each HTML report, and each page with a script of its own, after the upgrade. A query of theirs that asks, by one field, for a metric that field cannot split beside two or more that it does split is now refused with `measures_not_together`. Send the queries the refusal lists and join their rows. Blocks the app draws itself need no change.
20. Before you start the new version on the host, run `mb sizing apply` again with the new `mb` and the same options as before. A project that was on Postgres must: its old sizes give most of the memory to Postgres, and the build now runs in `jobs`.

[Upgrading to format 5](/docs/guides/upgrading/#upgrading-to-format-5) has steps 1 to 6 in full, and what a person deletes afterwards.

**What can't be undone**

- Rows that only the Postgres warehouse held are gone once its database `warehouse` is dropped. The upgrade copies nothing out of it.
- Going back to the version before needs the databases `warehouse` and `warehouse_benchmark`, their roles and the secrets you removed. Keep a copy of the secrets, and drop the databases only when you are sure. Also take the migrations down, as [Take the migrations down](#take-the-migrations-of-060-down) says. The version before refuses to restore a backup that holds a table it does not know.
- A Postgres project with syncs that goes back also needs its delivery roles back, because the new version took the login and the password from `warehouse_export_reader`. Put the line `WAREHOUSE_EXPORT_READER_PASSWORD` back in the host's environment file, run `mb secrets provision --enable-delivery` of the version before, which sets `MB_DELIVERY_ROLES` to `sync_postgres` again, recreate Postgres and run the activation command it prints. With Infisical a person sets both by hand.
- A BigQuery project's old raw, staging and intermediate datasets are refused with `publish_foreign_marts`, and the first run keeps only the rows that a source still holds, incremental marts included. Export every other row before you upgrade, and only then delete those datasets.
- On BigQuery, the `installation` table holds the id that marks the datasets this version makes. If you restore the app database from a backup taken before the upgrade, or take the migrations down, that id is lost, and the core then refuses those datasets with `publish_foreign_marts`.

#### Take the migrations of 0.6.0 down

First look for the four things below that stop it, while the new version still runs, because you need it to change them:

- an app or a connection that is paused
- a permission marked `sensitive` that a role gives
- an assigned value that is a number in one assignment and a list in another
- an active assignment with a number whose address its person no longer signs in with

The earlier version knows neither a pause nor a sensitive permission, so it would run what you stopped.

Then stop `api` and `jobs`, and leave `postgres` running. Get [the down files](https://github.com/enum-studio/metrics-book/tree/v0.6.0/apps/api/drizzle/down) and run them in their folder, newest first, each in one transaction. Run them as the role `migrator`, never as `postgres`: what `postgres` makes belongs to it, and a later upgrade then fails. Give `docker compose` the same `-f` and `--env-file` options as your deployment:

```bash
migrator() { docker compose exec -T postgres bash -c 'PGPASSWORD="$MIGRATOR_PASSWORD" psql --host=127.0.0.1 --username=migrator --dbname=metrics_book --no-psqlrc --quiet --single-transaction --set=ON_ERROR_STOP=1 --file=-'; }
for file in $(ls -r 015[89]_*.sql 01[67]?_*.sql); do
  echo "$file" && migrator < "$file" || break
done
```

When all 22 have run, forget them. Without this line a later upgrade believes the migrations are still there, applies none, and the api runs without its tables:

```bash
echo 'delete from drizzle.__drizzle_migrations where created_at >= 1798190179924;' | migrator
```

If a file refuses after others have run, delete the rows of those that ran and start the new version again, which puts them back: `created_at > 1798190189924` for a sensitive permission, `> 1798190187924` for a pause and `> 1798190182924` for an assigned value. Then change what the file named and begin again. What the files ended or deleted stays gone.

Taking them down ends or deletes what the earlier version does not know:

- What waits: actions that look again later, actions somebody could continue, and what an assistant asked a person for. Each ends without being sent again, and one that may already have changed something is marked as not known
- What people let each assistant do, and the scope `apps:use` of every connected app. The connections stay, without tools
- The running totals of actions. After the upgrade is done again they start at nothing, so a person may do their whole limit once more until its time has passed
- A number given to a person as their own limit. A person without it no longer has that value, so give it again after a new upgrade
- The steps of each send, the visits of apps, what an app said was waiting for somebody, and everything a guest of an open demo sent. What people sent, and its result, stays

**Added**

- A `bigquery` project builds in BigQuery and is served from DuckDB. [Build in BigQuery](/docs/guides/cloud-warehouse/) sets it up. A mart that is `incremental` and partitioned by a date or time column is copied by the partitions that changed, and every other mart whole: see [What a run copies](/docs/deploy/warehouses/#what-a-run-copies). `warehouse.settings.max_copy_bytes_per_run` caps the copy. A chain with `select` or `exclude` builds part of the project there too: see [Build part of a project](/docs/deploy/warehouses/#build-part-of-a-project).
- A project on `bigquery` can move to `duckdb` and take its raw data, each pipeline's position and its dbt snapshots with it. `mbr run copy_raw`, in the `jobs` container, copies them to the server while the project is still on BigQuery. `--args '{"plan": true}'` first lists the tables, what reading them bills and the disk they need. The first run on DuckDB refuses with `copy.raw_outdated` if BigQuery built what is served after the last copy. [Move off BigQuery again](/docs/guides/cloud-warehouse/#move-off-bigquery-again) has every step.
- `mb check` refuses BigQuery's form of `partition_by` in a project that builds on DuckDB (`dbt_rules.partition_mapping`). dbt says so only when it builds the table.
- A field of an action can be `type: list`, several of its `options` or of the choices of a read action, ticked in the form. It reaches a handler as a list and an operation's JSON body as an array, and never a path. `mb actions run` takes `--field` once for each choice. Migration 0177 lets the database hold the values
- A field of an action can be `type: row`, a row of a model picked by searching the ones you may see, and a `choice` can take `options_from: <a read action>`, choices the service gives. The api holds a press to the row you may see and to your own last answer of the read. A key with a policy tag leaves only where `unmask` names the tag, and `mb check` refuses it without (`actions.row_of_tagged`). `mb actions options <action> <field>` prints the choices
- A project can hold people's assistants to less than the people themselves, in `access/policies/assistant.yaml`: a connector, `mb` and a declared frontend. It can withhold a dataset, a page, the columns with a policy tag, an app, or every change, by role. A withheld column arrives masked, and the assistant is told so. `mb check` refuses a rule that names a metric, with the columns to tag instead (`assistants.metric_by_name`), and one that trusts a client nobody declared (`assistants.client_unproven`). It refuses a deny for a named role, with the rule to write (`assistants.deny_by_role`), and one about something the api never asks (`assistants.never_asked`). An assistant makes and reads no alert on a metric whose value is withheld from it. It warns about an `EFFECT_ALLOW` that changes nothing (`assistants.allow_without_effect`) ([access policies](/docs/guides/access-policies/#limit-what-assistants-may-do))
- A project can give people's assistants tools of its own: put `assistants: look` in an action with `does: read` or in a read of an app, and a connector has it by name, such as `purchasing_stock`. The person says for each assistant what it may do in each app, Off, Look, or Look and ask, on the page where they connect it. Every app is Off at first. Only their own signed-in browser changes it, and a disconnect ends it. So does taking the app out of the project: one that gets its name later is Off. Settings, My connected apps shows each assistant with that switch and the last three things it did: what it read, an alert it made or removed, or a question it asked. An app or a page is named there only if you may use it now. Where Look sends what the assistant types to a service outside, a line under that service says so. Workspace apps shows an administrator what each was let do. The assistant gets what the person may see and what your policies allow it, at every call. `Look and ask` also lets it ask for a change, as the next point says. `mb check` refuses a tool whose name another action or read has too, also one that names no level (`assistants.name_taken`): an assistant would get neither. One list holds at most 40 such tools (`MB_ASSISTANT_TOOLS`) (`mb help assistants`)
- An assistant can ask for a change, and the person approves it. Put `assistants: ask` in an action that changes something. The connector's tool then answers with a link and changes nothing. The person sees in their own browser what it does now, with what the assistant wrote apart, and approves or declines it there or from Alerts. The page names the record or the period it is about, shows old text under new, and says when it may delete something. An approval counts once and for exactly what the page showed, every right is asked again, and no connector, `mb`, key or app can answer. A request ends after a day, or with its connection. `MB_ASSISTANT_REQUESTS` (20) says how many may wait for one person, and `get_request` tells the assistant what became of it ([connect an assistant](/docs/guides/connecting-mcp/#what-it-may-do-in-your-apps))
- `mb assistants show` and `mb assistants can` tell an administrator which tools of the project the assistants of a role or of one person get, and what says no to the rest. `GET /api/v1/admin/assistants` and `GET /api/v1/admin/people/{id}/assistants` answer the same.
- `mb assistants try purchasing` connects an assistant to your own development stack, lists the tools of that app as the assistant sees them, and calls each with the values of its test or with made-up ones. A tool that asks for a change is called with `--changes` alone.
- A frontend in `access/apps.yml` may say `used_directly: true` when people use its screens themselves, so it is not held to what assistants may do
- On the public demo a visitor may open an app as a guest and see only what they made there. A permission of the app says `guests: true`, which `mb check` refuses in every other project (`apps.guests_closed`). An app on `@metrics-book/app` refuses guests until it is made with `metricsBook({ guests: true })`, and then finds `guest: true` on the person. A guest may also press an action on an operation with such a permission, 5 times a day and one at a time (`actions.guest_waiting`, `actions.guest_day`, and `demo_busy` for the limits all guests share). `operations({ guests: true })` takes their calls, with `guest: true` on `call.person`. Migration 0176 holds the limits in the database. The starter shows how, in `src/guests.ts`: there a guest drafts an order and sends it to the pretend supplier. Its server now reads a request's body once the app asks for it, and its list leaves out the app's name, which Metrics Book writes over it.
- The starter of `mb apps new --starter` is an order app: orders that are open or received, a new order that saves itself, and one order with what has happened to it. It has a second action, `<app>_send_order`, whose amount your project can limit, and sends to a pretend supplier that runs beside it with `npm run dev`. Nothing real is ordered. While an order is being sent its screen says so, and another press meanwhile does nothing. `mb apps new` writes both actions, and each product shows what is on hand once the app's file names a `stock` read.
- `mb verify` lists what a change does to an app's permissions between the baseline's commit and `--sha`, in the words of the app's file, such as "buyer gains: Create and change purchase orders", with what a permission covers and unmasks. It also lists each other key of the file that changed, such as `origin` or `attributes`, before and after. `--permissions-from COMMIT` gives the same list for a pull request, from git alone. `--json` carries it as `app_permissions`. It reads `apps/` in the project's checkout. It evaluates no policy and names the policy files that changed.
- An app that draws its pages on its server may keep the person signed in. Answer one path with `session(request)` of `@metrics-book/app/server` and call `mb.session(path, { drawnFor })` in the page: the newest token is then a cookie of the app's own host, `person` takes it with nothing else changed, and it is over within two minutes of a right that is taken away, at once when the person signs out. The guide has such an app whole ([apps](/docs/guides/apps-with-a-backend/#when-your-server-draws-the-pages)). An app may load a page a second, so one that draws its pages on its server keeps its frame. `vectors.json` has the cookie's cases, with new keys
- An app's page hears that the person signs out, or may no longer open the app, with `mb.on("ended", listener)`
- `mb.recordList(type, filter)` in an app's page lists a record type under `records` by filter, one page at a time, with the person's own access and masks. A type whose key column carries a policy tag is not listed for an app, also for a person who may see it: read it by key. `GET /api/v1/records/{type}` and `/find` take the app's name in `app`
- An app's page writes and explains a metric of its reads as a drawn block does: `mb.format(value, name)`, `mb.change(name, value, base)` with its tone, and `mb.metricName(element, name)`, whose card Metrics Book draws over the page. A metric the person may not see is refused like one that does not exist. A page may write a hundred numbers in a row, and a pause reaches these three calls within 10 seconds ([apps](/docs/guides/apps-with-a-backend/#write-and-explain-a-metric))
- `mb.missing(permission)` in an app's page: after your server refuses with `missing_permission`, Metrics Book says what to ask an administrator for, with your app's name and the permission's words from its file
- An app's page may open another app. List `{app: suppliers, opens: supplier}` under `links` and call `mb.open(key, {app: "suppliers", opens: "supplier"})`. It opens only for a person who holds the entry's permission, and while neither app is paused ([apps](/docs/guides/apps-with-a-backend/#open-another-app))
- A page's table may offer an action on an app's operation from a row. Give the operation an `entity` in `apps/<app>.yml`, the unique key that the table's `rows` are, and list the action under the table's `actions`. Each press is held to the rows the person may see, from the app's own page too. A key with a policy tag leaves only where the operation's `unmask` names the tag and the person sees it in the clear. When the app has changed since the page was drawn, nothing is sent (`actions.app_changed`). An operation without `entity` works as before ([pages](/docs/guides/pages/#act-in-an-app-from-a-table-row))
- The fields of such an action may start from the row. Give the table `fill: {approve_order: {comment: owner}}`, by action, then field, a column as `columns` names it. The person sees each value and can change it, a column masked for them leaves its field empty, a tagged column needs `unmask` on the operation, and its value is then kept with the send and in backups. `mb check` refuses a column that cannot fill a field (`pages.app_action`) ([pages](/docs/guides/pages/#act-in-an-app-from-a-table-row))
- A table's `fill` also starts the fields of an action with a handler that a row offers. A column with a policy tag never fills one, whatever the action's `unmask` says, since a filled value is kept with the send and in backups for good: list it under `from_row` instead. For every filled field, the panel now says what the person changed, such as "100 to 120". `mb check` also refuses a `fill` for an action that no row offers (`pages.app_action`) ([pages](/docs/guides/pages/#act-in-an-app-from-a-table-row))
- A page's table may open an app from a row. Give it `open: {app: purchasing, name: supplier}`, an entry of the app's `opens` whose `entity` is what the table's rows are, and the row's name is a link for who holds the entry's permission ([pages](/docs/guides/pages/#open-an-app-from-a-table-row))
- `mb apps preview purchasing` takes pictures of an app of your own in the shell of your development stack, at four sizes, light and dark, and says what is wider than the screen, what is too faint to read, whether the app answers, which fonts did not load, which `mb-` classes it uses that `/brand/app.css` does not promise and, as hints, which colours its CSS holds by hand. Its browser reaches the stack and your app alone, and lists what it blocked. It needs Playwright, the `preview` extra, and its refusal prints the command that installs it
- `/brand/app.css` is one stylesheet for an app of your own: the project's colours and tokens, its fonts and the design kit's `.mb-` classes. An app links it and looks like it belongs, with no copied CSS
- An action that starts from nothing has a button on the screens. List it under `actions:` of a table, of a `records` block or, new, of the page itself. The panel then shows what it gave back: a create lists its `result` and offers Create another, and a read keeps its fields over the answer, whose table can be copied or saved as CSV. Sent shows your own answers for 24 hours; an administrator sees only that there was one. `mb check` refuses an action that starts on a row on a page or a `records` block (`pages.action_needs_row`). `GET /api/v1/pages/{path}` gives the page's own as `page_actions`, and `GET /api/v1/actions/sends/{id}` gives `result_shape`, the names and types of a result, and `answer`, which says why there is none
- `mb.sent(id)` in the page of an app gives what a send of its person's gave back, for an action the app lists. Every column with a policy tag arrives masked there, also for somebody who may see it in Metrics Book. `GET /api/v1/actions/sends/{id}?app=NAME` is the same answer, refused as `apps.paused` while the app is paused and as `app_not_found` to somebody who may not open it
- An app's page may start an action that starts from nothing: list it under `actions:` in `apps/NAME.yml` and call `mb.action(name, {fields})` without a key. The person confirms it in the same dialog
- `mb check` warns about an action whose `label` is over 28 characters (`actions.label_long`), since its button cuts it. Put the rest in `summary:`
- A permission of an app may name a policy of your own, `policy: own_desk` for `access/policies/actions/own_desk.yaml`, as an action does. It is asked on top of the roles, so it only narrows who holds the permission, everywhere the permission is decided, an action on the app's operation too. It reads the person, their assigned values and the app. `mb check` refuses a missing or unfit file and one without a test for both answers. While the file is missing, nobody holds the permission. A project without `policy:` changes nothing.
- You can stop an app or a connection at once, without a deployment. `mb access pause app purchasing` stops the app for everyone: it opens for nobody, its server is refused, its work is neither listed nor sent, its feeds keep the last load, and an action that is sent to it is refused, with a waiting send ending unsent with the reason `paused`. `mb access pause connection shop` refuses every new press of an action that uses it, and a send that was waiting ends unsent with the reason `paused`. `mb access resume` starts it again, and `mb access pauses` lists what can be paused, what is, by whom, since when and why, how many waiting sends a pause ends, and each connection's host and actions. `--reason "..."` gives one line that only those who can read Access or the audit log see; other people are told at most the display name of who made it, never an address or the reason, and an app or a service account is told no name. It takes the `access:write` login of other access changes, writes an audit row and is in the backups. The API has the same at `/api/v1/admin/access/pauses`
- Nobody gains a `sensitive` permission of an app unseen. Whether it comes by an assignment, a team's group, a sign-in rule, an accepted invitation or a deployment, the audit records it (`access_sensitive_gain`) and the app's `owner` gets one inbox notice, if that address can sign in here. The first start after the upgrade tells each owner about everyone who already holds such a permission. An administrator cannot give one to themselves while another administrator could: the change is refused with `access.sensitive_self`, which names them. They may still change, narrow and revoke the rule it came from. Where it passes only because administrators were suspended in the last 24 hours, the audit row and the owner's notice name them, and the preview says so before, as `suspended`. `POST /api/v1/admin/access/changes/preview` and `--preview` on the changes of `mb access` say before a change what it opens in the project's apps for each person, sensitive permissions first, and who is told; `--preview` and `--dry-run` together are refused. On Access, a change that gives a sensitive permission shows this and asks first, and one that would give you one says who can make it. The inbox answer has a new `kind`, `access`. Going back to an older version is refused while an app declares such a permission.
- Access has a tab Apps for this, where the project has an app or a connection. It shows who owns each app, what people can do in it, which roles may as your policies decide and how many people hold each, or "some of them" where a rule allows only some, and the outside systems with the actions that go through them. Pause asks first and says what stops and how many sends wait. A paused app stays in everyone's navigation with the word Paused, and its place says who paused it and when. Whoever had it open is told that what they had not saved in it is lost. `GET /api/v1/admin/access/pauses` gives `owner` and `permissions` for each app and `can_change` for the reader, and `GET /api/v1/admin/people` gives `pausable`, how many apps and connections there are. `pausable` and `actions` are now left out there for a reader who has `read_audit` without `read_access`. A navigation of your own finds the word in an entry's `note` and draws it itself: a copy of ours made before does not show it
- Give pages a look of your own in `styles.css` at the project's root: classes in plain CSS, given with `class:` on a page, section, block, row, column or part. styles.css says how a part looks. The layout says where it stands and how wide it is. Whoever wants another shape draws the part. So it takes type, colour, spacing, borders, corners, shadows and the filter chips' look, each a token, and no size or arrangement. `mb check` refuses the rest with the way that does the job, `mb styles` lists each class and its use, and `mb help styles` lists what you may write. In a project with syncs, adding the file needs an owner for `/styles.css` in `CODEOWNERS` and a new activation
- `mb page preview PATH --width N` is new: it draws your local edits on the development stack at that width, and says what it does not draw, the layout's rows and columns, and that it does not measure `top_band`: in its text and as `not_drawn` in the JSON
- A connection may have a `label:`, such as `label: Business Central`: the service's name as a person reads it, on the action panel and in a send's advice. Without it the file's name is written out, as before. After part of an action was done, or where nobody can tell, the advice names the services to check where the calls show them. A refusal for a missing or unknown field names the field in words and the action by its label; its `error` code and `field` stay
- An action may say one line above its button: `summary:`, fixed words such as what happens and whether it can be undone. One line of at most 200 characters with no `{` or `}`. It changes no decision. The action panel, `mb actions show` and `mb actions list --json` carry it
- An action may say what heads the result of a press that did all of it: `done:`, such as `done: Refund sent`, with the same rules as `summary`. The panel's heading now follows what the send did: done, nothing done, only part done, or not known. It names the services a press goes to, lists the steps a handler took and where each went, and shows a used-up limit before the press also where the action has no number field
- The panel of an action says your limit under a number field before you type, puts the figure on the button, says whether a total is yours or everyone's, and shows what a press came to: done, failed with the advice, or not known
- An action may bring a rule of its own: `policy` names a Cerbos policy in `access/policies/actions/`, and `decide_on` lists the fields and the row's columns it reads. The api asks it at the press and again before the send, so an order that closed meanwhile is not refunded; a send of an action with a `within` field is asked about again too. A refusal carries the rule's sentence (`actions.refused`). `mb check` asks for a test of both answers, and refuses another policy that could answer in its place. A batch of budgets with `replace` is refused for an action with a policy. `mb help actions` has an example
- An action with a policy of its own may say `roles: everyone`, so that the policy decides alone, as for "only the owner of the row". It is every signed-in person and never a service account. `mb check` refuses it without a policy, on a record and in a list with roles (`actions.everyone_invalid`). New projects have the rule for it in `access/policies/actions.yaml`; for an older one `mb check` prints the rule to add once an action uses the word (`actions.everyone_closed`). It also refuses a policy for everyone that nobody finished or that no test shows refusing a person, and warns about one running total for all (`actions.everyone_total`). A role of your own named `everyone` stays a role in an action's list, and `mb check` warns about it. In the API and `@metrics-book/client`, the `roles` of an action on a page are now `"everyone" | string[]`
- An assigned value may be one number, so a limit can belong to the person: `R.attr.fields.amount <= P.attr.refund_limit`, beside `min: 0` on the field, allows 1,000 for one and 5,000 for another. `mb access` takes it in the `--attributes` file, a service account in `attributes`, and Access as `refund_limit = 1000`. An assigned number is always a ceiling, the most a person may: of several assignments the largest counts, and a minimum belongs in the policy. `mb check` warns where an action's policy asks for at least an assigned number (`actions.assigned_minimum`). Somebody without the number is refused by the rule that needs it. A name that is a number in one assignment and a list in another has no value, and Access and `mb access` say so when it is assigned. Access and `mb access people explain` show the number that holds and the assignment that gives it. Row rules, `within` and the token of an app read lists alone. A send that waits ends when the number changed, up or down, as for any assigned value. In the API and `@metrics-book/client`, an attribute is now `string[] | number`
- An action may have running totals, such as 5,000 a day for each person: `totals` sums a field or counts, per person or for everyone, over at most 31 days, and the action's policy compares `R.attr.totals.refunded <= 5000.0`. Postgres counts over the browser, `mb`, assistants and the API together, and two presses at the same moment cannot both take the last of it. What was refused or surely failed does not count, and budgets sent together count as a whole. A sum counts each unit on its own, so 1,000 a day is 1,000 in each currency. `mb check` holds a total to a required number field with `min: 0` or more (`actions.total_invalid`) and warns where a policy limits each budget and no total limits a batch (`actions.batch_unlimited`). It also warns when a branch renames a total or its action, or changes what it counts, since the total then starts from nothing (`actions.total_restarts`). `mb actions can --total refunded=4200` asks with a total
- `mb check` proves who may run an action. A test in `tests/actions/` names a person of `tests/people.yml`, a row and values, and says whether the press is done or refused, and by what. The api's own decision answers it, in the core's api image and the pinned Cerbos, without a stack or a secret. `mb check` adds the cases nobody writes, such as somebody without the role, a masked column and a lost answer, from the first allowed test of each set of roles. An action with a policy needs a test on each side of it (`scenarios.missing`), and the refused one counts only `by: policy` with every value the policy reads present. A misspelt role, value, column or metric is refused with the nearest name, and so is a row or field value of another type than its column or field, or a missing row key. Without Docker or an image it says "not proven" and prints the `docker pull` command, and `mb check --all` refuses that
- `mb access policies new refund` writes an action's own policy and its test, one case allowed and one refused, to change into your rule. It overwrites nothing, and `mb check` warns until the rule's sentence is written (`actions.policy_placeholder`)
- `mb actions can refund --role support --field amount=800` says yes or no in the pinned Cerbos, with no stack running. It asks what the api asks, names the policy and the rule, and says which value is missing. `examples/ecommerce/demo/refund_order` in the repository is a whole example: a refund with a limit, its rule, its tests and its connection
- A person can see their own limit before they try. `mb actions show refund --entity-key 1001` prints "Amount at most 1,000 EUR; 800 of 5,000 EUR left in 1 day.", and `GET /api/v1/actions/{name}` answers the same for a screen or an app. It is read from the action's own policy as Cerbos leaves it for that person, that row and that door, so nothing is written twice. A number is given only where it can be read exactly; the answer says when more rules apply, and when this person cannot do it at all. What is left of a running total is part of it: `left` beside `per_press` for each number, in the unit of the row, and `presses_left` where a total counts how many. What is left of a total for everyone is shown once a row is named. Nothing left is `allowed: false`
- An administrator sees who may do what with the actions. `mb access actions` and `GET /api/v1/admin/access/actions` give each role a line: how many people hold it, on which rows, how much each time and how much in total, such as "Own markets, status is open", "1,000 DKK" and "5,000 DKK in 7 days". `mb access people actions ADDRESS` and `GET /api/v1/admin/people/{id}/actions` say it for one person, with what is left of their totals and through which role, or why they may not. The words come from the policy as Cerbos leaves it, so nothing is written twice, and a rule that cannot be read says that more rules apply. So does every line of a role that nobody holds yet, and a policy that reads the clock, also in a person's own limits. Both need the `read_access` right and are audited
- Access shows the same: a tab Actions, where the project has actions, with a line for each role, and the same under Actions in a person's panel. A failed read says so and offers to try again
- What a person is told about an action's limits reads as words: the action by its label, a field by its name, a span written out, as in "You cannot run Refund order: nothing left of 5,000 DKK in 7 days.". A number past the action's own `min` or `max` is refused as "Amount can be at most 500 DKK each time you run Refund order." in place of "amount: at most 500". The `error` code and the `field` and `rule` beside the message stay as they were, so a program reads those.
- A number that an action's policy decides on says what it counts: `unit: EUR`, a word such as `count`, or `{column: currency_code}` where each row says its currency. A limit of 1,000 then means 1,000 of each. `mb check` refuses such a number, and one that a total sums, without a unit (`actions.unit_missing`) and a unit it does not know (`actions.unit_unknown`), also where the policy compares the column with text such as `"dkk"`, which never equals the `DKK` it meets, and warns where a role of the action may also write the column (`actions.unit_editable`). A row that says no unit refuses the press, and a send whose row or action says another one by the time it leaves is not sent
- Cerbos no longer writes its decision log, since a question may now hold what was typed, columns of a row and an email. `audit_event` records every decision as before. `mb upgrade` rewrites `.metrics_book/stack/cerbos/config.yaml`; anything that reads decisions from the Cerbos container's log reads `audit_event` instead
- A connection signs in to more services: with a key in the address (`query`), an id and a secret traded for a token (`client_credentials`), a token signed with a private key (`jwt`) or a refresh token that stays the same (`refresh_token`, which says `changes: false`; a service that gives a new one at each use is refused before any token is spent). It may name up to eight secrets. `mb connections test` shows the requests a connection would send, from made-up secrets, and sends nothing. `mb help connections` explains every setting
- An action on a connection says what it does with `does: create`, `read`, `update` or `delete`. `uses` lists the operations it may call, `within` holds a field to the person's own values, `unscoped` says why nothing narrows it, and `result` declares the table it gives back. A connection may declare a `GET`, and a `POST` that only reads says `reads: true`. The sender refuses a `read` that would call anything else, and `mb check` refuses a `create`, `update` or `delete` that uses no operation that writes. Action files of today stay valid and do the same. `mb help actions` explains every key
- An action may take several calls, to up to four services. `target` names a handler, a short Python file in `handlers/` that chooses the calls and says how the action ended. It runs in a process of its own without network, files, environment or secrets, and the sender makes each call after checking it against the action's file. `limits` bounds its time and calls. `mb actions test` runs a handler against made-up answers, and `mb check` asks for such a test and runs it, as it runs a connection's. `mb help actions` has an example
- A handler can wait for a slow service. End a run with `return action.again(after=30, state={"job": job_id})`, and it is run again after so many seconds with `action.state`, while no process waits. Allow it with `waits: {pause_seconds: 10, wakes: 20, total_seconds: 900}` in the action's file. The action panel and the page Sent say the step, "Looks again at 14:20" and that the panel can be closed. Before each run the person's access, their sign-in, the action's policy and any pause are asked again, and a deployment that changes the action ends a send that waits. `limits`, and what the send holds of a running total, count over all runs together. `GET /api/v1/actions/sends/{id}` and `GET /api/v1/action-sends` have a new `status`, `waiting`, with `wakes_at` and `waits`: code of your own that asks until a send has ended goes on asking at `waiting`. A test says under `wakes` what comes back at each look and what happened in between, and nobody sleeps. `mb check` refuses `action.again` without `waits` (`actions.handler_wait_undeclared`) ([pages](/docs/guides/pages/))
- A person can go on with an action that stopped halfway. End a run with `return action.fail("The shop refused the pictures.", resume=True, state={"product": product})`, and the action panel and the page Sent say what is done already and have a button Continue. It shows what goes again and what of the row changed since, asks to confirm, and runs the handler again with `action.state`, as a send of its own under the access, the policy and the limits of that moment. It is there for whoever sent it, once, for 24 hours, and never after a call whose answer was lost or was a 408 or a 5xx, nor where nothing was done. A running total counts the whole once. `mb actions continue SEND_ID` and `POST /api/v1/actions/sends/{id}/continue` do the same, and `mb actions status`, `mb actions sent` and the API say it with `continue_until`, `continues` and `continued_by`. A test says under `continues` what the next run gets and does, and `mb check` refuses a `resume` that cannot work (`actions.handler_resume_invalid`). Until the sender is upgraded too, it sends no action that was continued. The page of an app is told nothing of it ([pages](/docs/guides/pages/))
- An action with a handler can say what it is on. List `steps: [Create the product, Add the pictures, Publish]` in its file and call `action.step("Add the pictures")` in the handler. The action panel and the page Sent show what is finished and what is running, and of a run that failed, was partly done or is unknown the last step that finished. `mb actions status`, `mb actions sent` and the API give the same as `steps` and `last_finished`. A step named in a loop shows once, with how often it finished. The words are the file's own, and a send keeps those it was queued with. `mb actions test` lists the steps a handler names, a test may expect them, and `mb check` refuses a name the file does not list (`actions.handler_step_undeclared`). The page of an app is told nothing of them ([pages](/docs/guides/pages/))
- An action with a handler can send what your data says of its row. `from_row: [products.product_name]` names columns of the row, and the handler reads `action.row["products.product_name"]`. The api reads them itself at the press, as the person, and takes none from the request. If the person may change it, it is a field; if it must be what our data says, the api reads it. The person confirms every value first: `mb actions show NAME --entity-key KEY` and `mb actions run --dry-run` print them with a digest, `mb actions run --confirm-row DIGEST` sends them, and `GET /api/v1/actions/{name}` gives `row` for a screen of your own, whose digest goes back as `row_digest`. Where the row holds something else by then, nothing is sent. A column the person sees masked refuses the press, and `mb check` refuses a column with a policy tag unless the action says `unmask: [<tag>]`. The values are in no log, audit row or backup, and are deleted when the send ends. The action panel lists them under "Also sent from this row" with the time they were read, asks to confirm, and shows the new values and asks again where they changed. A press from an app's page, an HTML report or a `custom` block shows them in the dialog the page cannot draw over, and the page is told none of them
- A press from an app's page, an HTML report or a `custom` block asks in one dialog, where a delete and an action with `from_row` had two. It asks the API first and then says everything: the row's name, the fields by their names in words, "Also sent from this row", and that a delete deletes. A second dialog comes only where the row changed in between. A record that is edited or hidden is named by its row and what it holds, not by its id. In the dialog and the action panel alike, a changed value stands as `1,249.5 to 1,399` in its row, a number is written with its dimension's `format` unless that would round what is sent, and a delete has the red button. Where a person may not do the action on that row, both say so in one sentence with the button off; the panel no longer lets them fill it in. A column that is hidden from them reads "This needs the price, which is hidden from you". `GET /api/v1/actions/{name}` gives `deletes: true` for an action that deletes and `format` beside a number under `row.columns`, and `actions.row_held` and `actions.row_unsendable` give `columns` with each name and label
- Whoever confirms an action reads what it is for by name, with the key beside it: `For Purchase order 7 (7)`. The action panel, our dialog for a press from an app's page, an HTML report or a `custom` block, and the page Sent say it, and `mb actions show --entity-key`, `mb actions run --dry-run` and `GET /api/v1/actions/{name}` give it as `row.name`. The name is the `label:` your pages already have for these rows, read as the person: a masked one says "name hidden from you", and a key they may not see is refused before anybody is asked. A key that no row has yet, such as of an object an app made a moment ago, goes on with the key alone: `row.name` has `not_in_data: true`, and `mb` prints "Not in our data yet, so check the number". When the row arrives with a name before the press, nothing is sent and the refusal shows the name. The page Sent says "Not in our data when this was sent" beside the key (`on.not_in_data`), and the audit keeps that no name was known. Where a row rule is on the entity's data, or the action needs the row (`from_row`, `decide_on: row`), such a key is refused in the same words as a row they may not see, and a read that failed says try again. A press carries the digest of the name that was shown, so nothing is sent where the row is called something else by then. **An action with `confirm: true` on a row that has a name is now refused without `row_digest`** (`actions.row_unconfirmed`), over the API and in `mb`, and the refusal holds the name and the digest to send. Any other press without a digest runs as before. `mb check` warns where nothing names the rows of an action (`actions.row_unnamed`) or two tables name them differently (`actions.row_names_differ`). The panel's title holds the name alone, with the key on the line below, and there only a word or key too long for a line breaks
- `mb check` warns about an action that no screen has a button for (`actions.no_button`), with the line to add. An action meant for the API and `mb` alone keeps the warning
- A key of an action or a connection that is not built yet, such as `saves` or `auth: {script: true}`, is refused as not built yet with what to use today, not as unknown. A handler that calls `action.save` or another call that is not built is told the same
- One press of an action sends once, however often it is repeated. A send that may have gone through reads as `unknown`, with the advice to check the service first. The person who asked gets the result for 24 hours, with tagged columns masked
- The status of a send says what it did at the service: `effect` is `none`, `part`, `all` or `unknown`, in `GET /api/v1/actions/sends/{id}` and `mb actions status`. A handler that made one write and then broke off reads `part`, so nobody takes it for nothing done and pays twice. Each call in `run` says whether it is a write, and `advice` follows the effect. The effect is kept with the send, so it reads the same after 24 hours, when the record of its calls is gone. A send from an earlier version that was refused or did not reach the service has the effect `unknown`, since its calls were not kept. Where the status is `unknown`, `effect` is never `none`
- A page Sent lists what you sent through actions: when, which action, the row it was about and what came of it. A press on a line opens the same panel as after sending. An administrator also sees everyone's, with who sent each. `mb actions sent` and `GET /api/v1/action-sends` give the same. A row you may not see any more is not named, nor is one whose action has changed since, and what was typed is in no list. The page is in the navigation of everybody who may run an action that sends to a service, or who has sent something before. An administrator who may read everyone's has it as soon as the project has an action that sends, and with no sends of their own it opens on everyone's. Each read of the list takes one of the 60 queries a minute a caller has, and over that the answer is `rate_limited`. While a send waits the page asks again every 15 seconds, or every minute after a failure, and only until you show more than one page. A project without actions has no such entry
- A handler names the refusals it reckons with, as in `call("shop.create_tag", json={...}, expect=[409])`, so "create it, or update it where it is there" reads `all` and not `part`. Only a 4xx other than 408 can be named. Where some write was taken, a refusal that was not named reads `part`. Where none was and each was such a 4xx, one that was not named ends the run as `failed`, also after `action.done`, and gives back what it held
- Where a handler says done and the service's answers say otherwise, the status gives no `result`. What the handler said is in `run.result`, beside the calls and only for the person who asked
- `mb actions test` shows `status`, how the run would end for the person, and takes a 3xx as the sender does
- A connection says where a service refuses inside a 200, as GraphQL APIs do: `refused_at: [data.productCreate.userErrors]` on an operation. The sender reads it, so such a send ends as refused and not as done, and an answer it cannot read ends as `unknown`. In a handler's run it only makes `.ok` false, since the handler writes the request. `mb help connections` explains it
- What a send held of a running total is given back exactly where nothing was done for sure. A handler that broke off after the service had refused every write now ends as `failed` and gives it back; it read as `unknown` before. A 408 no longer counts as a refusal, since the service may have done the write: such a send is now `unknown` and keeps what it held
- A project can draw the navigation itself: `shell.yml` `parts.nav.template: shell/<name>.js`, with `place` and `size`, runs the script in a sandboxed frame. `mb shell template new` and `copy side` start one, and `mb help parts nav` explains it
- Say where each part of a page stands in a layout of your own, `layouts/<name>.yml`, and name it with `layout:` on a page, a menu group or in `shell.yml`. `mb layouts` lists them, `mb layouts show` prints one at its three widths and `mb layouts new` starts one (`mb help layouts`)
- `parts:` in `shell.yml` chooses parts of the screen: the navigation, and a page or an app's screen as the front of the home, the catalog, the goals, the questions or the reports. `mb shell parts` lists what is chosen and what else can be (`mb help parts`)
- `mb shell preview` shoots the navigation on the local dev stack, yours or ours, at four sizes in light and dark, and tests it: Tab and Enter, the mark of the open entry, 40 long entries and none, contrast and target sizes. When your script did not start, it says why
- An app's live values are marked as live: in a table its columns stand together in one tinted band headed by the app, the time and Refresh. A tile and a view name the app beside the value and the title, and a view's title is its name in the app's file. A column the app leaves out of a row is an empty cell; `null` is "None". `[data-mb-live]` names these parts for a stylesheet (`mb help styles`)
- A `kpi_tiles` block can show a live figure from an app, `{from: <app>.<part>, column: <name>}` after its own metrics: one figure for a part without `by`, or the open entity's on that entity's page. A table with `draw` takes live columns too, and its drawing gets them in its data (`mb help mixing`)
- A page's table can show live columns that an app's own server answers: `{from: <app>.<part>, column: <name>}` after the table's own columns, for a part the app declares under `provides`. The person's browser asks the app with a token for that one part, and only for a part they hold the permission of. CSV, Markdown and `get_page` hold the table's own columns (`mb help mixing`)
- `mb apps try purchasing --queued --watch` delivers what you press on a development stack to the app on your own machine, so a press ends as done there and under Sent, which says it was delivered on this computer. It takes each send once, with the sender's rights and checks, and leaves sends to connections waiting (`mb help apps`)
- `mb apps try purchasing receive_order --object PO-1042` sends an app's operation to the app on your own machine, signed with the key in `.env.local`. A development stack without the sender's login now starts its jobs worker, with no sender, where only actions would send.
- A page can hold a view of an app as a block, `- app: {view: <app>.<view>, height: 400}`: a piece of the app's own screen, three a page at most, for a view the app declares under `views`. It gets the open entity's key and the period and filters it lists in `takes`, and a token for that view alone. A PDF, a message and `get_page` say it is not in them. `mb apps verify` checks each view's `frame-ancestors` (`mb help apps`)
- An app's `feeds` are loaded: each hour the new `feeds` job asks every app for the rows that changed and merges them into `raw_<app>`, one table a feed, with the declared types. `mb dev run feeds` does it now on a development stack. The app answers `GET <path>?after=<token>` with `SOURCES__<APP>__TOKEN` as a Bearer token. An app that hangs or answers wrongly holds up no build and keeps its last good table, and the run says which rule it broke. [Give tables back](/docs/guides/apps-with-a-backend/#give-tables-back)
  - Feeds are tested on DuckDB only. On BigQuery they have never been loaded, so compare a feed's rows with the app before you build on them ([Build in BigQuery](/docs/guides/cloud-warehouse/#what-it-costs))
- `mb apps feed purchasing --domain supply` writes the dbt source, staging model, mart, semantic model and dataset of an app's feeds from their declaration, with descriptions and policy tags, and one metric that counts the rows. It writes all of it or nothing, and never over a file that is there. A feed or column named after a word of SQL, such as `order`, is refused. `feed()` and `work()` of `@metrics-book/app/server` are the app's side: a feed that is closed without its token and paged on a change number, and what waits for people. The starter gives its orders as a feed, `mb apps new` names the secret it needs in `secrets.yml`, and `mb apps verify` finds a feed that answers without its credential
- A project can declare an app with its own backend in `apps/<name>.yml`: its screens, what a person can do there and which roles may. `mb check` and `mb build` refuse a wrong file, `mb apps list` and `mb apps show` read it, and `mb help apps` explains every key. An app opens in the navigation, in a frame on its own origin, for the people one of its permissions names. `mb shell sections off apps` turns them all off. [Apps with their own backend](/docs/guides/apps-with-a-backend/)
- `mb apps new purchasing --starter ../purchasing` declares an app and writes a working one to start from. `@metrics-book/app` checks who is asking on the app's server and gives its page the calls to Metrics Book, with test tokens for a server in any language. The package is not on npm yet, so an app takes it from a file. `mb apps verify purchasing` compares a running app with its file and checks that it refuses wrong tokens. `mb dev up --app purchasing=http://purchasing.localhost:5174` opens an app from your machine. The starter shows the project's figures above its own list once its file names a read
- A declared app's or frontend's page loads the project's fonts from your Metrics Book. Another site's ordinary pages may not, though the files are public
- One person's browser may read records 600 times a minute, over pages and apps. The operator changes it with `MB_RECORD_READS_PER_MINUTE`
- An app shows governed numbers from the reads its file declares: `mb.read` in its page, and its server with the app's service account key, for a person or for itself. The person's rows and masks apply, a policy tag stays masked unless the read lists it under `unmask`, and every call is in the audit log. There is no query for an app to send. A metric's page lists the apps that read it. `MB_APP_READS_PER_MINUTE`, `MB_APP_SERVER_READS_PER_MINUTE`, `MB_APP_READ_KEYS` and `MB_APP_READ_ROWS` set the limits
- An app's server can say what waits for its people, with `PUT` and `DELETE /api/v1/apps/{name}/work/{work}/{key}`, and read who holds a permission in the app: ids, names and permissions, never an address. `GET /api/v1/me/work` answers what waits for the person at their browser. The inbox page lists it under Waiting for you, by app, with the day it is due and a link to the app's own screen. The app's entries in the navigation show how many wait. `MB_APP_WORK_PER_MINUTE` and `MB_APP_OPEN_WORK` set the limits
- A new piece of an app's work is sent by email or Slack to the people it is for who have that channel on. Each kind of work is a rule of its own, such as `mb notifications set --rule work:purchasing/order_to_approve=email`. One person gets at most 20 a day from one app and everyone together 2,000, which `MB_APP_MESSAGES_PER_DAY` and `MB_APP_MESSAGES_PER_DAY_TOTAL` change. A title with a web address is refused
- A deployment can give an app another origin than its file with `APP_ORIGINS`, such as one for staging. The api refuses to start on an app at its own host, on two apps with one origin and on a name the project does not declare
- A deployment can send for a connection to another origin than its file with `CONNECTION_ORIGINS`, such as `shop=https://shop.staging.example.com` on staging. Set it on both the api and jobs. Once set it names every connection, and a token address on a connection's own origin moves with it. A queued send is bound to the origins in use, so changing the value refuses what is queued. The api refuses to start on a bad value or a name left out, and nothing is sent to the file's origin in its place

**Security**

- An app's feed is fetched by a process of its own, as a user that nothing else runs as. It holds that app's token and none of your other secrets, and it is ended after each feed
- Where two actions have the same label, the page of an assistant's request and the question before an HTML app sends one also show the action's name, so a person sees which of them they approve
- Over https the session cookie is now `__Host-better-auth.session_token`, which no other host of your domain can set. It was `__Secure-better-auth.session_token`. A cookie whose name is not plain ASCII is dropped before anything reads it, so none can pass for ours
- The web app's screens send `Cross-Origin-Opener-Policy: same-origin`, so a window that another site or an app opened has no hold on them. Sign-in and consent stay as they were, for clients that open them in a window
- A file is saved only when it was made for the person on the screen. If another tab has signed in as someone else, a page export, a block's picture, a metric's values CSV and a report's CSV export are refused with a message to reload

**Changed**

- A build of part of the project that leaves out a dbt function whose SQL changed is refused with `partial_build_view_skipped`, as it is for a view. The warehouse would keep the function's old SQL. Add the function to `select`.
- A mart is a `table` or `incremental` model on every warehouse, and `sorted_by` satisfies the date order rule on every warehouse.
- Syncs work on every project that runs.
- The semantic engine is anfra 0.30.0, and its report SDK 0.30.0. No number moves: the sample shop's metrics and golden answers are the same as on 0.28.0. anfra may now start several compilers in one process, which takes more memory, so the project image keeps it at one, as before. `mb upgrade` rewrites `compose.yml` for the new image. Deploy the api and anfra together, and to go back, go back to the earlier core version whole ([upgrade_0_30.md](https://github.com/enum-studio/metrics-book/blob/main/docs/decisions/anfra/upgrade_0_30.md)).
- The shop template builds in BigQuery as it does in DuckDB. Models that need the first day of a week use the new macro `monday_of_week`, because BigQuery starts a week on a Sunday.
- The shop template's estimated lost sales divides once instead of twice, so a value can move by 0.0001 where the fifth decimal is a tie. On the sample data no value changes.
- `mb sizing show --json` and `mb sizing apply --json` no longer have `warehouse`: every project's memory is now split in the same way. A project that was on Postgres gets other sizes (step 20).
- These refusal codes are gone with what raised them: `build.target_requires_env`, `build.target_requires_postgres`, `dialect_golden_compile`, `image_build_holds_credential`, `sync_warehouse_unsupported`, `warehouse_type_invalid`, and the API's `warehouse_resources.unbounded` and `warehouse_resources.unsupported`.
- A daily limit under Warehouse resources stops loads, builds and profiling. It no longer stops questions, because DuckDB answers them on your server and the cloud warehouse bills nothing.
- Queries that ran before are now refused with `measures_not_together`: those that ask for a metric the chosen field cannot split, such as ad spend by order, beside two or more metrics it does split. This is for direct queries, from an AI tool, the CLI, a report, an app or a Page's own script. The refusal lists the queries to send instead (step 19).
- An answer says `warnings_not_checked` where the api cannot read whether a total is missing.
- The audit log has one row when a person opens an app (`open_app`) and one when what they hold there changes (`app_permissions_changed`). A refused token has a row each time
- An action that sends to a service or an app no longer waits for a running sync: actions have a worker, users and secrets of their own inside `jobs`. A sync and an action may now reach the same service at the same moment, where they used to take turns, so its rate limit is shared and either may write a row first. Actions still send one at a time, so a long handler holds up the actions behind it. Monitoring says when the worker stopped and did not start again (`metrics_book_action_lane_stopped`)
- The last row of a press in `audit_event` now says how it ended. A press that Postgres refuses after its `accepted` row adds the refusal, each accepted item of a refused batch adds one with the reason `batch_refused`, and a write that was never answered says `outcome_unknown`. A delete that waits for its confirmation names the policy that allowed it, and a row names a policy only where the policy was asked
- A record write through an action whose outcome is unknown, because the database never answered, now answers 500 `actions.outcome_unknown`: "We cannot tell whether this was saved. Look at the row before you send it again." It answered 500 `internal`. A batch answers the same. `mb actions run`, `mb budgets set` and the web app show it as it is
- A press of an action whose row or row rules could not be read now answers 503 `unavailable`, "retry in a few seconds", where it answered 404 `action_not_found`. Nobody could say whether the row is yours, so it is not said to be missing. A row you may not see, or a key no row can have, answers 404 as before
- An action whose destination took the request and never answered now says to check the destination before trying again. It used to say that the destination could not be reached, which can lead to the same write twice
- An action now says the same when the destination answered with a 5xx, a redirect or more than 64 KiB, since the write may have been done. It used to say that the destination refused it or that the reply was too large. Only a 4xx says that the destination refused
- An action no longer sends a field in its path when the value has a `.` or `..` part between slashes, such as `a/../b`. A service could read it as another path. The person sees that the request did not pass the sending checks

**Removed**

- `layout_definition` in the answer of a page has no `parts` and no filter `order` any more (step 13)

**Fixed**

- The api no longer gives up a start on a busy host. It asked Cerbos one question before it serves and stopped when no answer came within two seconds, so `mb dev up` could fail when several projects started at once. It now asks again for up to 20 seconds. It still never starts without the answer.
- A first load into BigQuery under a daily warehouse limit failed with `warehouse_pipeline_monitor_unavailable`. dlt asks for its own tables before it makes them, and the job monitor waited for the billed bytes of that failed query, which BigQuery never gives.
- A project with a `microbatch` model failed its chain at the catalog, after publishing, on every warehouse. dbt leaves such a model's compiled SQL out of what a build writes, so dbt now compiles those models again.
- After a build of part of a project, the policy tag check read SQL that dbt compiled after the build. A model that looks up its own table could show another branch there than the one that ran, and a tagged column could go unlocked. The check now reads the SQL that ran. dbt does not keep that SQL for a `microbatch` model, so each column of one whose SQL holds Jinja other than `ref`, `source` and `config` now needs the tags of what the model reads, or a `declassify`.
- `mb ops bench` on a `bigquery` project now says why it is refused, and what to run instead. It said only that the job failed.
- One unanswered question about a running BigQuery job no longer stops a load or a build under a daily warehouse limit. The monitor asks again for up to 30 seconds, and the log names the kind of error.
- A `number` field of a record, and any source column such as `decimal(38, 2)`, could not be loaded into BigQuery, which takes at most 29 digits before the point. The column now has that many, and a larger number fails the load.
- A metric that the chosen field cannot split, such as ad spend by order, no longer loses its total beside other metrics. Asked for together with two or more metrics that the field does split, the total was empty in a few rows, and a metric worked out from it, such as a variance from plan, was wrong there. This was the known fault of 0.5.38 and 0.5.39. A Page, a file and a goal now ask for such metrics in queries of their own and join the rows. So does a table or a profit and loss statement with two metrics that count the same thing by different joins, which was refused before. A table that shows an order and its day keeps a row for a day with ad spend and no orders, with the spend and no order. A table asked for in several queries shows the refusal in a file, such as a PDF or the Markdown export, when one of them has more than 1,000 rows. The screen can still show it. **What to do:** ask again any answer by a field that did not split one of its metrics. A Page's kept answers correct themselves.
- `mb kit preview` works on Linux. It ended in `kit.preview.failed` with `kit_preview_output_unsafe`, because Docker made the folder the job wrote to owned by root. The job now writes a volume of the dev stack, and `mb` copies the results into `.metrics_book/state/kit-preview/`, where they were before. Run `mb dev up` again after the upgrade. If `mb` says it cannot write that folder, remove it with `rm -r .metrics_book/state/kit-preview`

**Known fault, not new in this version**

- A metric worked out from a total and from two or more other lists of rows, such as a variance from plan, can lose that total even when it is asked for alone. It is still answered as before, and no warning says so. Asking for its parts in queries of their own gives the right numbers.
- When a question by two or more fields, such as day and order, asks for totals alone, a total that fewer of the fields split can be empty in a row that only a later total has. Naming it last gives the right number.

## 0.5.39 (2026-12-25)

Project format 4. To upgrade: `mb upgrade 0.5.39`.

There is a database migration, which the api applies when it starts.

**Added**

- Search finds the chart or table a page already shows: `search` answers it as kind `block`, with its page, among the blocks its reader may see. A hit is `strong` when the block holds at least half of the asked words, and beside a strong one the app's All view lists no weak one.
- Every data block on a page takes `title` and `about:`, the questions it answers. `mb check` warns about what is missing or repeated (`pages.block_about_missing`, `pages.block_title_missing`, `pages.block_title_repeated`, `pages.block_question_repeated`); it refuses only for a section your project marks `required`. A title is your choice: `off: [pages.block_title_missing]` in `conventions.yml` turns that warning off.
- A block's question can carry `opens: {split: ...}` where a table answers it only after a button. Search answers that press with the hit, and `mb check` refuses a split the table does not offer (`pages.about_opens_not_offered`).
- `mb check` warns when what a block shows changed since the merge base with `main` and its questions did not (`pages.block_question_stale`).
- `mb quality --questions` asks each block's own questions of the search of `mb dev` and says where each block came.
- `get_page` and the Markdown export head each block with its `title` and list its questions under it.
- A link with `#block=<section>.<block>-<key>` opens a page at that block. The page answer carries each block's key in `block_keys`.
- The panel behind a report's (?) lists its charts and tables under their titles, with the questions each one answers.
- ⌘K lists up to three charts and tables that answer what you type, above its pages.
- `documentation.block` in `conventions.yml` sets what a block documents, `mb conventions show` lists the sections of every documentation type, and `mb conventions apply` writes a project's block sections into its agent files.
- Ask AI in search, off until a project turns it on. A person types a question and gets one block a page has, or a new one made from your metrics, with a line that says how the question was read. The provider gets the question and names, never a figure. `ask_in_search` in `stack.yml` names the provider, Claude, OpenAI or Gemini, and the model; a policy says who may ask. [Ask AI in search](/docs/guides/ask-ai/)
- `mb ask limits show` and `mb ask limits set`, and a settings page, hold what a project and each person may spend on AI. They start at 1 US dollar a day and 10 a month for the project and 2 a month for each person, and cover search embeddings too where Ask AI is on.

**Changed**

- What agents read about a data block's title and questions has a topic file of its own, `.metrics_book/agents/block-questions.md`, so `pages.md` stays short enough to be read whole. `mb upgrade` writes both.
- The app draws a block's `title` above every data block that has one, the same whatever draws the block. Only key numbers drawn by the app showed theirs before. A saved block in your space does not repeat the name its card shows.
- The sample shop's blocks say which questions they answer, and those a section's title does not already name have a title.
- `mb quality --local` has one more check for each page: the share of its blocks that say what they answer. Its page scores fall until you write the lines. The score the app and the API show counts no blocks.

**Fixed**

- `mb kit preview` works in a project with a palette of its own in `palettes/`, the sample shop among them. The jobs image held no such file, so the command ended with `preview_render_failed`. A palette that cannot be read now has a code of its own, `kit_preview_palette_invalid`.
- A chart in a PDF or a PowerPoint no longer shows the screen's controls, such as the metric tabs, the switch between chart and table and the download button. The chart takes their room, and the shown metric's name stands above it as text. A list that a guide cuts short on screen says there how much of it is shown, such as "5 of 7 metrics".

**Known fault, not new in this version**

- A metric that the chosen field cannot split, such as ad spend by order, repeats its total in every row. Asked for together with two or more metrics that the field does split, that total can be empty in a few rows, and a metric worked out from it, such as a variance from plan, is then wrong there. Metrics that the field splits stay right, and so do metrics asked for one at a time. **Until it is fixed:** ask for a metric that the field cannot split in a query of its own.

## 0.5.38 (2026-12-24)

Project format 4. To upgrade: `mb upgrade 0.5.38`.

There is a database migration, which the api applies when it starts.

**Before you upgrade: the numbers of a running period change**

- A change on a period that is still running now compares complete days only. The number itself still includes today so far. A few hours of today used to be compared with a whole day a year ago, so every change looked worse than it was. An example: on the morning of 10 May a shop reads Month to date. It shows 646 orders for 1 to 10 May, as before. It compared them with 720 for 1 to 10 May last year, down 10.3%. Only 6 of the 646 came from the 10th, so it now compares the 640 of 1 to 9 May with the 650 of 1 to 9 May last year, down 1.5%, and says "to 9 May" beside the change. Tell your readers before you deploy.
- Today, a month, quarter or year on its first day, and a week on its first day hold no complete day yet. They show the day so far and no change.
- A day is complete once every source behind a number was read after that day ended. A load at noon does not complete today. Where one source is behind, the changes that read it stop at an earlier day and say which, or say that there is no complete day to compare.
- Look for sources that would hold their changes back. A file that never changes again needs `frozen` in its `pipeline.yml`. A resource that looks at a file, finds it unchanged and knows that it is still current must yield an empty page (`yield []`); one that yields nothing at all counts as not read. [A load that brings nothing](https://github.com/enum-studio/metrics-book/blob/main/docs/standards/pipelines.md) has the cases.
- Set `time_zone` under `brand` in `stack.yml` if your days do not end at midnight UTC: `mb brand locale en-GB --time-zone Europe/Copenhagen`. With markets in several time zones, name the one whose day ends last.
- A drawing script that works out a change itself must set the comparison against `whole` where it is there: a tile's, a statement's and a map's data carry it beside `value` and `comparison` while the shown number holds an unfinished day. `whole ?? value` is right in both cases. `filters.whole` holds its days. A script that reads the clock keeps its own days; use `filters.through` for the last complete day and `filters.days.today` for the project's date.

**To upgrade**

1. Run `mb upgrade 0.5.38` and commit the result. It also writes the two new topic files for agents.
2. Set `time_zone` if your days do not end at midnight UTC, and look for sources that would hold their changes back. Both are described above.
3. Run `mb check` with this version, then deploy.
4. Ask again for sends to a connection that were waiting while the api restarted. They stop as `access_changed`.

**Added**

- An entry of `schedules` in `stack.yml` can name its `sources`, such as `job: load` with `sources: [shopify]`. The load then reads these sources and no other, so one source can load each hour while the chain loads all of them at night. A job of the project's own gets the list as `ctx.args["sources"]`. `mb check` refuses a name that is no package in `pipelines/` (`schedule_source_unknown`), and `sources` on any other core job (`schedule_sources_job`). By hand: `mbr run load --args '{"sources": ["shopify"]}'`.
- `time_zone` under `brand` in `stack.yml` says when the project's days end. The default is UTC. `mb brand locale --time-zone` sets it, and `mb check` refuses a name that is no IANA time zone (`time_zone_unknown`).
- The API's page and shell answers, `get_page` and the last line of a page read carry `days`: the project's date, the last complete day, and the last complete day of each metric whose source is behind.
- A dimension filter in `shell.yml` may say `pick: one`: a reader picks one value at a time, and none still means all. A read, an export or a `get_page` call with several values is refused with `pages.filter_takes_one`. A link or saved view with several shows the choice instead of the page. `mb check` refuses it beside `needed: several`.
- A pipeline's setting in `secrets.yml` can list its `plain_values`, such as `[full, recent]`. Jobs treated each declared value as a secret, so a value that is part of a model's name stopped the build. Only a value equal to a listed one is left alone; any other, such as a key put there by mistake, stays a secret. For `SOURCES__` names, and never together with `hint` or `generate`.

**Changed**

- Tiles, tables, statements, waterfalls, maps, exports, previews and `get_page` compare the same complete days. Tiles and statements read them in the query they already sent; a table that shows changes, a map, and a number under a row rule send one more query for each query of their comparison. On a running period the CSV file of tiles, a statement or a waterfall has the value over the complete days in `complete_days` and their last day in `complete_to`; tiles drawn by a script leave the day out where a source of theirs is behind. That of a trend that compares and of a table with changes has `complete_to` alone. The queries over the complete days do not count toward a page's 40, so no page is refused for the period a reader picks or for a source that is behind; a page read may hold 120 with them. A trend draws today as its unfinished last point, and the comparison line stops at the last complete day. Home, a metric's page, Goals and guides show complete days only. There were four rules before: today, yesterday, the last date in the data, and today in the reader's own browser.
- A number on Home says which day it ends on, such as "Last 90 days to 22 Dec, vs last year". Home shows complete days only, so its number can differ from the same metric on a page, which holds today so far.
- A trend's table shows no change for a step that is not over.
- A long change on a tile breaks onto a second line, such as "↓ €124,207.06 (35.2%)" over "to 23 Dec". It ran past the tile's edge on a laptop.
- On a screen narrower than 1280 px, a page whose period has no complete day yet says "No complete day to compare yet" under its title. The filter bar has no room for it there.
- The `ecommerce` template's drawing of what moved net sales (`blocks/net_sales_walk.js`) compares complete days too, and says when there is none yet. `mb templates install ecommerce` brings it to a project that has not edited its copy.
- `completed_days: true` on a waterfall draws the complete days alone, in the project's time zone, and leaves the bridge out while a period has none. Without it the bridge includes today so far.
- A query that the data source stops for lack of memory is run once more, in another anfra process. If there is none, or it fails too, the reader and the API get 503 `engine_out_of_memory`, "The query engine is too busy right now. Try again in a moment.", with the cause in `detail`. It was 400 `engine_query_failed`, "The data source failed to run the query", which reads like a missing table. The metric `metrics_book_anfra_out_of_memory_total` counts the second tries and the refusals.
- A page filtered to one value, such as one team, needs less memory and time where its metrics are several joins away from the filtered field. A wide table could run out of memory with a filter and pass without one. The numbers stay the same. It covers filters on text fields, for readers without a row rule. With several values picked at once, nothing changes.
- Two of the topic files that `mb upgrade` writes for agents were too long to be read whole. Page tiles now have their own, `.metrics_book/agents/page-tiles.md`, and so do the sidebar and the home, `sidebar-and-home.md`. The text is the same, and the table in `AGENTS.md` names both.

**Known fault, not new in this version**

- A metric that the chosen field cannot split, such as ad spend by order, repeats its total in every row. Asked for together with two or more metrics that the field does split, that total can be empty in a few rows, and a metric worked out from it, such as a variance from plan, is then wrong there. Metrics that the field splits stay right, and so do metrics asked for one at a time. **Until it is fixed:** ask for a metric that the field cannot split in a query of its own.

**Security**

- A job's log and errors no longer show the password of a `scheme://user:password@host` URL that a program prints without the URL. Only the whole URL was hidden. The password is hidden as it is written in the URL and with its percent codes decoded. One under 12 characters with only lowercase letters, digits and underscores is still hidden only inside its URL, since a model's name could contain it: use a longer one. A build now stops with `artifact bundle contains a secret value` if its models, SQL or descriptions contain the password: change the password then.
- An unused set-password link now ends when somebody revokes the `access:write` sign-in it was made with, and when the admin who made it signs out everywhere, sets a new password or is suspended. It does not work while that admin has no access at all. It still outlasts that sign-in's hour, for up to 24 hours, and the approval page now says so. A link made before the upgrade does not name its sign-in, so revoking that alone does not end it.
- A send that waits for a connection also stops, as `access_changed`, when the person who asked for it signed out everywhere, set a new password, got other row attributes or had that sign-in of `mb` revoked, and when the service account's key it was asked with was revoked. Sends that wait during the upgrade stop too: ask for them again.
- The approval pages say that a signing key ends at its account's age limit, and that an app which reads also reads the person's own alerts, the metrics they follow and notes.

**Fixed**

- Two metrics that count the same thing, such as days or shops, by different joins no longer spoil
  each other's number. Asked for in one query under a filter, the second one was worked out from
  the first one's days or shops, and could be too low or empty without a warning. A Page now reads
  them in queries of their own. A direct query, from an AI tool, the CLI or a Page's own script, is
  refused with `measures_not_together`, and the refusal lists the queries to send instead. So is a
  table with two such columns or a profit and loss statement with two such lines. A metric built from two such parts is refused with
  `measure_counts_two_ways`, and a goal on one shows as unavailable. **What to do:** ask any answer that held two such metrics under a
  filter again.
- An answer now says when a filter has no effect on a metric that switches its joins with `relationship(...)`. Before, it said only that this was not checked. In a dataset with a join over a range it says so once the catalog job has run on this version.
- An answer no longer says that a filter has no effect on a metric when it has one. That happened where one condition of the metric compares fields of two models, such as `where(dates.month == 'a' and orders.channel == 'b')`, and where it groups by fields of two. It also happened where a metric lists rows by one model, such as an average per month, and the query adds a filter or a breakdown on another. A rank, a running total or a share of the total is no longer said to miss a filter beside a breakdown either, since the filter can change which rows it is worked out from. The number was right. The answer now says that this was not checked.
- The check for filters without an effect reads each definition once, not once for every column and filter, and its work has a limit. A query with 100 columns and 300 filters could hold the api for about half a second. Beyond the limit the answer says that this was not checked.
- In a project with policy tags, a restart that stops the run serving a saved target no longer keeps
  that target back. The run that starts again by itself used to refuse with
  `policy_tags.new_locks_held`, and the target waited for the next chain. A run that had named the
  models it would build now leaves only those in doubt, for builds of the same commit. A stopped run
  that had not named them still leaves every model in doubt, unless it served a saved target and had
  not started dbt.
- A `map` with `places` and `opens: everywhere` fits its points closely when they all lie in the listed
  places. It used to keep at least half a degree of land, about 55 km, on every side, so one city's
  points shrank to a spot. A single point keeps about 3 km around it.
- Opening a point on such a map without a `link` or a `mix` shows a small card with its name, number
  and category. It used to be an empty panel over the whole height of the map.
- A PDF and a PowerPoint show every month of a `profit_and_loss` block and every column a `pivot` shows, which is at most 30. A year by month showed no month at all in a PDF, and in a PowerPoint the first months beside the Total of all of them. What does not fit now goes on in a next part, on a slide of its own, with the row names and the Total repeated and a line that says which columns it holds. The Total of a part reads "Total, all months" or "Total, all columns". A `table` too wide for a PDF is drawn smaller, so no column runs off the paper.
- A table too wide for its slide no longer has every heading twice in a PowerPoint.
- A stored compile that was refused and then compiled again keeps its new row. The delete of the refused
  row could land late and take the new one with it, which cost one more compile.

## 0.5.37 (2026-12-23)

Project format 4. To upgrade: `mb upgrade 0.5.37`.

There is a database migration, which the api applies when it starts.

**Before you upgrade, if a project uses policy tags**

- More metrics are answered for readers who may not see a tag. A metric can take a tag only from a
  mart column it counts, such as orders or sales per customer where the customer's id is tagged. It
  is now answered wherever the count is. It used to be refused when it also summed another column, or when the query joined or
  filtered on one. This takes back a part of what 0.5.36 and earlier versions refused. The tagged column
  itself, and a metric with a tag of its own, are as protected as before.
- Look through the metrics that show a policy tag nobody gave them by hand. One that must stay
  hidden needs a tag of its own. Do this before you upgrade: add `@tag('policy:<tag>')` to the
  metric, deploy and let the chain run. After the upgrade, check that a reader without the tag is
  refused that metric in a period.

**To upgrade**

1. Run `mb upgrade 0.5.37` and commit the result. It rewrites `compose.yml` for the new monitoring images.
2. Run `mb check` with this version before you deploy. In a project that tags a column it now refuses a source column that a model reads and no YAML declares (`policy_tags.source_column_undeclared`). Declare the column, with a policy tag when it points to a person.
3. Upgrade `mb` together with the deployment: an older `mb` refuses the new states of `mb source list`.

**Security**

- A model's row preview, its column profile and the details of its dbt tests now follow a policy tag that is written on a dimension and not on the column it reads, as queries already did. A dimension over several columns gives its tags to each. Before, a reader without the tag saw the column's values there. A tag declared on the column was always followed. `mb check` now names each dimension whose tag its column does not declare (`policy_tags.unplaced_dimension`, a warning): declare the tag on the column too, then run `mb tags apply TAG COLUMN --downstream`.

**Changed**

- `mb check` names each source column a model reads that no YAML declares. Such a column can carry no policy tag, so a model that showed it under a new name would show its values in full. A read in a filter, in a join condition or through a `select *` of the same model counts too.
- When the YAML tags a source column that the loaded table does not have, the catalog sync names the column in the job's log and on its step. It gave only a count before.
- Alertmanager moves from v0.34.1 to v0.35.1. A Slack message refused because Slack is busy is now sent again instead of dropped.
- Monitoring moves to VictoriaMetrics and vmalert v1.159.0 and node_exporter v1.13.1. VictoriaMetrics now keeps a new index for each day: going back to an earlier version keeps the data, but that version cannot find what was stored after the upgrade.
- Each caller may run 120 declared actions a minute, dry runs included, and have 20 sends to a connection waiting at once. A call with 400 targets counts once, so saving targets and backfilling them with `mb budgets set` work as before. Over a limit the answer is 429 `rate_limited` and says when to try again.
- A send to a connection leaves only while the person who asked for it is not suspended and still holds the roles they asked with. Otherwise it ends as failed with the reason `access_changed`, and nothing is sent.
- A target saved after a run that failed, or that only loaded data, waits for the next good run, and the Targets tab says so. The
  save is kept: that run serves it. After a good run a target is still in the plan about two minutes
  after saving. The metric's budget in the API has a new field, `waits_for_run`.
- A rollback goes to the chain before the served one, however many targets were saved since. On DuckDB
  the run that serves a saved target takes the place of the run it was built on. Until the
  first chain after the upgrade, a rollback can still go to a run that served a saved target.
- An HTML app's script reads only the datasets its own queries and filters name, as a `custom` block reads only those it lists. An app that passes `mb build` names them all, so nothing changes for it.
- What a browser keeps to open a page faster holds a short number for the filters set on other pages. Their values are in it only where the page's own address has them. Records from earlier versions are removed when the app is next opened.
- `mb alerts recipients --email ADDRESS` finds the person a whole email address belongs to, so you can send them a shared alert. It answers with their name or with nobody, never with an address. The MCP tool `list_alert_recipients` takes `email` too, and the API has `POST /me/alert-recipients`. Each look-up takes 10 queries from your allowance. A signed-in person can learn this way whether an address has access. The page where you connect an app now says that the app sees the names of people and can find who an address belongs to.
- The audit log now has a row for each browser session that somebody ends: signing out (`sign_out`), and ending one or more sessions (`end_session`). It says who ended it and which session it was. A session that runs out by itself writes nothing. If the row cannot be written, an ordinary sign-out still goes through and the api's log says so. An admin who signs out while viewing as another person stays signed in then.
- A command line sign-in for an hour (`access:write`, `ops:write` or `secrets:read`) now shows in the admin's list of connected apps and under My connected apps, with its scopes and when it ends. Disconnect it there to end it sooner. That also ends the other `mb` sign-ins approved in the same browser session.
- The page where you approve a command line sign-in now also says what it reads for someone who may read operations: how the stack runs, and the SQL other people ran on data they may read, with the values they filtered by. It also says that a sign-in reads the names and email addresses of the people who own what you may read, and the names of people who ask, answer, write notes or may edit your teams' alerts, which can be their email address. What a sign-in may do has not changed.
- The page where you connect an app now says that, if you may read operations, the app sees when each data source was loaded, and how each load and the build after it went. It could see that before.
- Reports, page pictures and exports are drawn by Chromium 161, up from 156. The api, the runner, the web app and `mb` move to the newest minor versions of the libraries they use.
- Data sources says where each source stands:
  - A source marked `frozen:` reads "One-time copy, 30 Jun 2024". The day comes from the new `copied_on: 2024-06-30` in its `pipeline.yml`.
  - A source the project declares and that never loaded a row was missing. It is now listed as "Not loaded yet", for people who may read load history.
  - A source whose loads pass and read nothing reads "No new rows since 8 Dec 2026" after 36 hours. One that asked for changes and got none stays up to date: its resource yields the empty page it got.
  - The headline counts only sources that load.
- A data source can have a name readers know: `name` in `pipelines/<name>/catalog.json`, at most 60 characters. `mb check` refuses a name two sources share (`pipelines.catalog_invalid`). Without one the folder's name shows, as before.
- `mb source list` gives the new states `copy` and `quiet`, and the fields `one_time_copy` and `no_new_rows_since`. Upgrade `mb` together with the deployment: an older version refuses them.

**Fixed**

- When a restart stops the run that serves a saved target while it builds, that run starts again by
  itself. Before, the target waited for the next save or the next chain.
- When two readers ask at the same moment for a query result that was never finished, both are now told to run the query again (`result_publication_failed`). One of them used to be told to try again shortly.
- A tile whose metric has no date stays on a partner's, store's or client's page and says "No value". It used to be listed under "Doesn't apply here".
- Ending all sessions of a person with more than a hundred old ones now ends every live one. It used to look at a hundred only.
- `mb` refuses an empty label file or shell file with a message that names the file. It used to stop with a Python error.

## 0.5.36 (2026-12-23)

Project format 4. To upgrade: `mb upgrade 0.5.36`.

0.5.35 was tagged but never published: its api image did not pass the vulnerability scan, because
of an advisory for the sign-in library that came out on 22 December. Everything listed under 0.5.35
is in this release. If you come from 0.5.34, follow the upgrade steps of 0.5.35 too, with 0.5.36 as
the version.

**To upgrade**

1. A script that runs `mb skills sync --update --yes` now needs `--expect COMMIT` for each source that moves. `mb skills sync --update` ends with the command to run.

**Security**

- Fixed: a reader for whom a measure or metric is hidden by a policy tag (`aggregates: count_only`
  or `deny`) could read its values with a specially written query. It made no difference whether the
  tag was its own, a dimension's, or that of a mart column it counts. Such a query is now refused.
  Treat every earlier version as affected. If a project uses policy tags, upgrade now. The values of
  a tagged mart column itself were not shown, nor was a sum over one.
- Fixed: the same reader could learn on which side of a value they chose a hidden measure was, for
  each group, in two ways: from the groups an inner step of a query kept, and from whether a query
  failed. Such queries are now refused, with `masked_field_filter` or `masked_field_use`. Treat
  every earlier version as affected.
- Fixed: under a row rule, a specially written query could still learn something about a value outside
  the reader's rows, from whether the query failed. Treat every earlier version as affected. If a
  project uses row rules, upgrade now. Under a row rule, a number in a query may now have at most six
  decimal places and 19 digits, a quoted text must end on its own line, and a query holds at most one
  `limit:`. Other queries are refused with `row_scoped_expression`.
- The sign-in library `better-auth` moves from 1.7.12 to 1.7.16. It closes [GHSA-q747-mqgr-4gh7](https://github.com/advisories/GHSA-q747-mqgr-4gh7), a flaw in its phone number sign-in. Metrics Book does not use phone number sign-in, so no deployment was open to it.
- The api image moves to Node 24.24.0, the security release of 7 December 2026. It fixes four high-severity issues in Node's TLS, HTTP/2 and crypto modules.

**Changed**

- For a reader with such a hidden measure on a model a query reads, two more queries are refused,
  because the API cannot tell which aggregate is the hidden one: a breakdown by an aggregate per
  customer, such as the month of their first order, and an aggregate over a step that kept its rows
  by a measure. A query that names the hidden measure may no longer do arithmetic of its own; put
  the computation in a definition in git. In a query written as a pipeline (`model | group(...) |
  select(...)`) that names the hidden measure, every other computed column must be one the tag
  allows too. A pipeline that names a measure which takes its tag from a mart column may do no
  arithmetic of its own either, also where the tag allows the measure itself, such as a count. Other
  readers and other queries answer as before.
- For every reader, a filter's value may hold a `(`, a quote or `//` after a `)`, as in "Acme (UK)
  (Ltd)", only where the dimension is declared `type: 'text'` in its model and no dataset declares it
  again. Elsewhere the query is refused with `invalid_query`.
- The page where you approve a command line sign-in now says more of what the sign-in may do. An ordinary one also runs actions, asks and answers questions, and changes your alerts and settings, within your roles. An admin's also reads who has access, with email addresses, and the audit log. One with `access:write` also makes password links and service account keys, and the page says that a key keeps working after the hour. What a sign-in may do has not changed
- After you approve access for an hour, the page says that it ends by itself and how to end it sooner. It used to say that the access shows under My connected apps, which it does not
- The audit log now has a row for each answer to an app or command line that asks to connect, Allow and Deny alike: who answered, for which app, with which scopes and from which session (`approve_connection`). If the row cannot be written, nothing is approved and the page asks the person to try again
- The API contract names `access:write` on six operations that already asked for it: a person's title, a metric's owner (set and remove), who may edit a team's alerts, and the warehouse limits (set and reset)
- In the rows behind a number, a part that keeps some rows of a metric has that metric's name, such as "Members who left". It used to be called after the first field of its condition, such as "Count of Is test". Where two parts would read the same, the narrower one says "(filtered)"
- When the api starts, it removes apps that registered themselves more than 30 days ago and that nobody ever allowed. An app that is connected, was disconnected or is disabled stays
- The list of people a shared alert can go to (`mb alerts recipients`, `GET /me/alert-recipients`) now gives names. Only admins get email addresses, as in the list of people. Until now every signed-in person's browser session and `mb` got the addresses
- `mb skills sync --update` pins only the commits that were reviewed. `--yes` needs each one named with `--expect`, and a source that has moved since is refused with `skills.commit_not_reviewed`; no pin changes. With `--json` the command is `pin_command`. The diff starts from the pinned commit, not from the folders installed now, and names empty files and files that become executable. In a terminal it shows control and invisible characters as escapes. A source with two file names that differ only in case is refused.
- The text output of `mb questions`, `mb saved` and `mb usage` is laid out differently, so a script that reads it needs a look; `--json` is unchanged. In `mb questions` the status or the verified mark comes first on its line, what people typed stands behind `> `, and names are in quotes. In all three a list keeps one row per item, and on a terminal a line that is too wide is folded under itself.

**Fixed**

- A long number on a tile gets smaller to fit before it is cut, down to the size of a heading, so a large amount in a narrow tile no longer ends in an ellipsis. The height of the row stays.
- A line by week on the home marks its first week as partial when the days shown begin inside that week, and says how many of its days it holds. It did so for a month already.

## 0.5.35 (2026-12-23)

Project format 4. To upgrade: `mb upgrade 0.5.35`.

Search that finds a partner, a store or a client by name, red, amber and green marks on the values
you name, and builds that stop when an image would hold files no commit has. The semantic engine
moves to anfra 0.28.0.

**To upgrade**

1. Run `mb check` with this version before you deploy. It refuses two things it used to pass:
   - A filter that reaches a metric only by picking days (`pages.filter_unreached`,
     `pages.rows_unreached`). Move the metric to another block, add the join, or write `ignores` on the
     block when picking days is meant.
   - A link whose key carries a policy tag, wherever the key is written
     (`policy_tags.entity_key_tagged`). Link by a key without a tag, or remove the link.
2. A deploy that runs `mb build` in a folder with changes that are not committed now stops with
   `build.uncommitted_files`. Commit them first, or remove them. Files git ignores count when an image
   would hold them.
3. Run `mb upgrade 0.5.35` and commit the result. It rewrites `compose.yml` for the new anfra image. There is no database migration.
4. Deploy the api and anfra together. An api of 0.5.34 or older reports anfra 0.28.0 as down, and this api reports anfra 0.26.0 as down. `mb check` refuses a `compose.yml` with another core's anfra image.
5. To go back, go back to the earlier core version whole, never the anfra image alone.
6. A chain started with `select` or `exclude` that leaves out a view whose SQL changed now stops with
   `partial_build_view_skipped`. Add the views it names, or build everything once if it gives that
   command. Nightly runs of the whole project and `state:modified+` are not affected.
7. Let the first chain after the upgrade build the whole project, not named models. `skip_load` is
   fine. A build of an older version did not record which views it left with their old SQL.
8. Upgrade `mb` together with the deployment: an older `mb search` refuses the new kind `entity`.

**Added**

- Search finds things by their name: a partner, a store or a client, whatever a project has an entity Page for. ⌘K and the Search screen list them first, and MCP's `search` and `mb search` return them as the kind `entity`. A reader finds only what they may open. A list whose key or name carries a policy tag is never searched by name, and `search: false` keeps any other Page out. When a search could not look through every list, the answer names the ones left: "Not searched by name: Stores." An installed `mb` from before this release does not know the kind `entity`, so upgrade `mb` together with the deployment.
- An entity Page can show a small picture beside the name: set `image` in its `header:` to a dimension that holds one as text, such as `data:image/webp;base64,...`. The Page reads it last, and shows the name's initials where there is none ([Pages](/docs/guides/pages/)).
- A palette can give the sidebar its own colours in each mode, under `sidebar`. A dark sidebar was drawn in dark mode's colours in light mode too, so a change to dark mode's cards also changed light mode. With its own colours neither mode borrows from the other. They may name the current item's ground and text (`selected`, `selected-ink`), and the sign-in page's brand panel follows a dark sidebar. A palette without `sidebar` looks as before.
- `components.charts.tooltip: dark` draws a chart's tooltip dark in both modes. `inverse` turns it light in dark mode.
- A guide's text can link to a page: `[Which products sell?](/pages/products/overview)`. `mb check` refuses a path that is not a page of the project and suggests the nearest one. A reader who may not open the page reads the words without the link.
- `value_tones` in `semantic/metric_values.yml` says which values of a field are a bad state, one to watch or a fine one. Tiles, tables, pivots and maps draw the same red, amber or green mark beside the value's name, in three colours measured to be told apart by colour-blind readers, in light and in dark. A `draw` script reads them as `--mb-tone-bad`, `--mb-tone-watch` and `--mb-tone-fine`, and `mb.valueTone(value, field)` and `mb.valueOrder(field)` say which value has which, so no script lists the values itself. `mb check` refuses tones over a field with a policy tag (`policy_tags.value_tones_tagged`).
- A tile on an entity page can say which entities it is about with `applies_when`, one field and a list of values. For another entity it is left out while it has no number, and one line under the tiles names it: "Doesn't apply here: Average shipping cost". The PDF, PowerPoint, Markdown and `get_page` do the same. Nothing looks different after the upgrade until a page file uses it.

**Changed**

- A filter a reader sets follows them from page to page in the same tab, and no longer changes a page open in another tab. A new tab starts from the choice made last.
- When a session ends under an open screen, sign-in returns to the page without what its address held after the path. Someone else who signs in there no longer opens the page with the last reader's filters. The same reader gets a page's filters back; rows they had opened are closed. A shared link opened without a session keeps its filters.
- Back opens a screen where the reader left it. A list's own scroll is put back too, so the row they opened is in view again. It opened at the top.
- A row lights up under the pointer only where a click anywhere on it opens something. Every row did, in tables, lists and the profit and loss.
- The rows behind a number on an entity page name the entity, such as Customer: Nordlys. They gave its key.
- An address that is a folder of pages and no page, such as `/pages/products`, opens the first page in it that the reader may open. It said Page not found.
- `mb check` and `mb brand check` warn with `palette.sidebar.rail` when a palette's light mode has a dark `sidebar` and `components.rail.style` is not `dark`. A mark on the sidebar that the palette does not name was then dark on dark.
- A profit and loss statement writes a change in points as `pp`, as tiles and tables do. It wrote `pt`.
- A metric that is a date, such as a latest order date, reads "1 Dec 2026" in a table, as a field that is a date does. It was the stored "2026-12-01", so one table could hold both. Sorting and the CSV keep the stored value.
- A date at the top of an entity Page reads as it does in the Page's tables, such as 22 Apr 2027 instead of 2027-04-22, also in a PDF and a PowerPoint file.
- The Search screen puts datasets, fields and tables under More, and no longer tells a reader whether it searched by words or by meaning.
- `mb build` refuses project files that go into an image and are not as the commit has them, and names them (`build.uncommitted_files`). It built them into images stamped with that commit, which the worker trusts for the same code, policy tags included. `mb dev up` still runs the files as they are ([#951](https://github.com/enum-studio/metrics-book/issues/951)).
- A partial build that leaves out a view whose SQL changed stops before dbt builds anything (`partial_build_view_skipped`) and names the views to add. The warehouse kept the view's old SQL while the policy tag check read the new, so the check could clear a tag that the old view still showed ([#952](https://github.com/enum-studio/metrics-book/issues/952)).
- The categories of a map follow `value_order`, as tiles, tables and pivots do: the same order in the legend and the same colour as in a tile. **A map whose category has a `value_order` changes its colours.** A map without one keeps its colours, from A to Z. The list of what stands out at a place still reads from A to Z.
- A street map without a single place says that there is nothing to show, as the plain map does. It drew an empty world.
- After the upgrade, a block with nothing to show is one quiet line in place of a large box. It reads "Nothing in this period", or "Nothing to show" where the block does not follow the period, such as a table with `period: false` or figures without a date. While a filter is set it still reads "No data for these filters" and offers to clear them. On a Page with a `statement`, a section that holds only a `map` or a `pivot` without dates now stays, since the closing line says "in this period". You change nothing.
- Dark mode, on pages without an inset: the phone's top bar and the filters have the page's colour instead of the cards'. A pivot's lowest value has the card's colour, so it no longer looks like a hole. An open "Hide breakdowns" is an outline instead of a filled button. Light mode is unchanged.
- `mb check` refuses a filter that reaches a metric only by picking days, with the codes `pages.filter_unreached` and `pages.rows_unreached`. Leads have no plan, but share their days with the members who do, so a filter on the plan kept the days on which anyone held it and showed every lead on them. A Page marks such a figure too, where the api can decide. Before you upgrade a project with such a Page: move the metric, add the join, or write `ignores` on the block when picking days is meant.
- The semantic engine is anfra 0.28.0, and its report SDK 0.28.0. The sample shop's metrics and golden answers are the same as on 0.26.0. Each anfra process still compiles one query at a time ([upgrade_0_28.md](https://github.com/enum-studio/metrics-book/blob/main/docs/decisions/anfra/upgrade_0_28.md)).
- anfra now holds a report to the datasets it lists in `<meta name="anfra-datasets" content="...">` when anfra serves the report itself. Metrics Book serves reports through its api, so no report stops working. Add the line, naming the datasets the report queries, only if you also open it in anfra's own console.
- `mb ops health` says when anfra may be down because its image is another core version's.
- On Postgres, BigQuery and Snowflake each dbt call of a chain parses the whole project again, about 10 seconds on the sample shop. The worker kept dbt's parse from the build, and a model's SQL could have changed that file. It now keeps the parse of a step that runs no SQL, which only DuckDB has.
- `mb python-packages-lock` takes a stable release the day it comes out. It no longer waits a day before it locks a new version. It takes a pre-release only when a requirement names one or a package has no stable release, whatever `UV_PRERELEASE` says ([dependencies.md](https://github.com/enum-studio/metrics-book/blob/main/docs/decisions/dependencies.md)).
- When a live input of a metric is not shown to the reader, `data_freshness` says so with `live_input_withheld: true`, never which input or its date. The metric page, its dataset, lineage and the Page's freshness list say it in words. The Targets tab then compares a period that is over only once the metric has numbers from after it.
- In the core's own repository, `pnpm install` refuses a package version published with weaker trust than an earlier release of the same package. lefthook moves from 2.2.2 to 2.2.4 for this.
- A trend no longer opens as one or two points on an empty chart. Where the Page's period gives its step fewer than three points, such as "Last 7 days" by month, it opens on the finest step in its menu that gives three or more. The step you wrote stays in the menu. A trend with a `window`, `grain_switch: false` or `draw` keeps its step ([#1059](https://github.com/enum-studio/metrics-book/pull/1059)).

**Fixed**

- A key number on the home whose metric has no values says "No values available yet". It stayed blank.
- A Page whose every input is kept from the reader keeps its freshness mark, which says that a live input is not shown. The mark was missing.
- Dark mode: "Hide breakdowns" is written in the text colour and shows hover and press, and the phone's Settings page picker has the page's colour on a Page without an inset.
- Present and an exported file say "No data for these filters" when a filter left a block empty. They blamed the period. A map whose rows have no usable latitude and longitude says "No points to show".
- "Show all" is back on a list of metrics in Present.
- After Try again on a block the keyboard stays at that block, and the notice above the Page names the button the block has.
- One chart that crashes no longer replaces the whole Page with an error. Its block says "Not available right now" with a Try again button, and the other blocks, the filters and the tabs stay. Another filter value draws it again too. If the chart's code did not load, as in a tab left open over an upgrade, the button reloads the Page. An export of such a Page fails at once with `preview_script_failed` instead of leaving the chart out.
- A `custom` block no longer carries the mark for a hidden metric its script only lists, such as the last day with data. The drawing's own figures follow the filter, so the mark warned of nothing. A hidden metric in any other block is still marked, and `mb check` still asks for `ignores`.
- A wide pivot no longer makes the whole page scroll sideways. A pivot or statement that writes its numbers short keeps each full number as a hidden text for a screen reader, and those of the columns out of sight lay outside the card's own scroll box.
- `mb dev clean` no longer stops at an image without labels. On a Docker daemon that serves only tests, with its build cache over the cap, it removed nothing in 0.5.34 ([#1011](https://github.com/enum-studio/metrics-book/pull/1011)).
- A PDF, a PowerPoint file and the text of `get_page` keep the name, the status and the facts at the top of an entity's Page, and those on a printed statement, when the entity has no row in the Page's period. They were left out, while the screen showed them. The Page's other filters no longer take them off the top of a file either, as on screen. ([#1040](https://github.com/enum-studio/metrics-book/pull/1040))
- `mb dev clean` on a Docker daemon that serves only tests removes an image `mb build` or `mb dev up` made only by its label, `org.metrics-book.built-image`, which both now write. It went by the tag alone, so another tool's image tagged `<name>-api:<commit>` could go too. It also keeps a volume labelled `docker-stack-reaper.keep` when it removes the container that has it, and an image whose tag a newer build has taken.
- A saved target no longer publishes over a rollback that landed without being recorded, as when the worker died in between. The save waits for the next chain, as it does after any rollback.
- A key number on the home whose read failed says that it could not be read and why, with a Try again button that reads only that number. It used to stay empty, so nobody could tell a failure from a number still on its way ([#1014](https://github.com/enum-studio/metrics-book/issues/1014)).
- A block's picture is no longer cut off at the bottom when it is nearly as tall as the renderer's window, about 730 to 800 px on a phone.
- A metric that reads a dbt seed no longer says "Known data through" for that alone. A seed changes with a commit and is never behind, so it counts as a known input. The next catalog job after the upgrade corrects it.
- A list of metrics in a PDF, a PowerPoint or a picture says how much of it is shown, such as 3 of 13 metrics. It no longer draws a "Show all" button nobody can press.
- A drawing that asks for its height too late keeps standing. A tall one below the fold could be replaced by "Not available right now" as the reader scrolled to it.
- A page no longer names another page to a reader who may not open it. A `link` on a table, its splits or a column, on a map, on a custom block or on an HTML app is left out for them, as a tile's already was. The block and its numbers stay, and a table has the same rows for everyone.
- A `link` on a table column, and a `filter` on one of a table's splits, no longer stop the api from starting. `mb check` allowed both, and the api refused the page: the column since 0.5.34, the split since 0.5.32.
- `mb check` refuses a link on a table, a column or a map whose key carries a policy tag wherever the key is written, not only under `entity_keys` (`policy_tags.entity_key_tagged`). A key written without its model counts, and so does one that is worked out from a field with a tag. `value_order`, `value_names`, value descriptions, `narrow_by` and channel alerts read tags in the same way, so a dimension worked out from a field with a tag can be refused there too. A masked key opens no page from a table's row or a map's point, as from a column. A project that links by a tagged key uses a key without a tag, or removes the link.
- The agent evals no longer run Python that an agent puts in a dbt macro while the grader compiles its project. The grader locked DuckDB for that step, and dbt ran the Python beside it, where it could read the grader's files. Only scores were at risk: the grader has no network and no key. A project's own dbt runs do not change.
- Two security tests of the core pass again. Both had failed since 0.5.32 without anyone seeing it, because the tests had not followed a change. One proves which program sees a key or a database login during a restore, the other that each Postgres login reaches only its own database. So neither was proven for 0.5.32, 0.5.33 and 0.5.34. The login rules themselves are the same as in 0.5.31.

**Known limits**

- anfra can run out of memory when a project publishes several times within an hour or so. It keeps a data file open for more than an hour after its last query, and each publish adds one. On DuckDB a saved target starts a small publish of its own, so targets saved over an hour count too; saves within seconds of each other share one. In one test run with a small model and steady readers, eight publishes 75 seconds apart, anfra was killed for memory at the third and the sixth, and 177 of 4,539 reads failed. A run on 0.26.0 was killed at the same two, so the upgrade neither causes nor cures this. Leave an hour and a half between publishes where you can ([upgrade_0_28.md](https://github.com/enum-studio/metrics-book/blob/main/docs/decisions/anfra/upgrade_0_28.md)).
- `mb sizing show` and `mb sizing apply` count every container that runs beside the stack at that moment, a short test run too. Applied during one, it can give the stack far less memory than it had, and the smaller sizes stay until the next `apply`. Run it when no temporary container is up, or set `MB_STACK_MEMORY` and `MB_STACK_CPUS` first ([#1068](https://github.com/enum-studio/metrics-book/issues/1068)).
- `mb build` compares the files with the commit once, before the first image. Files ignored inside a git submodule are not compared.
- A Page can say that a figure does not follow the period when the filter is on another table's own date. `mb check` does not refuse such a Page.

## 0.5.34 (2026-12-22)

Project format 4. To upgrade: `mb upgrade 0.5.34`.

A mark on every figure the page's filters do not reach, sub pages that start folded in the sidebar,
and guides that export with their lists.

**To upgrade**

**Do not put `link` or `key` on a table column in 0.5.34.** `mb check` accepts them, but the api does
not start with them. Fixed in 0.5.35. A project without them is not affected.

1. Run `mb upgrade 0.5.34` in the project. It rewrites the topic files on pages and page tables.
   There is no database migration and `compose.yml` does not change.
2. Its `mb check` can refuse a Page that passed before, with `pages.filter_unreached` or
   `pages.rows_unreached`: the Page shows a number its own filters do not narrow. Move the metric, add
   the join, or write `ignores: {<metric>: [<filter>]}` on the block when it is meant to stay whole.
3. Commit the result and deploy.
4. An export of a guide is refused with `metric_values.not_offered` when its `areas` or `metrics` list
   holds metrics of one dataset with different dates. Give them one date in
   `semantic/metric_values.yml`.

**Added**

- **Do not use this one in 0.5.34: the api does not start with it. Fixed in 0.5.35.**
  A table's column can open a page, for a row that names something it is not itself, such as a
  contract and its customer: `{dimension: dim_customers.customer_name, link: customers/[customer],
  key: dim_customers.customer}`. The column shows the name and opens the page by `key`. The key
  follows the rules of a row's `link`, `entity_keys` included, and the page decides who may open it. A
  masked or missing key opens nothing. The key is a column of the CSV, as a row's key is
  ([#992](https://github.com/enum-studio/metrics-book/pull/992)).
- `mb check` refuses a Page that shows a number its own filters do not narrow. A metric that a dimension filter of the Page, an entity Page's parameter or the rows of a table, pivot or map do not reach showed the total of everything, and nothing said so. The refusal names the Page, the block, the metric and the filter (`pages.filter_unreached`, `pages.rows_unreached`). Before you upgrade a project with such a Page: move the metric, add the join, or write `ignores: {<metric>: [<filter>]}` on the block when it is meant to stay whole ([#994](https://github.com/enum-studio/metrics-book/pull/994)).
- A Page marks a figure that a filter, the entity, the period or its own rows do not reach. A small mark beside it gives the reason on hover, focus or tap, print and the exports write it under the block, and `get_page` says it too. `POST /api/v1/pages/{path}/read` names these figures in `unapplied` on its last line ([#994](https://github.com/enum-studio/metrics-book/pull/994)).

**Changed**

- A page's sub pages in the sidebar start folded under it. They show while the reader is on the page or one of its sub pages, and the arrow beside the page shows them without opening it ([#997](https://github.com/enum-studio/metrics-book/pull/997)).

**Fixed**

- The bars of a `bridge` share one scale on a wide window. A row with a longer amount drew a shorter bar ([#1003](https://github.com/enum-studio/metrics-book/pull/1003)).
- A guide's PDF no longer shows a folded "On this page" box, which nobody can open in a file ([#1003](https://github.com/enum-studio/metrics-book/pull/1003)).
- A guide whose `areas` or `metrics` list reads a dataset no other block of the Page reads exports to PDF and PowerPoint. The export failed. One is refused with `metric_values.not_offered` where the list holds metrics of one dataset with different dates in `semantic/metric_values.yml` ([#1001](https://github.com/enum-studio/metrics-book/pull/1001)).
- A `bridge` or `drivers` on a Page narrowed by a filter, or on an entity's Page, says "Page filters not applied" beside its period, on screen as in a file. It reads the whole metric, which nothing said ([#1001](https://github.com/enum-studio/metrics-book/pull/1001)).

## 0.5.33 (2026-12-22)

Project format 4. To upgrade: `mb upgrade 0.5.33`.

Numbers that open the page behind them, lists that open a customer whatever the key is called, a
freshness warning that stays until new rows arrive, and dbt runs that start faster.

**To upgrade**

1. Run `mb upgrade 0.5.33` in the project and commit the result. It rewrites `compose.yml` and the
   topic files on pages, page tables, page scripts and pipelines. There is no database migration.
2. Deploy, and recreate anfra if your deployment does not: `dc up -d anfra`. Its new health check is
   what restarts it sooner after it runs out of memory.
3. Add `sortable: true` to a drawn table whose readers use the Sort by control. Drawn tables no
   longer show it, nor a row count.
4. Check a script that draws a `trend` by month, quarter or year and names or places its comparison
   line from `Anfra.block.filters`. Read `range` and `comparison` from the metric in
   `Anfra.block.data` instead: such a trend compares with a year earlier, whatever the page compares
   with.
5. Only if you installed the sample shop: run `mb templates install ecommerce`.

**Added**

- A source can say it is frozen: `frozen: One-time copy of the old shop system.` in its `pipelines/<name>/pipeline.yml`. A Page then lists its inputs as "Frozen, through 4 Dec" and never counts them as behind, so a one-time copy no longer keeps the freshness warning on for good. `data_freshness` marks such an input with `frozen: true`. The quality score counts it as within its freshness target. `mb check` refuses the key without a reason (`pipelines.settings_invalid`). When a frozen source brings rows again, the load's log says so (`pipelines.frozen_source_loaded`). Do not use it for a source whose load is broken or waits for a login ([#985](https://github.com/enum-studio/metrics-book/issues/985)) ([#988](https://github.com/enum-studio/metrics-book/pull/988)).
- A tile's number can open a page: `link: retention/at-risk` on a `kpi_tiles` metric entry. A press on the number opens that page with the same group as the number, its `where` values, the page's filters on the same fields, the period and the comparison, and every other filter on the opened page cleared. While a reader has set a filter the opened page does not have, the number is no link. The metric's name still opens its definition. A tile with a breakdown keeps its link, folded and unfolded. Under the pointer and the keyboard the number turns into a link and says "Open" and the page's name; on a phone it wears a small chevron. `mb check` refuses a link that cannot keep to that group, with eight new codes from `pages.link_self` to `pages.link_needed_open`, and the api leaves the link out for a reader who may not open the page. No link in a file, a preview, print or Present ([#973](https://github.com/enum-studio/metrics-book/pull/973), [#989](https://github.com/enum-studio/metrics-book/pull/989)).
- A list can open an entity page when its key column has another name. Declare it in `semantic/metric_values.yml`, as `entity_keys: {fct_late_orders.customer_id: customer}`, and a table with those rows, or a map with those points, takes `link: customers/[customer]`. `mb check` asks for proof that it is the same key: the dimension shows its dbt column as it is stored, and the column has a dbt `relationships` test to the page's column (`entity_keys.untested`). A column with a policy tag is refused (`policy_tags.entity_key_tagged`). The page decides who may open it, as before ([#974](https://github.com/enum-studio/metrics-book/pull/974), [#990](https://github.com/enum-studio/metrics-book/pull/990), [#995](https://github.com/enum-studio/metrics-book/pull/995)).

**Changed**

- A drawn table (`draw`) shows no Sort by control and no row count around its drawing, which shows its own rows. `sortable: true` brings the control back for a script that listens with `mb.onData`, and a search still says how many rows match. A project that relied on the control adds `sortable: true` to that table ([#979](https://github.com/enum-studio/metrics-book/pull/979)).
- `mb.fit()` fits a drawing down to 24 pixels, not 160, so a single bar leaves no empty space below it ([#979](https://github.com/enum-studio/metrics-book/pull/979)).
- A table heads a dimension column with the dimension's `label:` from the semantic model, not the field's name in words ("Heard from", not "Market name"), on screen, in an export and in `get_page`. A column's own `label:` on the page still comes first, and a dimension with no label keeps the name in words. The CSV keeps names ([#978](https://github.com/enum-studio/metrics-book/pull/978)).
- dbt starts from the last build's parse. The worker keeps what the last passed build's dbt parsed and gives it to the next run of the same commit, so a run's dbt calls parse only what changed. On the example project such a parse took 5.9 s, not 16.5 s. The first run of a new commit, and of a new worker, parses the whole project, as before ([#987](https://github.com/enum-studio/metrics-book/pull/987)).
- The phone's top bar has the side navigation's colour, `surface`, and no longer the page's. Beside a light rail it goes from `page` to `surface`; with a dark rail it matches the menu it opens ([#984](https://github.com/enum-studio/metrics-book/pull/984)).
- With `components.page.inset: none`, Goals, the guides, the catalog and every other screen sit on the page colour, as dashboards and the home already did. In dark they no longer run together with the side navigation ([#984](https://github.com/enum-studio/metrics-book/pull/984)).
- Switching team in the sidebar opens that team's pages. The page you are reading stays open when it belongs to the team, is for every team or is a Metrics Book page. Otherwise the team's home opens, or its first page when it has no home. All teams keeps the open page, and Back returns to the page before ([#969](https://github.com/enum-studio/metrics-book/pull/969)).
- `mb agents eval --agent claude` runs Claude Opus 5.6 through Claude Code 2.1.354, the first release with that default. It ran Claude Opus 5.5 through 2.1.312, so earlier pass rates and costs are of the other model. The model needs 30-day data retention: a key under zero data retention gets a 400 error, unless Anthropic has cleared its organization or its workspace keeps data for 30 days ([#998](https://github.com/enum-studio/metrics-book/pull/998)).

**Fixed**

- The Targets tab no longer compares a part of a month with its whole target. When a load stopped on 28 December, December's Variance reads "Through 28 Dec" until the load is past the month. It did not check this for a metric that reads a dbt seed. A frozen copy no longer holds back the last month of a finished year ([#993](https://github.com/enum-studio/metrics-book/issues/993)) ([#999](https://github.com/enum-studio/metrics-book/pull/999)).
- "What moved net sales" on the sample shop's Management overview compares with the period the page compares with. It showed the same month last year under the name "Previous period" while the tiles above it compared with the month before. The walk, and the one from gross to net sales on Profit, now read the same totals as the tiles. A project that installed the sample shop runs `mb templates install ecommerce` ([#991](https://github.com/enum-studio/metrics-book/pull/991)).
- A script that draws `kpi_tiles` stands in a card and keeps its height while it loads, as one that draws a `trend` does ([#991](https://github.com/enum-studio/metrics-book/pull/991)).
- A script that draws a `trend` can say what it compares with. Each metric in `Anfra.block.data` now holds `grain`, `range` and `comparison`: the compared range's `start` and `end`, and its `name`, "Last year" or "Previous period". A trend by month compares with a year earlier whatever the page's comparison is, so a script that named or placed its comparison line from `Anfra.block.filters` was wrong while the page compared with the prior period. `mb.contract` is 1.6 ([#991](https://github.com/enum-studio/metrics-book/pull/991)).
- A guide's figures export as the reader sees them. A `bridge` or `drivers` block made every PDF and PowerPoint of its Page fail, and an `equation` with a term in another dataset read "Not visible to you". Each term's dataset is now read where the person may query it, the figures keep their full 90 days, and the file names that period. `equation`, `bridge`, `drivers` and `metric_card` can also be downloaded as a picture. A guide's words and lists still cannot ([#982](https://github.com/enum-studio/metrics-book/pull/982)).
- A Page keeps its freshness warning until new rows arrive. After a deploy of a new commit, between a chain's publish and its catalog job, after a `records_refresh` or after a rollback, the Page showed no freshness icon at all, so old data looked fine. A deploy now keeps every load date, and a newer publish keeps the last recorded dates until the catalog catches up. When no load date is on record, the Page shows the warning icon with "Load time unknown" and lists each input as "No load record". The same holds for `data_freshness` in `get_metric`, `get_dataset` and lineage: it lists the inputs with a null `loaded_at`, where it was left out before. A load of 0 rows still does not count as new data, and a load does not count for a model that a chain with a selection skipped, since the Page still shows its old rows ([#986](https://github.com/enum-studio/metrics-book/pull/986)).
- When a large export runs anfra out of memory, exports and new questions work again in about 30 seconds in our test, not the 65 to 86 seconds measured before. The next large export can still do the same, and questions that need anfra fail while it restarts. A busy anfra that is slow to answer its health check still gets about a minute before it is restarted ([#962](https://github.com/enum-studio/metrics-book/issues/962)) ([#983](https://github.com/enum-studio/metrics-book/pull/983)).
- A rollback the warehouse refused before its switch ends as `rollback_failed`. It said the switch may have landed, which it could not have ([#970](https://github.com/enum-studio/metrics-book/pull/970)).
- A build on a project with a raw lake measures the lakes only when the weekly copy of the raw lake is due. It measured them on every build, and a disk error in that count failed a build that wanted no copy. A count that fails is now a failed copy, which `mb ops doctor` reports, and the build goes on ([#971](https://github.com/enum-studio/metrics-book/pull/971)).

## 0.5.32 (2026-12-22)

Project format 4. To upgrade: `mb upgrade 0.5.32`.

A saved target served in about two minutes on DuckDB, tables that narrow the page or sit behind a
button, key numbers per team, Postgres memory that follows the host, and a build that says when it
ran out of memory.

**Added**

- On a `duckdb` stack, saving a record with `publish: true`, such as a target or a budget, starts a
  `records_refresh` run soon after the save, at most one every 20 seconds. It loads that record
  type, builds the models that read it and serves them, so a saved target is in `plan_<metric>`
  about two minutes later, not at the next chain. It is not a chain: it counts against no manual
  limit and checks no alert, and syncs follow its publish like any other. While a chain waits or
  works, the chain serves the save. On another warehouse the next chain serves it, as before ([#931](https://github.com/enum-studio/metrics-book/pull/931)).
- A press on a table row's name narrows the whole Page, through the filter bar. Give the table `filter:` with the name of a page filter on its rows (also in an entry of a list of `rows`): a press sets that filter to the row's value, a second press takes it off, the chip shows it and Back undoes it. A row with no value or a masked value has no button, and a drawn table does not offer it yet. `mb check` refuses a filter the Page does not list (`pages.click_filter_unknown`), one on another dimension (`pages.click_filter_dimension`) and one beside `link` (`pages.click_filter_with_link`) ([#960](https://github.com/enum-studio/metrics-book/pull/960)).
- `screen: collapsed` on a table keeps it behind a View table button on screen, closed until pressed. Print, the PDF, PowerPoint, Present and the PNG show it in full, and `get_page` and Markdown list it in full. The default is `screen: open` ([#955](https://github.com/enum-studio/metrics-book/pull/955)).
- `amounts: short` on a `profit_and_loss` block writes its amounts in millions with two decimals and in thousands with one, such as AED 13.58M and AED 56.7K (English K, M and B; another language its own short form, or whole units where it has none). Below a thousand stays whole and the exact amount is the cell's title. The CSV and `get_page` keep exact amounts ([#937](https://github.com/enum-studio/metrics-book/pull/937)).
- `kpi_tiles` take `period: false`, as a table and a `custom` block do: each figure and breakdown reads every date, so tiles above a list of how things stand now agree with it. A snapshot metric reads its latest loaded day, and a count or amount equals the Total row of a `period: false` table of the same metric. The tiles say "Latest" and show no change, on the screen, in `get_page`, `mb pages plan` and every export; the page's other filters still narrow them. `mb check` refuses `sparkline` beside it (`pages.tiles_period`) ([#949](https://github.com/enum-studio/metrics-book/pull/949)).
- Each team can have its own key numbers in `shell.yml`, beside the project's: `home: {teams: [{team: partnerships, metrics: [...]}]}`, as `dataset.metric` names in the order they show, at most 8. They lead the home of whoever picks the team in the sidebar, or with no team picked of a person whose first team it is, under a heading that names the team, and the home changes the moment the team is switched. A person's own pins lead before them, and a team home an admin curated with metrics leads before them too; `home.metrics` stays for a reader in no team and a team with no list. A reader sees only the numbers they may see, and only for teams whose group they see. `mb check` refuses a team no group's `teams:` names (`shell.home_team_unknown`, with a close team name or how to declare it), a team listed twice (`shell.home_team_repeated`), and an unknown or repeated metric or more than 8 at the team's path, as for `home.metrics`. The api's `/api/v1/shell` gives the lists as `home_teams`, each with `member` ([#954](https://github.com/enum-studio/metrics-book/pull/954)).
- An admin viewing as someone else can read that person's pages and goals. The view refused every page's data and the goals screen, so a page showed its frame and no blocks. A page's definition, its read and the goals now pass, each query still decided by Cerbos as the person viewed and audited with both people. A page's export, its stored preview and the count of a page read ahead stay refused, and none of them answers once the view ends ([#941](https://github.com/enum-studio/metrics-book/pull/941)).
- A build step the kernel kills for memory now fails with `step.out_of_memory` and says so: the memory limit jobs runs under, how much the step used, DuckDB's own limit, and the `mb sizing set MB_JOBS_MEMORY` value that would fit. Where that value is past the host's budget, it says to raise `MB_STACK_MEMORY` instead. The worker stays up and takes the next run, because a step now asks the kernel to take it first. A step the host's out-of-memory killer takes while jobs stays under its own limit fails with `step.host_out_of_memory` instead, which says the VM ran out of memory and suggests no larger `MB_JOBS_MEMORY` ([#964](https://github.com/enum-studio/metrics-book/pull/964)).
- A drawn table can list metrics of any dataset under `metrics:`, not only its own, so its script
  can show their governed names and open their definitions. They are told by name and meaning only:
  the table's rows never join them, and they count as no read of their dataset for an export's scope
  or a preview's access. A reader who may not open a listed metric's dataset is not told of it, and
  the drawing shows the plain text. `mb check` still refuses a metric the dataset does not have, and
  a table that lists metrics must name its own dataset ([#933](https://github.com/enum-studio/metrics-book/pull/933), [#934](https://github.com/enum-studio/metrics-book/pull/934)).
- `sortable: false` on a drawn table takes away its Sort by control, for rows in one meaningful
  order ([#933](https://github.com/enum-studio/metrics-book/pull/933)).

**Changed**

- Postgres's memory now follows the host. On a `postgres` warehouse, where every build runs in Postgres, `mb sizing` gives it the build's share: jobs and anfra get an eighth each and Postgres the rest, where it kept 1 GiB on any host. On other warehouses it gets a sixteenth of the budget, from 1 to 16 GiB, out of jobs' share; anfra keeps its limit. `mb sizing` reads the warehouse from the project's `stack.yml`, so run `mb sizing apply` in the project's checkout. Postgres's `shared_buffers`, `effective_cache_size`, `maintenance_work_mem`, `work_mem` and `/dev/shm` follow its limit, so they change on every host once it is sized, the smallest included: there `shared_buffers` goes from 128 MB to 256 MB, while `work_mem` stays at 4 MB. `MB_POSTGRES_MEMORY` pins it. An 8 GiB host keeps its old memory limits ([#959](https://github.com/enum-studio/metrics-book/pull/959)).
- A drawn table has one sort control, not two: the headings of its Total row no longer sort, and a
  metric with no total reads a dash there ([#933](https://github.com/enum-studio/metrics-book/pull/933)).
- An empty cell of a table, a pivot and a statement reads – (an en dash), not the words "No value", which a screen reader still says. The first column's row name, a masked value and the CSV, Markdown and `get_page` are as before ([#953](https://github.com/enum-studio/metrics-book/pull/953)).
- A drawn block opens a page with `mb.open` only on the reader's own press in that drawing, once they have arrived: a script that calls it as it loads no longer opens the next page with the click that brought the reader there, and one press opens one page, as a choice or a metric's card does ([#948](https://github.com/enum-studio/metrics-book/pull/948)).
- A page shows a hidden metric's short name on its tiles, charts and table headings, with the full name on hover, as it does for a listed metric. A metric the reader may not see stays as plain as before ([#944](https://github.com/enum-studio/metrics-book/pull/944)).
- A row with too few data points for a comparison shows its name, its number, the ring and the
  words Not compared, not an empty rail that read as a missing chart ([#926](https://github.com/enum-studio/metrics-book/pull/926)).

**Fixed**

- A page of one entity, such as one partner, opened on a key like `d0f1cd02-dfdc-5457-ae6f-0bba2ded9b50` compiled every dated query again on every read, 1 to 2 s on a page of 20 queries. The api refused to keep SQL whose filter value had a digit beside a letter, a rule meant for date fields, where anfra can read `2hours` as a time. A value filtered on a dimension its model declares `type: 'text'` is now held across days, since a text field compares it as text. `mb pages plan` shows those queries as `every_day`. The catalog lists the text dimensions (`text_fields`), so run `mb build` and deploy to get it. A dimension that declares no type, or another, is judged as before, and the value is still part of the key, so one key's SQL never stands for another's ([#956](https://github.com/enum-studio/metrics-book/pull/956)).
- An entity page opened for a key that no row has answers "Page not found", as a missing page does, instead of an empty page with the key as its title. Its tabs, `get_page` and `mb page export --parameter` answer the same. A key the reader may not see, through a row rule, a policy tag or a dataset they may not query, gets the same answer. An entity with nothing in the period still opens ([#950](https://github.com/enum-studio/metrics-book/pull/950)).
- A publish or a rollback that fails while it copies the marts, before the warehouse switches, clears its publish intent. It stayed pending until a later publish passed, and until then every data read was masked by the tags of both runs and every page read went to the warehouse. A failure whose outcome is unknown, such as a BigQuery switch that stops part way, still leaves the intent pending ([#938](https://github.com/enum-studio/metrics-book/pull/938)).
- A table whose rows open as a whole no longer scrolls 15 px sideways when it scrolls down. A matrix row's click area was sized to the frame including the room of its vertical scrollbar; it now spans only what the frame shows ([#968](https://github.com/enum-studio/metrics-book/pull/968)).
- A benchmark's load names the record types it loads. It named none, loaded an empty source and
  DuckDB refused it ([#935](https://github.com/enum-studio/metrics-book/pull/935)).
- The raw lake's load picks dlt's JSON library before it imports dlt, as every other module of the core
  does. 0.5.31 imported dlt there first. dlt still used simplejson, because the guard was already
  loaded through another import ([#947](https://github.com/enum-studio/metrics-book/pull/947)).
- `mb check` refuses a table whose `rows` name a dimension marked `hidden: true`
  (`pages.hidden_dimension`), naming the page, the block and the field. A page reads no hidden
  dimension, so such a table showed "Part of this page can't be shown" to every reader. Remove
  `hidden: true` from the dimension or name another one in `rows`. The refusal on the page now says
  the row dimension may be hidden ([#943](https://github.com/enum-studio/metrics-book/pull/943)).
- A report preview of the sign-in page no longer fails as not settled on a busy host: it waits for
  the page's fonts in a way the page's script policy allows ([#942](https://github.com/enum-studio/metrics-book/pull/942)).
- App backups leave out `record_publish_change`, which says which saved records the served marts
  hold. Backups leave the marts out, so restored counts would describe another warehouse. After a
  restore the table starts empty, and the next chain serves every save from before it
  ([#957](https://github.com/enum-studio/metrics-book/pull/957)).
- `mb check` asks the warehouse traits which warehouse keeps a raw lake, instead of naming
  `duckdb` outside the warehouse code. `warehouse_traits.yml` gives `duckdb` a `local_file` trait.
  The check refuses and allows the same projects as before ([#966](https://github.com/enum-studio/metrics-book/pull/966)).
- For the core's own development, the agent eval grader runs every dbt harness of its file phase sealed: DuckDB starts with external access off and its configuration locked, so a check misclassified into that phase could not rewrite another check's private copy of the project, which the phase's snapshot of the graded tree does not see. `MB_DBT_SEALED=1` seals every dbt harness of a process ([#940](https://github.com/enum-studio/metrics-book/pull/940)).

**After you upgrade**

- Run `mb upgrade 0.5.32` and commit the result. It rewrites `compose.yml` and the topic files on
  records, pages, page tables and host setup. The api applies its migration when it starts.
- On the server, in the project's checkout, run `mb sizing apply` again and recreate `jobs`, `anfra`
  and `postgres` with `dc up -d jobs anfra postgres`, so Postgres gets the memory and settings of
  the new sizing.
- Run `mb build` and deploy, so the catalog lists the text dimensions and entity pages keep their
  compiled SQL.
- A project that installed the sample shop gets the new wording of `records/budget.yml` and the
  records source's description with `mb templates install ecommerce`.

## 0.5.31 (2026-12-22)

Project format 4. To upgrade: `mb upgrade 0.5.31`.

A raw lake of small tables now asks for the room its copy takes, and the security tests that were
red at 0.5.30 pass.

**Fixed**

- A copy of a raw lake asks for room for the rows DuckLake keeps in its catalog. DuckLake keeps a
  small table's rows in the catalog, not in a data file, so a lake of small tables asked for no
  room at all. The room now adds what the catalog takes
  ([#929](https://github.com/enum-studio/metrics-book/pull/929)).
- For the core's own development, the chain test's disk floor case passes on any host and checks
  that the floor is what stopped the copy ([#927](https://github.com/enum-studio/metrics-book/pull/927), [#930](https://github.com/enum-studio/metrics-book/pull/930)), and the production
  preview test counts the sample shop's 23 pages ([#928](https://github.com/enum-studio/metrics-book/pull/928)).

**After you upgrade**

- Run `mb upgrade 0.5.31` and commit the result. Nothing else is required.

## 0.5.30 (2026-12-22)

Project format 4. To upgrade: `mb upgrade 0.5.30`.

Large amounts in tables shown short, a picture or CSV of any block, drawings that know their metrics and open what they mean, drawn tables that keep their table's controls and say what each column is, statement pages without empty sections, raw data in a DuckLake of its own, and a sample shop with redrawn pages and a street map of where it sells.

**Added**

- A saved target is in the plan about two minutes after saving, on a DuckDB stack, instead of at the next chain. A save of a `publish: true` record wakes the worker, which loads that type alone, builds the models that read it and serves them, as a small run named `records_refresh`; it counts toward no daily run limit and checks no alert rule. While a chain waits or works, the chain serves the save; while a rollback is served, or after a deploy until its chain, the next chain does. The Targets tab watches for the new plan for a minute after a save. On another warehouse the next chain serves a save, as before.
- A drawn table can list the metrics its rows are, as `metrics: [sales.net_sales]` (`dataset.metric` of the dataset it names, at most 30), so its script is told of them as a `custom` block is: `mb.metric`, `mb.meaning`, `mb.format`, `mb.change`, `mb.metricName` and `mb.rows` work for them, with the same access as the table's own columns. A table without `draw` or without `dataset` takes none (`pages.table_metrics_need_draw`, `pages.table_metrics_need_dataset`).
- A drawn table's columns can say what they are to the script with `role`: `metric` (the row's governed metric name), `own`, `low` and `high` (the range the row is compared with), `healthy_low` and `healthy_high` (limits the metric itself calls healthy), `group` and `count` (who it is compared with, and how many), and `small` (true where the row rests on too few data points to be compared: the data sets the limit, the script reads the flag and writes no limit of its own) and `small_reason` (why, in a few words, as the data words it). The script reads `data.roles[role]` instead of a column's name; `mb check` refuses a role on a table with no `draw`, one role on two columns and half a pair (`pages.column_role_needs_draw`, `pages.column_role_repeated`, `pages.column_role_pair`).
- A drawn table gives each row's change ready, as `data.changes[row][metric column]` with the fields `mb.change` gives (`change`, `text`, `arrow`, `tone`, `flat`), so a drawing never judges a cell itself. It names the columns whose values came masked in `data.masked`, and a drawing's own query says `masked: true` on a column it got masked.
- A drawing can make any metric's name open what it means, as every name in the app does: `mb.metricName(element, name)`. Pointing at the name, or the keyboard's focus, shows the governed name and first sentence under it, on a phone too. A press, a tap or Enter opens a card the page draws, outside any button the name sits in, with "Open the metric page" where the project serves the page or names a link for it, and the focus in it; Escape or a press outside closes it and gives the focus back. The card opens only on the reader's own press in that drawing and never over a dialog of the page's own. `await mb.rows(name, groups, days)` opens the rows behind a number on the reader's press, for a number the page can name exactly: the page's own period, or the `days` (`{from, to}`) the script gives; any other answers false. In a table's headings the name and the sort are two controls: a press on the words opens what they mean, a press on the arrow beside them sorts. The design kit is 0.8.0: it draws the name (`mb-metric-name`) so a drawing writes no style, and its budget is 14 KB minified. Run `mb fmt` to bring a report's kit block level.
- Every drawn block, whatever its kind, can read what the semantic layer already says of the metrics it uses, with no new line in the page file and no request: `await mb.metric(name)` answers the governed name, short name, first sentence, format, unit, rollup, direction and whether groups add up, in the words a table column reads. A tile, trend, pivot, map, notice, table, equation or metric card has its own metrics, and a `custom` block names its own in a new `metrics: [sales.net_sales, ...]` key (at most 30, each once and each from a dataset the block lists, checked by `mb check` with the nearest name); a block that names none is told of none. They come with the page's own read, for the screen, a PDF, a PowerPoint and a stored preview alike, and a metric the reader may not see, or that a policy tag withholds, is not described: a name for it answers `undefined` (a block that lists a dataset the reader may not open is not shown to them, as before). `mb.change` is one message per call, for a handful of figures. A bare name two datasets share is an error asking for `dataset.metric`. `mb.format` and `mb.meaning` then work in every drawn block, and the new `await mb.change(name, value, base)` writes a change as the table does (a share of the comparison, points for a rate) and says better, worse or neither from the metric's direction.
- The drawing contract is 1.5, as `mb blocks list --json` states, and it only grows: a script written for an earlier one draws as before.
- A table drawn by a script (`draw:`) can keep everything its table has. When the script listens with the new `mb.onData(draw)`, the table's switches, a sort control, search, change columns, the Total row, the row count, open rows and notes stand around the drawing, and the script draws only the marks. A script written before this does not listen, and keeps what it had: the same rows in the same order, and none of these controls, on the screen and in a PDF, a PowerPoint or a preview. The download menu, the page's `hint` and the large view are new around every drawn table. A script that listens reads every row the table lists, in its order, with the reader's choices. `mb.choose` makes one of the table's choices for each click in the drawing, or for each key once the reader moved into it with Tab, `mb.fit` sizes the drawing to its rows, so a short one leaves no empty space (as `height` does on a `custom` block), and `mb.onData` draws a new answer, choice or filter in place, without reloading; until it is read the last drawing stays, dimmed. An answer the script fails to draw shows an error instead of the older marks. What the table says of open rows' parts, that they overlap or do not add up, stands beside the drawing, with one line for all that overlap. `mb check` no longer refuses `draw` on a table with several `rows`, a `change` or a `breakdown`. A column the reader may not see is named beside the drawing. Each column of a drawn table now says what it is: its `heading` and `full_name`, and for a metric its `format`, `unit`, `rollup`, `direction` and `adds_up` (true for a count or amount whose groups add up, false for a rate, share or average), and a script that listens gets its rows in the order the table shows them, the reader's sort included. `mb.format(value, name)` writes a number in full and `mb.meaning(name)` gives a name's governed sentence. `mb blocks list --json` states the contract under each block's `drawing`.
- A block's Download icon opens a menu with **Download image** and **Download CSV**.
  The image is a PNG of the block as you see it: in your theme, at the block's own
  width on your screen with an even margin around it, twice as sharp, and without
  the controls only a screen can press. A header above the block carries what a
  reader needs to read it alone: the block's title (or its section's), the filters as
  the filter chips say them, and the period with its comparison. It is drawn on the
  server as you, as a PDF is, so a masked value stays masked in the picture.
  It shows the block as you have it: the metric you chose, the chart or the table, a
  table's sort, search and page, open breakdowns and closed groups. A table, pivot or
  statement with more columns than fit is drawn as wide as its columns. A block without
  numbers, such as a drawing without `mb.csv`, offers the image alone. A guide's blocks,
  such as `equation` and `bridge`, have no picture.
- The api takes `format: png` with `block`, `width` (160 to 2000),
  `theme` and an optional `window_width` (320 to 4000), the window the block is laid
  out in. How a reader has the block goes in `filters`, such as `trend.0.1.metric` or
  `table.0.2.sort`; one the block does not offer is `pages.choice_not_offered`. It refuses a missing or misplaced one with `pages.export_block_needed`,
  `pages.export_block_unused`, `pages.export_block_unknown`,
  `pages.export_block_left_out`, `pages.export_width_needed`,
  `pages.export_width_unused`, `pages.export_width_invalid` or
  `pages.export_theme_needed`. One person may have 3 downloads queued or running
  at once; a fourth is refused with `pages.export_too_many` until one finishes.
  A picture too large to draw fails as `too_large` and says what to do.
- The Download icon is on every block: tiles, trends, waterfalls, statements, alerts,
  records and a guide's figures, as well as tables, pivots and maps. A drawn block
  (`draw:` or `custom`) gets it too, from the numbers the host already holds.
  Present shows no icon on any block.
- `mb.csv(rows)` gives a drawn block that icon where the host holds no rows of its
  own: an array of rows, the first the headings, up to a million cells and 50
  million characters.
- A `map` with `places` can show what each point is made of: `mix: {by: products.category, label: Buys more of}`
  colours each city by the category it buys more of than the others, and an open city shows every
  category's difference. `mb check` refuses a first metric that does not add up with `pages.map_mix`.
- A `map` with `places` can say how much each point rests on: `count: {metric: number_of_orders, label: orders, at_least: 30}`
  shows the count beside every point, and a point with fewer reads "Too few to compare" instead of a rate,
  an average or a mix. The metric is one of the map's own, or `mb check` refuses with `pages.map_count`.
- The sample shop has a page `Where we sell`: a street map of its cities by net sales and average
  order value, with what each city buys more of and its number of orders.
- On the `duckdb` warehouse a pipeline can keep its raw tables in a DuckLake of its own beside
  the build file: `store: lake` in its `pipeline.yml`, and `database: raw_lake` in its dbt source.
  Choose it for a source that lands whole documents as JSON, or for large tables that change a
  little each load. The build file never gives back the room of replaced rows, and the lake does.
  `lake_raw_copy` copies the lake into a new one once a week before that day's dbt build, so a
  deleted row is off the disk after at most two weeks. The copy needs free disk of the lake's own
  size, and leaves the build after it the room it may need. `mb ops doctor` fails `raw_lake_copy`
  when the last copy failed or is over 8 days old. A project that does not opt in works as before.
  An older core refuses `store`, so nothing loads after going back to one; the lake stays, and
  loads go on from their place once you go forward again. New refusals: `pipelines.store_moved`,
  for a package whose tables are already in the other store, `pipelines.source_database`, for a
  source that names the wrong database, and `lake.catalog_missing`, for a lake whose catalog file
  is gone: nothing is deleted and no source is read again.

**What changes without a choice**

- A table or pivot column of amounts or counts that reaches 10,000 is short, `AED 9.03M`
  where it was `AED 9,025,535`, so its rows are easier to compare. Rates, durations and
  averages stand in full. The full number shows on hover, in View large and in Present,
  and the CSV, PDF, PowerPoint and Markdown keep it. A table drawn by a script keeps full numbers, in
  the drawing and in the Total row beside it.

**Changed**

- `mb page export` answers a refusal of the api with the api's own code, such as
  `pages.export_too_many`, instead of a general one.
- The line of filters under a PowerPoint slide's title writes dates as the filter bar
  does, such as `1 – 24 Nov 2026`.
- A project that sets `exports` explicitly in `shell.yml` or on a page gets no
  picture until it adds `png` to the list. The default list now holds `png`.
- A block or page with `csv: false` keeps Download image; the menu then offers the
  image alone.
- A page with a `statement` block shows only the sections that have something. The others take
  no room, the numbers have no gap, and one line at the end names them: "Nothing in this
  period: Day passes, Lane hire". A section that failed, that the reader may not see, or that
  is empty while a filter other than the dates is set stays with its message, and so does a
  table that reads all dates. Other pages keep every section.
- The PDF of such a page leaves out every section with nothing to print, now also one whose
  `trend`, `pivot`, `map` or `profit_and_loss` has no data. It prints an empty table that has a
  column withheld from the reader.
- A map without points says when its heat layer has places and is not shown.
- A table on such a page shows 0 where a count is missing beside another count in its row.
  Amounts, rates, balances and rows with no count still say "No value". The CSV, Markdown and
  `get_page` keep what the query returned. A script that does not listen gets its rows and
  totals unchanged, and now always gets the metrics' tags in `data.tags`.
- A street map without a `category` shades its points by the metric, darker for more, and draws a larger
  dot for a larger amount. Two to four choices of metric stand as buttons on the map, or as a menu where
  the buttons would be cut. A click on the choice that is on opens what it means. A point that is a whole city opens as far out as a
  city reads, and no point opens closer than the streets the map holds.
- The plain map, drawn without stored streets, has smaller points with the highest named, hairline
  borders and land in its right proportions. A rate's points are all one size, coloured by the rate.
- The sample shop's cities differ: each has a category it buys more of and a basket size of its own, so
  splits by city move. The city is drawn last, so every other column of every sample table is unchanged.
- A point without a value on a street map is grey, where it was the accent colour.
- A street map writes amounts of 10,000 and up short on the map, such as €731.3K, and whole in the list.
- On a phone, a street map keeps the land in view smaller as its list rises, so the list holds every place the map showed, not only those above the list. The types stand at the head of the risen list, so the map keeps the room between its choices and the list. An opened place stands clear of the choices over the map.
- Back from an opened point, a street map returns to where it stood, so the list shows every place it did
  before. A map the reader moved in between stays.
- An entity page that only a `map` links to takes its name from the map's `label`, where it showed the key.
- The list beside a street map leaves out the empty picture of a place with neither a photo nor a type.
- The sample shop's `Delivery map` page is now `Deliveries`, a table of cities, worst first.
- The sample shop's pages are redrawn. Retention's cohorts are a heat table with a switch from buyers
  to sales. The overview and Profit walk from one figure to the next: what moved net sales, and gross
  to net sales. Plans are bars with a plan tick. Split tables are one table with a row switch on the
  funnel, acquisition, merchandising and products pages, and Profit by market is one table. The
  delivery map gains clusters, last year beside this year, a country colour and a Delivery filter.
  43 long metric names have a short name for tiles, chips and column heads.
- For the core's own development, `stack/dev/test-vm.sh plan` lists the tests a branch needs, and
  `proof --tests` runs them with the security tests of their areas.

**Fixed**

- A guide page whose `bridge` or `drivers` block shows a metric with a short name gets its
  picture again. The picture was refused as reading an undeclared dataset, because it did not
  expect the short name in the answer.
- An export waits for a drawing that starts again because a later answer reached it, where it could hold an empty frame.
- An export waits for a drawing whose code is still loading. A page with little else on it could fail with `preview_block_not_drawn`.

**After you upgrade**

- Run `mb upgrade 0.5.30` and commit the result. It rewrites the topic files in
  `.metrics_book/agents/` for pages, tables, maps and drawn blocks with the new calls.
  Nothing else is required.
- Tables and pivots show large amounts and counts short with no change to a page. The
  full number stays on hover, in View large, in Present and in every download.
- A project that lists `exports` in `shell.yml` or on a page adds `png` to get Download image.
- A report that carries the design kit's block runs `mb fmt` to bring it level with kit 0.8.0.
- A drawn table keeps what it had until its script calls `mb.onData(draw)`. To give it the
  table's switches, sort, search, Total row and row count, call it and draw from the rows it
  hands over. A `custom` block, or a drawn table, that wants `mb.metric` lists its metrics
  under `metrics:`.
- A pipeline that keeps its raw data in the lake (`store: lake`) cannot go back to an older core,
  which refuses `store`; the lake stays, and loads go on once the project is on 0.5.30 again.
- If the project runs the sample, run `mb templates install ecommerce`. It updates the template
  files you have not edited: its pages, the new `Where we sell` page and its city page, the drawings
  `blocks/bullet.js` and `blocks/net_sales_walk.js`, `pipelines/sample_ecommerce/cities.py`, the
  datasets, `semantic/metric_values.yml` and `shell.yml`, and their digests in
  `templates.lock.yml`. Where you edited one, make the same change by hand. An open demo must hold
  them unedited. After the next chain every number split by city moves; totals do not.

## 0.5.29 (2026-12-21)

Project format 4. To upgrade: `mb upgrade 0.5.29`.

Short agent files that point to topic files, blocks of one height in a row, tile titles that fit one line, dates and months that read as dates, and a sample shop whose past holds from one day to the next.

**Added**

- The agent files are split into a short main file and topic files, so an agent
  reads the rules that always apply first and the detail only when its task needs it.
  `mb init` and `mb upgrade` write the topic files to `.metrics_book/agents/`, one
  for each topic (pages, tables, drawn blocks, pipelines, the connector, access and
  more), and the block in `AGENTS.md` is a list of the rules that always apply
  (secrets, personal data, access, what needs a person's approval, files mb writes)
  with a table that says when to read each file.

**Changed**

- A table's change column now has its heading over its values, aligned the same way, and
  reads only the comparison ("vs last year" or "vs prior period"), as it stands beside
  its own metric. A screen reader and a hover still hear the whole name, as do the CSV,
  a phone's cards and the PDF.
- Dates in a table or pivot read as dates, "7 Sept 2026", where they were the stored
  "2026-09-07". A table's rows and a pivot's rows and columns that stand for months read
  "Jan 2026". Queries, filters, links, addresses, sort
  order and the CSV keep the stored value.
- `mb init` writes a project's own part of `AGENTS.md` above the managed block, because
  Codex reads only the first 32 KiB of the combined agent files and cuts the rest.
- A release is tagged only after a green run of the release checks on the same commit.

**What changes without a choice**

- Blocks side by side on a page now show cards of one height, and a drawing grows with its card.
- A `kpi_tiles` `title` is at most 32 characters, a few words on one line, and the heading is
  padded inside the joined tile frame. Earlier tags allowed 60. `mb check` and `mb build`
  refuse a longer one and say how to fix it: shorten the title and put the rest in the
  block's `hint`.
- A full-width row of joined tiles has round corners all the way round.
- The sample shop's tile names show plainly, without a dotted underline: its look sets
  `label: plain` under `components.kpi_tiles`.

**Fixed**

- The sample shop's past days now hold from one run day to the next. A sample day's rows depend only on the seed, the scale and that date, and its patterns sit at calendar dates, so the history still reaches yesterday while closed days stay put. Totals by event date (orders placed, refunds paid, spend, sessions, stock) are equal on every day two runs both cover; refunds count only orders inside the window, so in its first 120 days they lack those of orders that have left it, and a customer whose first order has left the window counts as new at their next order, so new-customer counts move in those days too. "Closed" means order-date totals stop changing 120 days after the order: an order on 1 March refunded on 20 April changes 1 March's net sales on 20 April, and from 29 June on they never change again. Seasonal patterns repeat every year: footwear size returns double from 1 July for 60 days, the best seller is out of stock for 21 days from 10 September, and paid social's share of paid spend climbs from 25% to 50% from 1 June until January. Footwear prices rise 8% on 1 March 2025 and Meta's tracking change comes on 1 November 2025, once each. The store opened before the window, so the launch ramp is gone. Ids now come from the day: an order is `ord_` and its number, the day as `yyyymmdd` and its number that day, such as `ord_202611030057`; the four staff accounts that place test orders are `cus_000001` to `cus_000004`. Tables, columns, keys and types are unchanged. `scale` is now at most 10, since an order's number holds 9,999 orders a day.
- An order's number in a table reads as it is stored, `ord_202310260001`, where it read `Ord 202310260001`: a dimension over the key's column now counts as the key.

**After you upgrade**

- Run `mb upgrade 0.5.29` and commit the result. It writes the shorter block and the
  files in `.metrics_book/agents/`. Nothing else is required. `mb upgrade` replaces only
  what lies between the block's markers and keeps every other line of `AGENTS.md`
  as it is, so a project's own rules stay where they are. A project whose own section
  sits below the block can move it above `<!-- metrics-book:begin -->`: Codex reads only
  the first 32 KiB of the combined agent files, and a long section below the block
  is the part it cuts.
- A page with a `kpi_tiles` `title` over 32 characters is refused. Shorten it to a few words
  and move the rest to the block's `hint`.
- A project that took the sample shop's look keeps `label: dotted`, so it no longer matches
  the look, and an open demo's `anonymous_access` check refuses it
  (`anonymous_not_sample_project`), as does rerunning `mb templates look ecommerce`. Set
  `label: plain` under `components.kpi_tiles` in the `brand` of `stack.yml`, or run
  `mb brand reset` and then `mb templates look ecommerce`. The refusal names this fix.
- If the project runs the sample, run `mb templates install ecommerce`. It updates the template files you have not edited, the sample's `pipelines/sample_ecommerce/` files and its README among them, and their digests in `templates.lock.yml`. Where you edited one, make the same change by hand. An open demo must hold them unedited: its `anonymous_access` check compares them byte for byte with the installed template.
- The first chain after that loads the calendar-anchored history, whose ids and numbers all differ from the old one's. The sample's incremental mart, `fct_ecommerce_high_level__variant_days`, writes only the rows that differ from a full build and deletes the ones a build no longer gives, and its columns and types are unchanged, so it follows without `full_refresh`. Records or notes a project wrote against an old sample id, such as an order or customer note, point at an id the sample no longer has and show as orphans in `mb records orphans`.

## 0.5.28 (2026-12-21)

Project format 4. To upgrade: `mb upgrade 0.5.28`.

0.5.27 was tagged but never published: one line of a sample test failed the type
check of the release checks. Everything listed under 0.5.27 is in this release.

- Bound the write-ahead log of the sample drop test's Postgres ([#893](https://github.com/enum-studio/metrics-book/pull/893))
- Let mypy read the sample's distinct load dates ([#890](https://github.com/enum-studio/metrics-book/pull/890))

## 0.5.27 (2026-12-20)

Project format 4. To upgrade: `mb upgrade 0.5.27`.

Value descriptions, a pivot that fits a phone, pins and saved items that clean up after
themselves, and a sample shop and public demo that stay right from one day to the next.

**Added**

- Value descriptions: a dbt column states what each of its stored values means under
  `meta.value_descriptions`, and a reader can read it beside the value on a page, on hover and keyboard focus, and on a tap where the value is not itself a link or a filter choice,
  in pivot headings, table rows, tile breakdowns and filter lists. A dimension that
  passes the column through reads it, and one that is worked out declares its own in
  `semantic/metric_values.yml` (`value_descriptions`). `get_page` lists them under "What
  values mean" and `get_dataset` gives them for a field. `mb check` refuses
  `value_descriptions.shape`, `.text`, `.unknown_field`, `.not_text`, `.two_sources`, `.key_collision`, `.hidden`, `.unquoted_key` and
  `policy_tags.value_descriptions_tagged`. The sample shop describes its fulfilment status.

**Fixed**

- The sample shop's data stays right when its chain runs on another day. Each run regenerates the whole history up to yesterday, and the sample now replaces its raw tables instead of merging into them, so no rows of an earlier day's history stay behind. The history is placed by its distance from yesterday, so a run on another day is another history: the sample's past days, closed periods included, change from one run day to the next. It is sample data, not a ledger.
- A record type nobody has written to no longer reads as behind. Records replace their tables on every load, so the freshness of a page or metric now counts a load of an empty type as current. An empty `budget` in the sample shop no longer holds the freshness pill at "budget is behind".
- A public demo on a large disk shared with other work can stay open while that work fills the disk. The api refuses anonymous data work below 15% free disk; `MB_DEMO_MIN_FREE_DISK_PERCENT` on the api sets another floor from 5 to 50. The default is unchanged.

**After you upgrade**

- If the project runs the sample, run `mb templates install ecommerce`. It updates the template files you have not edited, the sample's `pipelines/sample_ecommerce/__init__.py` and its README among them, and their digests in `templates.lock.yml`. Where you edited either file, make the same change by hand. An open demo must hold both unedited: its `anonymous_access` check compares them byte for byte with the installed template.
- The first chain after that replaces every raw sample table, which drops the rows earlier merges left behind. The sample's incremental mart, `fct_ecommerce_high_level__variant_days`, writes only the rows that differ from a full build and deletes the ones a build no longer gives, so it follows without `full_refresh`.
- `raw_sample_ecommerce_staging`, which merges used, stays until `mb templates remove ecommerce --sample-only` drops it with the sample.

**What changes without a choice**

- A metric link in a description reads as the metric's name wherever the description is
  shown as one line: the hover on a tile, chart or table name, search results, catalog
  lists, lineage, report lists and the Markdown export. It used to show `[[metric_key]]`.
  The MCP `search` and `get_dataset` summaries read the same way; `get_metric` still
  gives the full description with its keys.
- A pin or saved item whose target is removed from the project, or that the
  person may no longer open, is no longer shown. Before, it showed a grey "No
  longer available" card with Remove on the home, under Pinned and in the
  space. Counts, the Pinned and Saved empty states and `mb saved --json`
  follow. Both cases still look the same, and the item shows again if access
  comes back.
- Once the latest passed catalog sync is of the commit the api runs, the api
  deletes the pins and saved items whose page, report, dataset, metric, model,
  term or source is gone for everyone. A saved view's pin goes with its page,
  and a saved block with its page. Folders stay, even when emptied. A failed,
  running or older sync deletes nothing.
- On a phone, a pivot lists each row's values under its name, each beside its column's
  name and in its colour, instead of scrolling sideways. A pivot narrower than 480 px
  does the same wherever it stands, such as in a map's panel. A wider one keeps its grid.
- On a phone, a set of choices drawn as one control, such as a pivot's metrics or a
  table's groupings and segments, wraps onto a second line instead of scrolling
  sideways. A table's groupings wrap at every width.

**For custom frontends**

- `GET /api/v1/me/pins` and `GET /api/v1/me/saved` no longer answer
  `state: "moved_or_removed"`: a pin's state is `ok` or `hidden`, a saved
  item's is `ok`. `position` is now an item's place among those the person may
  open, from 0. The pins' `count` and `revision`, a folder's `count`,
  `pinned_count`, a folder's undo and the state route leave such items out,
  and removing, moving or renaming one answers 404 like a missing item.

- Keep the shell link test free of a period warning ([#883](https://github.com/enum-studio/metrics-book/pull/883))
- Describe what a categorical value means, on the column and on the page ([#881](https://github.com/enum-studio/metrics-book/pull/881))
- Give the gzip bytes in the load file ids a fixed mtime ([#880](https://github.com/enum-studio/metrics-book/pull/880))
- Let a public demo on a shared disk set its own free disk floor ([#879](https://github.com/enum-studio/metrics-book/pull/879))
- List a pivot's values per row on a phone, and wrap choices instead of scrolling ([#878](https://github.com/enum-studio/metrics-book/pull/878))
- Read metric links as names wherever a description is one line ([#877](https://github.com/enum-studio/metrics-book/pull/877))
- Count a load of an empty record type as current in freshness ([#876](https://github.com/enum-studio/metrics-book/pull/876))
- Leave out pins and saved items nobody can open, and delete them once gone for everyone ([#875](https://github.com/enum-studio/metrics-book/pull/875))
- Deploy the public demo from each released wheel with one command ([#874](https://github.com/enum-studio/metrics-book/pull/874))
- Replace the sample's tables on every load so a new day leaves no stale rows ([#872](https://github.com/enum-studio/metrics-book/pull/872))
- List the 0.5.26 docs on the site ([#871](https://github.com/enum-studio/metrics-book/pull/871))

## 0.5.26 (2026-12-19)

Project format 4. To upgrade: `mb upgrade 0.5.26`.

Small fixes: an emptied table loads on DuckDB, the sample shop's Reorder planner loads
on Postgres at volume, and three things on a page now read right.

**After you upgrade**

- A project's copy of the sample shop's Reorder planner block is its own and does not
  change. For the faster query, take it from `templates/ecommerce/blocks/reorder_planner.js`
  at `v0.5.26`.
- `mb check` now warns with `alerts.hidden_metric` when an alert in git watches a metric
  the catalog does not list. Such an alert is refused when it runs. It does not fail the
  check.

**What changes without a choice**

- A page table puts rows with no value in the sorted column last in both directions, as
  the Goals page does. The same holds for its Markdown export.
- A page that draws a metric the catalog does not list counts that metric's inputs, so
  its chip reads "Updated" instead of "Known inputs updated".

**Fixed**

- On DuckDB, a replaced table whose source has no rows any more now loads as an empty
  table and keeps its columns. Before, it failed the load on every run until a row came
  back. A source that fails still fails the load, and leaves the table as it was. If a
  pipeline of yours works around this with an `insert_values` hint, the hint is no longer
  needed.
- The page of a hidden metric opens without an error.
- vite 8.3.7, past a critical advisory in 8.3.5.

- Put rows with no value last in page tables ([#869](https://github.com/enum-studio/metrics-book/pull/869))
- Open a hidden metric's page without an error ([#868](https://github.com/enum-studio/metrics-book/pull/868))
- Update vite to 8.3.7 ([#867](https://github.com/enum-studio/metrics-book/pull/867))
- Load the reorder planner on Postgres at volume ([#866](https://github.com/enum-studio/metrics-book/pull/866))
- Count a hidden metric's evidence in a page's freshness ([#865](https://github.com/enum-studio/metrics-book/pull/865))
- Name the security tests a release did not run ([#864](https://github.com/enum-studio/metrics-book/pull/864))
- Close the gaps the 0.5.25 test runs found ([#863](https://github.com/enum-studio/metrics-book/pull/863))
- List the 0.5.25 docs on the site ([#862](https://github.com/enum-studio/metrics-book/pull/862))
- Load an emptied table as empty on DuckDB ([#861](https://github.com/enum-studio/metrics-book/pull/861))

## 0.5.25 (2026-12-19)

Project format 4. To upgrade: `mb upgrade 0.5.25`.

Alerts can post to Slack channels, be limited and be reset, a person can start a data
run now, and a trend sets last year's value against the right month.

**Before you upgrade**

- Six migrations, `0147` to `0152`, apply themselves when the api starts.
- Migration 0151 needs the database role `chain_owner`. The stack creates it before the
  api migrates. If you run Postgres yourself, run `stack/postgres/init/03_sync_roles.sql`
  first.

**After you upgrade**

- Run `mb fmt`. The design kit is 0.7.0, and until a report has its new kit block
  `mb check` warns with `kit.block.stale`.
- Run `mb check` and read what is new: `policy_tags.unplaced_dimension`,
  `metric_values.rows_unused`, `page.many_queries` and warnings for long texts. None of
  them fails the check.
- To let admins start runs, run `mb access policies sync --dry-run`, then
  `mb access policies sync`, and deploy. Until then nobody may start a run. Nothing
  else in this release needs a sync.
- After a deploy, alerts are checked once the first catalog sync of the new version is
  done.

**What changes without a choice**

- A trend and a tile's sparkline set each month, week or day against its own step a
  year or a period earlier. They used to pair the two by their place in the list, so
  where either side had a step without rows, comparison values now stand elsewhere. A
  step without a comparison reads as no value. The tile's headline numbers are
  unchanged.
- Filters in a page's bar narrow each other's lists: with a category chosen, the next
  filter lists that category's subcategories. "Show all" lists everything. Where two
  filters are on one model, name the upper one with `under:` in `shell.yml`. Set
  `narrowed: false` to list every value of one filter.
- A table column without a `label` of its own is headed with the metric's label. A
  table in a page's Markdown export and in `get_page` heads its dimension and record
  columns as the screen does, such as "Product category". A script that looks for the
  field name in a heading must look for the words.
- Pivots and tables follow `value_order`.
- A currency code in a name or a stored value is written in capitals, so
  `excl_vat_aed` reads "excl VAT AED". A code that is also a word, such as `try` or
  `top`, is left as it is.
- A Markdown export and `get_page` write stored values as plain text. A value that
  holds a formatting character has a backslash before it.
- The rows behind a number show each number in the `format` of its field. The same
  holds for the text of `mb metric rows`, and `rows.columns` in the API has the new
  `format`. The CSV and `--json` keep the stored value.
- The rows behind a number no longer show a column worked out from another model where
  more than one way may lead there. `mb check` notes it as
  `metric_values.rows_unused` with the reason. Columns worked out from others are
  missing from these lists until the first catalog sync after the upgrade.
- A policy tag on a dimension holds in every query that names the dimension. A reader
  the tag is masked for can be refused where a query answered before.
- Settings > Access replaces Settings > People. It shows what each person can do and
  which role or rule gives it.
- Notes and records show the author's name.
- A table in a PowerPoint export fits its place on the slide.

**Send an alert to Slack channels.** Off until a project names a channel. List it under
`notifications.slack_channels` in `stack.yml` and add `channel:<name>` to an alert's
`notify`. The Slack app needs `channels:read` and `groups:read` too, and the app added
to the channel. **What the role `viewer` may see goes to everybody in the Slack
channel**, with or without a Metrics Book account, including guests from outside your
company, and it stays there. A number that viewers may not see is not sent. If a policy
of yours keeps some people out by an attribute, add a rule that denies `principal_kind`
`channel` for that data. `/alerts/` needs an owner in `.github/CODEOWNERS`.
`mb alerts test` says for each channel whether it would be sent.

**Know when a message did not arrive.** An alert says "not delivered" or "not
confirmed", with the reason, in the inbox and beside its numbers.

**Limit and reset alerts.** `max_messages: { count: 3, per: week }`, or
`mb alerts set --id ID --max-messages 3/week`, limits emails and Slack messages. The
inbox still records everything. `mb alerts reset ID`, or Reset on an opened alert,
checks a personal or team alert again and sends if it still fires. An opened alert says
when it was last checked.

**Start a run now.** A person whose role holds the new `ops/run` permission starts the
whole chain from **Catalog > Data sources** or with `mb ops refresh`, and reads it with
`mb ops refresh-status`. The shipped policy gives it to admins.
`manual_runs_per_day` in `stack.yml` bounds everybody together, 10 by default, and 0
turns it off. On BigQuery and Snowflake, `max_chain_runs_per_day` can allow fewer.
While a run goes, such as the nightly one, a start is refused. A run by hand that is
still going when a planned run is due takes its place, and the planned run does not
start. The command asks you to confirm that first.

**Choose more of the look.** Large headings, bold tiles, filled choices and card tables
are new settings. A page layout can also say more about a page's header. Left out, a
page draws as before.

**A text that is too long no longer stops a run.** It is published, cut at a word with
"…", and `mb check` warns without failing:

- A source's `owner` holds 256 characters, up from 128, and `description` and each
  grain 4,000, up from 512. A label's `description` and `applies_when` hold 500.
- Search embeds the first 8,000 bytes of a node's text, so a 12 KB description that
  went whole before is now cut. A text already embedded keeps its vector until it
  changes.
- What cannot be used at all is left out, reported by the run and refused by
  `mb check`: a wrong type, an unknown key, more than 20 labels, a bad profile setting,
  or `profile_categories` on a `pii` or identifier column. A project with any of these
  already failed its chain, except for a column declared in yml that the build does not
  make, which `mb check` now refuses too.

**A page that fits 40 queries opens in the browser too.** `mb check` also counts the
queries of comparisons over row rules and of pivots, and warns from 32. A page it newly
refuses is one the api already refuses. Move the blocks it names to a sub page.

- Head columns in words, with currency codes in capitals ([#859](https://github.com/enum-studio/metrics-book/pull/859))
- Count a page's queries the same everywhere ([#858](https://github.com/enum-studio/metrics-book/pull/858))
- Write the rows behind a number in their field's format ([#857](https://github.com/enum-studio/metrics-book/pull/857))
- Pair a trend with its comparison by step, not by position ([#856](https://github.com/enum-studio/metrics-book/pull/856))
- Show a long text shortened instead of dropping it or failing the run ([#855](https://github.com/enum-studio/metrics-book/pull/855))
- Keep the home's Customize panel inside its drawer ([#854](https://github.com/enum-studio/metrics-book/pull/854))
- Bring the conventions records up to two changes that missed them ([#853](https://github.com/enum-studio/metrics-book/pull/853))
- Leave out categories a run cannot trust, and refuse them in mb check ([#852](https://github.com/enum-studio/metrics-book/pull/852))
- Hold a changed message limit at once, and count only what may have arrived ([#851](https://github.com/enum-studio/metrics-book/pull/851))
- Publish past a bad source text, and refuse it in mb check ([#850](https://github.com/enum-studio/metrics-book/pull/850))
- Give the sample note of the values test its author ([#849](https://github.com/enum-studio/metrics-book/pull/849))
- Classify the Slack channel alert tables as part of the backup ([#848](https://github.com/enum-studio/metrics-book/pull/848))
- Show a check time only when a check looked at the alert as it is now ([#847](https://github.com/enum-studio/metrics-book/pull/847))
- Limit how many messages an alert sends ([#846](https://github.com/enum-studio/metrics-book/pull/846))
- Read records from a server that does not name their author ([#845](https://github.com/enum-studio/metrics-book/pull/845))
- Reset an alert, and say when it was last checked ([#844](https://github.com/enum-studio/metrics-book/pull/844))
- Count the datasets of each restricted domain and check targets as the write does ([#843](https://github.com/enum-studio/metrics-book/pull/843))
- Draw what a layout says of its rows, the top bar and each part ([#842](https://github.com/enum-studio/metrics-book/pull/842))
- Let a project choose large headings, bold tiles, filled choices and card tables ([#841](https://github.com/enum-studio/metrics-book/pull/841))
- Show who has access on one Access page ([#840](https://github.com/enum-studio/metrics-book/pull/840))
- Say what shortens an export with open rows ([#839](https://github.com/enum-studio/metrics-book/pull/839))
- Hold a dimension's policy tag in every query that names it ([#838](https://github.com/enum-studio/metrics-book/pull/838))
- Hold the date and worked out columns of a list to the one way ([#837](https://github.com/enum-studio/metrics-book/pull/837))
- Write data as text in a page's Markdown ([#836](https://github.com/enum-studio/metrics-book/pull/836))
- Fit PowerPoint tables to their place on the slide ([#835](https://github.com/enum-studio/metrics-book/pull/835))
- Name who wrote a note and make notes comfortable to write ([#834](https://github.com/enum-studio/metrics-book/pull/834))
- Head table columns with metric labels and order pivots and tables by value_order ([#828](https://github.com/enum-studio/metrics-book/pull/828))
- Check alerts once the data run has written its catalog ([#827](https://github.com/enum-studio/metrics-book/pull/827))
- List the Slack app's permissions in one place, with a manifest ([#826](https://github.com/enum-studio/metrics-book/pull/826))
- Say on the alert when its message was not delivered ([#825](https://github.com/enum-studio/metrics-book/pull/825))
- Send an alert to the Slack channels it names ([#824](https://github.com/enum-studio/metrics-book/pull/824))
- Narrow a filter's list by the other chosen filters ([#823](https://github.com/enum-studio/metrics-book/pull/823))
- Start a run now from Data sources ([#822](https://github.com/enum-studio/metrics-book/pull/822))
- Start a run now: the database, the API and the command ([#821](https://github.com/enum-studio/metrics-book/pull/821))
- Read an alert for a Slack channel as any viewer, or not at all ([#818](https://github.com/enum-studio/metrics-book/pull/818))

## 0.5.24 (2026-12-19)

Project format 4. To upgrade: `mb upgrade 0.5.24`.

Three migrations, `0144` to `0146`, apply themselves when the api starts. Email and
Slack messages for alerts stay off until a project turns a channel on.

**Choose the columns behind a number.** A project can now say which columns the
rows behind a number show, in order, in `semantic/metric_values.yml`:

```yaml
rows:
  fct_order_lines:
    - fct_orders.order_number
    - dim_products.product_title
    - fct_order_lines.quantity
```

The key is the model one row stands for. A column may come from another model
that each row finds one of. `mb metric columns` lists the columns a model can
take, and `mb check` refuses one that would repeat rows, or whose model more than
one way leads to. Ids that were not
chosen leave the panel and stay in the CSV. The panel, `get_metric_rows`,
`mb metric rows` and the CSV share the choice. A name links to its entity page.

One metric can have its own columns, which go before the model's:

```yaml
metrics:
  sales.total_refunds:
    rows:
      fct_order_lines:
        - fct_orders.order_number
        - fct_order_lines.refunded_quantity
```

**Rows that add nothing leave the list.** This changes every project's lists and
their CSV files. The rows behind a sum or a count no longer hold those whose value
is 0 or empty, and the panel says how many of how many it shows. Behind an
average, a median, a lowest and a highest value a 0 counts and stays, and only
rows without a value go. The check against the number is unchanged. In the API,
`rows.listed` counts the rows in the list, the new `rows.left_out` those left out,
and `rows.total` both. Rows the number itself skips, such as those without the
field it averages, are in none of the three.

**What changes without a choice.** Where a foreign key leads to an entity page's
model over a `one_way` relationship, the list now shows that page's label in the
place of the id, and links it. The id stays in the CSV. A label with a policy tag
is never filled in, nor one whose id has a tag: choose it to show it. `mb metric rows` as text
now prints the columns a person sees; `--json` prints all of them. No project has
to change anything.

A list no longer shows another model's columns where more than one join may lead to
it. That holds for a distinct count whose dataset has two ways to the thing it
counts, for a metric that joins the model itself with `with_relationships`, and where
an interval join (`many_to_many`) joins the same two models as the join to the
column. The list shows the id. In a dataset with an interval join anywhere, columns
of other models may be missing until the catalog job has run once on this version:
an older catalog does not say which joins are interval joins.

**Upgrade the deployment before you use this version's `mb metric rows`.** Against an
older API it stops with `remote.protocol` and asks you to check the versions.

- Keep a search's match in sight and call the pinned numbers standard ([#832](https://github.com/enum-studio/metrics-book/pull/832))
- Ask about mb commands, not about text that mentions them ([#831](https://github.com/enum-studio/metrics-book/pull/831))
- Share the team choice and show the arrow on the budget owner group ([#830](https://github.com/enum-studio/metrics-book/pull/830))
- Hold the layout only for what a resize would lose ([#820](https://github.com/enum-studio/metrics-book/pull/820))
- Show the rows a reader has open in every export ([#819](https://github.com/enum-studio/metrics-book/pull/819))
- Read a table with period: false without a period on every path ([#817](https://github.com/enum-studio/metrics-book/pull/817))
- Put teams first in the role window and fold the budget owner roles ([#816](https://github.com/enum-studio/metrics-book/pull/816))
- Lead a team member's home with the team's numbers ([#815](https://github.com/enum-studio/metrics-book/pull/815))
- Send a Slack reply only to the account the thread is with ([#814](https://github.com/enum-studio/metrics-book/pull/814))
- Keep what is typed through a resize, and say where a header differs ([#813](https://github.com/enum-studio/metrics-book/pull/813))
- Reserve every core setting and keep its two guards running ([#812](https://github.com/enum-studio/metrics-book/pull/812))
- Read the metric tree from semantic/metric_tree.yml too ([#811](https://github.com/enum-studio/metrics-book/pull/811))
- Put tabs and filters no layout row holds after the title ([#810](https://github.com/enum-studio/metrics-book/pull/810))
- Reserve the two newest core settings and guard them in every light run ([#809](https://github.com/enum-studio/metrics-book/pull/809))
- Let a project choose the columns behind a number ([#808](https://github.com/enum-studio/metrics-book/pull/808))
- Open a table's row into its parts on the screen ([#807](https://github.com/enum-studio/metrics-book/pull/807))
- Index runs by their start, and finish three points on Data sources ([#806](https://github.com/enum-studio/metrics-book/pull/806))
- Correct the CLI tests that fail on main ([#805](https://github.com/enum-studio/metrics-book/pull/805))
- Keep tabs under the title on paper and narrow windows ([#804](https://github.com/enum-studio/metrics-book/pull/804))
- Draw each width's header from the page's layout ([#802](https://github.com/enum-studio/metrics-book/pull/802))
- Prove a table's finer dimension and name what an opened row reads ([#801](https://github.com/enum-studio/metrics-book/pull/801))
- Draw a note's actions as quiet text ([#800](https://github.com/enum-studio/metrics-book/pull/800))
- Update the documentation in the same change as the logic ([#799](https://github.com/enum-studio/metrics-book/pull/799))
- Specify table rows that fold out into a finer dimension ([#798](https://github.com/enum-studio/metrics-book/pull/798))
- Mark an unfinished step on tiles and in Markdown ([#797](https://github.com/enum-studio/metrics-book/pull/797))
- Build each page part from a renderer of its own ([#795](https://github.com/enum-studio/metrics-book/pull/795))
- Redesign Data sources around whether the data is fresh ([#794](https://github.com/enum-studio/metrics-book/pull/794))
- Set the freshness part to icon and say which layout keys do nothing yet ([#793](https://github.com/enum-studio/metrics-book/pull/793))
- Write the core's two page layouts as data and draw pages from them ([#792](https://github.com/enum-studio/metrics-book/pull/792))
- Give the alert charts a value axis ([#791](https://github.com/enum-studio/metrics-book/pull/791))
- Draw whole steps over a finished period and keep dashes for comparisons ([#790](https://github.com/enum-studio/metrics-book/pull/790))
- Send one message per alert and period by email and Slack ([#789](https://github.com/enum-studio/metrics-book/pull/789))
- Show one inbox entry per alert and period ([#788](https://github.com/enum-studio/metrics-book/pull/788))
- Count a run only for the pipelines it reached, and start check:ui under plain node ([#787](https://github.com/enum-studio/metrics-book/pull/787))
- Open one alert from its link, on the period its notification was sent for ([#785](https://github.com/enum-studio/metrics-book/pull/785))
- Design starting a run from Data sources ([#780](https://github.com/enum-studio/metrics-book/pull/780))

## 0.5.23 (2026-12-18)

Project format 4. To upgrade: `mb upgrade 0.5.23`.

0.5.22 was tagged but never published: one line of the api failed the lint of
the release checks. Everything listed under 0.5.22 is in this release, with its
migration `0143_alert_filters`.

- Fix two web tests that fail on main ([#784](https://github.com/enum-studio/metrics-book/pull/784))
- Show what ran and what is planned on Data sources, for any day ([#777](https://github.com/enum-studio/metrics-book/pull/777))

## 0.5.22 (2026-12-18)

Project format 4. To upgrade: `mb upgrade 0.5.22`.

- Group a balance or daily total beside a plain value by the fact's own field ([#783](https://github.com/enum-studio/metrics-book/pull/783))
- Read the shown theme as light where nothing reports the system's setting ([#779](https://github.com/enum-studio/metrics-book/pull/779))
- Draw the freshness chip as a round icon that the filter row cannot squeeze ([#778](https://github.com/enum-studio/metrics-book/pull/778))
- Copy the changed alerts guide into the CLI's assets ([#776](https://github.com/enum-studio/metrics-book/pull/776))
- Let a regrouped or change table read pinned values, calendar balances and case dimensions ([#775](https://github.com/enum-studio/metrics-book/pull/775))
- Specify notification delivery over Slack, email and webhooks ([#774](https://github.com/enum-studio/metrics-book/pull/774))
- List an opened alert's values once, and keep the limit label under its line ([#773](https://github.com/enum-studio/metrics-book/pull/773))
- Draw no heat whose dataset is not its metric's, and prove a row rule on the heat ([#772](https://github.com/enum-studio/metrics-book/pull/772))
- Add two layout cases, an icon-only freshness and tiles per row to the page layouts spec ([#771](https://github.com/enum-studio/metrics-book/pull/771))
- Keep alert previews outside the browser inside the query limit, and reserve before admission ([#770](https://github.com/enum-studio/metrics-book/pull/770))
- Lay a heat of other places under a map's points ([#769](https://github.com/enum-studio/metrics-book/pull/769))
- Keep four KPI tiles in one row with a hero, and a narrow waterfall's chart ([#768](https://github.com/enum-studio/metrics-book/pull/768))
- Sort the Goals table by any number column ([#767](https://github.com/enum-studio/metrics-book/pull/767))
- End each chart line in a dot with its value, and draw every dot in its line's colour ([#766](https://github.com/enum-studio/metrics-book/pull/766))
- Show each alert as a sentence with its numbers, and preview a new one as it is written ([#765](https://github.com/enum-studio/metrics-book/pull/765))
- Let alerts watch part of a metric and preview what they would have done ([#764](https://github.com/enum-studio/metrics-book/pull/764))
- Make a removed page leave the menu of a tab that is already open ([#763](https://github.com/enum-studio/metrics-book/pull/763))
- Specify page layouts and a project stylesheet ([#762](https://github.com/enum-studio/metrics-book/pull/762))
- Put a dashboard's actions on its filter row and shrink the freshness chip ([#761](https://github.com/enum-studio/metrics-book/pull/761))
- List the record list refusal codes in the API refusal table ([#760](https://github.com/enum-studio/metrics-book/pull/760))
- Answer each path question once while mb check plans ([#759](https://github.com/enum-studio/metrics-book/pull/759))
- Compile each distinct project once in the mb tags tests ([#756](https://github.com/enum-studio/metrics-book/pull/756))
- Answer the SDK's timezone, week start and seeds in a report's query ([#747](https://github.com/enum-studio/metrics-book/pull/747))

## 0.5.21 (2026-12-17)

Project format 4. To upgrade: `mb upgrade 0.5.21`.

- Tell a backfill's own batch from a closed target by the row's writer ([#757](https://github.com/enum-studio/metrics-book/pull/757))
- Show a goal's gap to target as a number as well as a percent ([#755](https://github.com/enum-studio/metrics-book/pull/755))
- Show split targets on the Targets tab and in mb budgets list ([#754](https://github.com/enum-studio/metrics-book/pull/754))
- Let a target be set for a closed period that has none ([#753](https://github.com/enum-studio/metrics-book/pull/753))
- Make the release dry run build-only and stop proofs whole ([#748](https://github.com/enum-studio/metrics-book/pull/748))

## 0.5.20 (2026-12-17)

Project format 4. To upgrade: `mb upgrade 0.5.20`.

- Ship every charts module in the api image ([#751](https://github.com/enum-studio/metrics-book/pull/751))
- List records of a declared type by filter from a data app ([#750](https://github.com/enum-studio/metrics-book/pull/750))
- Let a reader add a note to a trend from the page ([#749](https://github.com/enum-studio/metrics-book/pull/749))

## 0.5.19 (2026-12-17)

Project format 4. To upgrade: `mb upgrade 0.5.19`.

- Keep the focused table grouping visible ([#736](https://github.com/enum-studio/metrics-book/pull/736))
- Keep room for table actions on touch screens ([#738](https://github.com/enum-studio/metrics-book/pull/738))
- Place dashboard filters above the heading ([#735](https://github.com/enum-studio/metrics-book/pull/735))
- Let a report ask for a page of rows ([#745](https://github.com/enum-studio/metrics-book/pull/745))
- Refresh the example's copies of the short name rules ([#744](https://github.com/enum-studio/metrics-book/pull/744))
- Show short metric names on tiles, charts and table headings ([#743](https://github.com/enum-studio/metrics-book/pull/743))
- Keep grouped table comparisons and exports within the selected scope ([#742](https://github.com/enum-studio/metrics-book/pull/742))
- Keep the page’s date defaults in exports ([#741](https://github.com/enum-studio/metrics-book/pull/741))
- Show how a balance changed with a waterfall chart ([#740](https://github.com/enum-studio/metrics-book/pull/740))
- Shorten page headers and show entity facts ([#733](https://github.com/enum-studio/metrics-book/pull/733))
- Bring four tests on main in line with what merged ([#732](https://github.com/enum-studio/metrics-book/pull/732))
- Keep the keyboard outline inside the focused segment ([#731](https://github.com/enum-studio/metrics-book/pull/731))
- Keep dashboard tables with their headings in PDFs ([#730](https://github.com/enum-studio/metrics-book/pull/730))
- Let data apps read records and know which actions they may run ([#729](https://github.com/enum-studio/metrics-book/pull/729))
- Hold the text of a hand-drawn chart to the kit's sizes and weights ([#728](https://github.com/enum-studio/metrics-book/pull/728))
- Let the reorder planner fill the screen ([#727](https://github.com/enum-studio/metrics-book/pull/727))
- Let a drawing set its own days ([#726](https://github.com/enum-studio/metrics-book/pull/726))
- Let an HTML app fill the window ([#725](https://github.com/enum-studio/metrics-book/pull/725))
- Let a street map open on every point ([#724](https://github.com/enum-studio/metrics-book/pull/724))
- Enforce a record action's own field limits in the API ([#722](https://github.com/enum-studio/metrics-book/pull/722))
- Give the browser tests the sample look's settings too ([#720](https://github.com/enum-studio/metrics-book/pull/720))
- Let a street map fill the window of a page ([#719](https://github.com/enum-studio/metrics-book/pull/719))
- Compare an open demo's labels, domains and policy tags too ([#718](https://github.com/enum-studio/metrics-book/pull/718))
- Let a connection say how its secrets are sent ([#717](https://github.com/enum-studio/metrics-book/pull/717))
- Show stored codes as names people read ([#715](https://github.com/enum-studio/metrics-book/pull/715))
- Say what a metric or column means when a reader points at its name ([#713](https://github.com/enum-studio/metrics-book/pull/713))
- Show what one person can do and what gives it ([#711](https://github.com/enum-studio/metrics-book/pull/711))
- Compare an open demo's pages and shell with the sample ([#708](https://github.com/enum-studio/metrics-book/pull/708))
- Say on the website that an HTML app can save and open pages ([#705](https://github.com/enum-studio/metrics-book/pull/705))

## 0.5.18 (2026-12-16)

Project format 4. To upgrade: `mb upgrade 0.5.18`.

0.5.17 was tagged but never published: its images did not pass the vulnerability
scan. Everything meant for it is in this release.

**Patched images.** sops, age and supercronic are built with Go 1.27.5, which
fixes CVE-2026-97044, 97047, 97048, 97049 and 97053. The api, jobs and anfra
images carry Debian's fix for CVE-2026-150246
([#721](https://github.com/enum-studio/metrics-book/pull/721)).

**Before you upgrade.** These can ask something of an existing project:

- Upgrade the `mb` command together with the deployment: an older `mb` refuses
  answers that carry the new fields.
- `mb check` refuses a name that two metrics or two fields share
  (`semantic.name_shared`). Keep the name on one and reword it on the others. If
  you use the ecommerce template, run `mb templates install ecommerce` first: it
  updates the template files you have not edited.
- A project with its own `jobs/serving_tables.py` is refused: the name is now the
  core's. Rename the project's job.
- A `value_order` over a dimension that takes a policy tag from a metric is
  refused with `policy_tags.value_order_tagged`. Remove the order.
- A project that is open without sign-in fails `mb check` when it sets a palette
  of its own. Run `mb templates look ecommerce`, or remove the palette.
- **Breaking for MCP clients that parse `get_dataset`:** `dimensions` and `marts`
  are gone. Each field stands under its model in `models`, and `freshness` says
  when the data was published.
- After the upgrade, run `mb build` once, so pages know each metric's finest step,
  and let one catalog sync pass: it writes policy tags, search text and the
  dimensions' aliases again.

**See the rows behind a number.** Click a point in a trend, a number in a table or
pivot, the value on a metric's page, or the small rows button on a key number
tile. A panel lists the rows with the same filters and period, a count and a CSV
download. It says so when the rows do not add up to the number, and why. Agents
use `get_metric_rows` over MCP, `mb metric rows` or
`POST /api/v1/metrics/{name}/rows`. It needs no setup. A model needs one
`primary_key: true` dimension for its rows to be listed, and the panel shows a
model's visible dimensions in the order its file lists them. Readers see only what
they could query themselves. `hidden: true` only keeps a field off screens, so
give a column that points to a person a policy tag.

**Readers choose a chart's step.** A trend on a page has a menu that draws it by
day, week, month, quarter or year. It offers the steps that give the chart 3 to
120 points, and the page still opens on yours. The step stands in the address, so
a link, a saved view and an export show the same chart. Agents pass it as a
filter, such as `--filter trend.net_sales.grain=week`. Set `grain_switch: false`
on a trend to leave the menu off. A chart's metrics stay on one row: where their
names do not fit, they are a menu.

`grain` in `semantic/metric_values.yml` now does two things. It still sets the
step a metric opens by on its own page, and it is now also the finest step that a
page's charts offer for it. A metric with `grain: month` offers no day or week on
any chart that holds it. The step you set on the chart itself always stays. Set it
where a metric means nothing by day, such as a monthly target, and take it off
where you only meant the opening step.

**Three data apps in the e-commerce sample.** A reorder planner, a delivery map
and an order follow-up list show what a data app can do: answer a question, help
with a decision and save what someone did. The sample orders now carry a shipping
city and a delivery status, `late_delivery_rate` is a new sample metric, and
`shell.yml` has a `delivery` filter. A page of yours that leaves out `filters:`
offers this filter too; list the filters you want to leave it out.

**The sample shop has a look of its own.** `mb templates look ecommerce` puts the
template's colours, fonts and sign-in picture on a project that still has the
default brand. Installing the template does not, so your project keeps its own.

**The app and the docs say data app instead of dashboard.** A team's home card
reads "Data app", and the guide is now "Read a data app". Files, addresses,
`kind: dashboard` and the API stay as they are.

**Alert rules are one plain list.** It shows your, your team's and your company's
alerts, each with a switch to turn it off for yourself.

**The Secrets page has a type filter and a shorter list.** A click opens one
secret's details in a side panel: what it is for, what uses it, when to replace it
and how to get it, with commands to copy.

**A data app can fill the window.** Set `layout: fill` in a page file, and its one
`custom` block takes everything beside the menu, down to the bottom of the window.
The title, tabs, filters and buttons stand in one slim bar above it, and the page
no longer scrolls around the app's own scroll. Exports, previews and Present keep
the block's `height`. `mb check` refuses a page that cannot fill the window, such
as one with two blocks, with `pages.fill_layout`.

**An HTML app can save and open pages.** An app in `semantic/apps/` can run the
actions and open the entity pages its `_meta.yaml` entry declares, with
`mb.action` and `mb.open`. `mb check` refuses one the project does not have
(`report.unknown_action`, `report.unknown_page`). A save runs as the person
looking, with their roles, and is audited. A custom page block can use the same
two names; `Anfra.block` keeps working. `Anfra.block.actions` lists the actions
the reader may run, so a block can hide a button the reader cannot use.

**A script's save asks first.** A save from a custom block or an app now asks the
person to confirm every hide, every action with `confirm: true` and every action
that calls a connection. A block used to save on one click. A save on the click
that brought the person to the page is refused, and a refused save tells the
script why.

**Queries compile with anfra's Rust engine.** Pages are quicker to answer after a
restart, and anfra uses less memory. Numbers stay the same, and there is nothing to
do when you upgrade. If a query that worked before now fails to compile, set
`ANFRA_NODE_ENV_ANFRA_AML_ENGINE=ts` and run `dc up -d`. That restarts `anfra` and
`api` on the older engine, with no new image. On Railway, set the variable on
`anfra`, wait until it is healthy, then set `ANFRA_AML_ENGINE=ts` on `api`.

**New numbers are live sooner on large projects.** A publish of 256 MB of Parquet
or more is served at once from views, and its fast tables are written right after,
by the new job `serving_tables`. Charts are slower until then. Going back to an
older version while a large run is still on its views makes that version refuse the
manifest with `serving_manifest_unsupported`. Do not remove the manifest:
`docs/operations/serving-state.md` has the one edit that fixes it.

**Agents choose the right metric more often.** `search` and `get_dataset` give each
metric's "Not the same as" section. `get_dataset` gives a short answer first, each
metric and field once with one line, and the whole text of the fields an agent asks
for with `fields`. The sample project's sales dataset goes from 51 KB to 23 KB.
`mb check` warns with `semantic.ai_context_unread` when a project writes anfra's
`ai_context`, which nothing reads, and names the section to use instead.

**Policy tags follow a metric into a dimension.** A dimension that a dataset builds
from its own metric, such as a total per team, now carries the policy tags of what
that metric reads. A reader the tag is masked for may then be refused a filter or
sort on totals over that model, when the tag is `count_only` or `deny`. `mb check`
can give new `policy_tags.target_untagged`, `policy_tags.narrow_by_tagged` and
`policy_tags.split_by_tagged` warnings, which never fail the check.

**A dataset's own dimension is shown by its summary** in every list and by
`get_term`. Search no longer finds it by a word that stands only further down in
its description: put the word in the first sentence or on the `**Aliases:**` line.
Aliases are read from that one line alone, with that spelling, separated by commas.

**`or` filters in the API.** `POST /api/v1/query` takes an `or` filter: groups of
filters, any of which a row may match. It also answers a column's date grain as
`transform`, which is absent for a date by day, a masked column and an answer
limited by row rules.

**Reports move to report SDK 0.26.0.** Cross-filters between charts return the same
rows as before. If you write your own reports, a filter's `options` and
`loadOptions()` still work but log a warning. Use `suggestedOptions`, a list of
`{ value }`, and `loadSuggestedOptions()` instead. Picking a week, month, quarter
or year in a report chart filters the other charts on the whole period. On a
dataset with row rules it still filters on the period's first day.

**A PDF keeps every figure you have on screen.** A PDF or PowerPoint left out a
whole block when one of its figures was hidden from the reader. It now leaves out
that figure alone, as the page does.

**A lost query on Postgres ends after 30 seconds.** If the semantic engine loses
its connection to the Postgres warehouse in the middle of a query, Postgres stops
the query instead of running it to the end.

Smaller changes:

- The heatmap on a street map is yellow, orange and red, and red is always the
  busiest area of the whole map, at every zoom.
- Markers on a street map no longer flicker under the mouse. On a phone, the map
  opens on its city, and a swipe raises an open place to the map's full height.
- Tiles that show the week pointed at on a chart no longer grow, so the chart
  stays still under the mouse.
- Pages fit a phone again: a chart's legend no longer covers its top label, and a
  table with bars no longer makes the page scroll sideways.
- The buttons of a narrow side panel stay inside it, and the labels of a minimised
  panel's icons show in front of the page.
- A connected app's name breaks between words, and its permissions are in words.
- An open filter closes when you press inside an app, and a filter or form opened
  from a side sheet shows on top of it and can be used.
- A metric's Targets chart stops at the last whole month or day, instead of falling
  to the one still in progress, which looked like a target of zero. The table still
  shows the figure to date. A target set for a single period shows as a dot.

## 0.5.16 (2026-12-16)

Project format 4. To upgrade: `mb upgrade 0.5.16`.

The catalog has a Policy tags section, under Resources. It lists every tag the
project declares, with what it hides in plain words, whether totals still work,
and how many columns, fields and metrics carry it. A tag's page shows when to
use it, where it sits by dataset and table, which columns no longer carry it
and why, and which roles see the real values. Administrators also see the
people. Columns the catalog flagged are listed with their fix. Every policy tag
elsewhere in the app now opens its page. The same reads are
`GET /api/v1/catalog/policy-tags`, `GET /api/v1/catalog/policy-tags/{name}` and
the MCP tools `list_policy_tags` and `get_policy_tag`. The description, when to
use it and examples in `access/policy_tags.yml` are shown to everyone who may
open the catalog, the visitors of an open demo included, and a column's
`declassify` reason to everyone who sees the column, so keep private detail out
of them.

On a duckdb warehouse with several GB of marts, publish takes less than half the
time: 5.8 GB of marts on 12 CPUs took 2.5 minutes after a small change, where they
took 6.4. Publish writes every mart as a DuckDB table, and did so one after another,
mostly on one CPU. It now uses every CPU the jobs container has and writes up to
four marts at a time, as far as the container's memory goes round. Pages read the
same tables as before. Nothing to do on upgrade.

A chain no longer takes working pages down by locking their columns. When the
policy tag check would lock a column that the served run answers and a field,
metric, page or sync reads, the chain stops before publish with
`policy_tags.new_locks_held`, and the served run keeps serving. The run's error
names the column, how many readers it has and the fix, and `mb ops doctor` and the
Ops page show it. The data stays as old as that run until you fix every column it
names. A chain still publishes with its locks when it may protect more than the
served run: a column gained a tag or lost a declassify, or a mart column is gone.
If you hide values in a model's SQL and keep the column's name, tag the column
too, or a stopped chain keeps showing the old values. This starts with the second
chain after the upgrade.

The commit that fixes a failed dbt test no longer locks an incremental model. A
failed build had already written its rows, and the next commit's chain took every
policy tag for them, so it locked the model and the marts above it until a full
refresh. The chain now records which tags a failed build's rows may hold, and the
next one locks only for those. After a run that was killed, a failed run of a
selection (`select` or `exclude`), or a failed `transform` on its own, the next
commit still needs the full refresh:
`mbr run chain --args '{"full_refresh": true}'`.

A trend's table and a `table` block are tables on every screen but a phone. In
half a page they used to turn into a card per row. Now a narrow block keeps its
rows and hides columns that do not fit, the last ones first, and a `table` block says how
many it shows, such as `6 rows · 5 of 8 columns`. The first column always
stays, and the column the table is sorted by goes last. On a phone, and where a
table has no room on a slide or in an exported picture, each row is a card with
every value.

`trend`, `table`, `pivot` and `profit_and_loss` blocks have a View large button.
It opens the same chart or table over the page with every column, from the
numbers the block already read. In a trend you can switch between chart and
table there too.

A line chart no longer prints its range, first, last, lowest and highest number
above the drawing. Screen readers still read that line.

The last point of a line no longer looks like a drop when its day, week or
month is not over. The piece of the line that leads to it is dashed, and its
tooltip and its row in the table say `to date`. Where the page's period is over
and ends inside a week, they name the last day it counts, such as
`to 30 Nov 2026`. A tile on the home does the same when its data ends before
today. This covers `trend` blocks, the lines in tiles on a Page and
on the home, and the actual on a metric's budget page.

A dimension written without a `definition` keeps only the policy tags of the
column of its own name, which is the column it reads. It used to take every tag
of its model, so one tagged column hid every count and share built on the
model's other columns from readers who see the tag masked. This applies after
the next catalog sync.

While the first jobs of a new version run, the Ops page shows one calm row, "A
new version is being set up", with the job that is queued or running and since
when. Catalog, Deployment, First job and Transform freshness used to stand
under "Needs attention" until the first chain had passed, though nothing was
wrong. If a job fails, runs for 6 hours, or none starts within 5 minutes, the
row becomes a warning. It names a failed step and the kind of error. `mb ops doctor`,
with `--strict` too, and `mb verify` still report those checks as failing until
they pass. The doctor's answer has a new item, `version_setup`, that says where
the version stands. Transform freshness past its limit now says how old the
last load is, not that it has not finished.

A number you may not see no longer takes the rest of its block with it. When a
policy tag with `aggregates: deny` is masked for a reader, an open Page leaves
that metric out of its queries and answers everything else. A tile, a trend tab,
a guide figure and a statement line show as not visible on their own. A table
keeps the column with empty, marked cells, and a pivot opens on its next
metric. Readers who may see the number notice no change, and the check that
refuses masked numbers is the same. The Markdown export (`get_page`) still
leaves such a block out whole, and names it.

One number that cannot be read no longer fills the sidebar with an error or hides
the rest of a page. A sidebar entry whose badge fails still opens its page and
shows only a small dash. A badge shows no number while the open page is filtered
by a dimension the badge's dataset does not have: it was sent the filter, and the
query was refused. A sidebar list that cannot be read says "Not available right
now", without the refusal. A number locked by the policy tag check says "Locked
until your data team confirms who may see this data." in its own block, with the
column and the fix under Details for admins. The api still answers with both. The Markdown export and
`get_page` now say which blocks are missing and why, such as `_Not shown: trend._`,
where they left them out or refused the whole page.

A custom block may name a variable `drawing` at the top of its script. The app
used that name in the same frame, so the browser refused the script and the block
stayed an empty box. A custom block whose script fails before it has drawn now
shows that it is not available, instead of nothing. `mb page preview` already
fails on such a script, with `preview_script_failed`.

`mb templates copy` leaves out a term's domain when the project does not declare
it, and says so in `left_out_domains`. The copied term used to fail `mb check`.

A page can show its important filters on the bar. `{name: country, show: always}`
in a page's `filters` keeps a dimension there at "All", one click from its
values, instead of under "+ Filter". A reader can put it away with its cross,
and the Default tab brings it back. `{name: customer, needed: one}`, or
`needed: several`, marks one the page means nothing without: the page first
offers its values to pick from and sends no query, and the choice can be
changed but not removed. A page read, an export or `get_page` without it is
refused with `pages.filter_needed`, which says what to pass, and
`mb page list --json` lists it under `needed_filters`. Plain names keep their
meaning. On every page "+ Filter" now goes away once it has nothing left to add.

A drawn block no longer shows the browser's "Custom block" tooltip. Screen
readers hear the block's title, or the page's.

The sidebar's team menu opens as a panel in the page's colours, so it is light
on a brand's dark sidebar instead of blending in. It is headed "Switch team" and
ticks the chosen one. Closed, it is a box with a small "Team" above the name.
The key hint in the search field is drawn as a key, and the arrows and small
icons of the sidebar and the top of a page are as large as their neighbours.

The bars of the Quality tab and of Settings, Quality have round ends instead of
pointed ones. A full bar is quieter than one with points missing, and an empty one
is easier to see.

A linked folder in `terms/` is refused by the domains check and by
`mb templates remove`, with what to do about it. Both ended with a traceback, as
the domains check did on a broken link there.

A PowerPoint export holds its page again. Since 0.5.0 every one came out as a
single title slide without a title, because the exporter no longer found the
page's sections. An export that cannot read the page now fails instead of
giving an empty file.

A column the policy tag check locks no longer takes other models down with it. A
query is refused only when it reads the locked column of that model, and not when
it reads another model's column of the same name. Where the api cannot tell which
model a query reads, or the check cannot say that it locked every column below
the one at fault, the query is still refused by the name. The lineage step
records which is which, so this starts with the first chain after the upgrade.

A question about a metric or dataset that a team owns reaches that team again when its
people joined by invitation. It went to the admins instead once the invitations' dates
had passed, unless the team had a curated home.

A metric's targets follow its value. Where a policy tag withholds a metric from
you, its targets are now withheld too, with the same refusal: on the Targets
tab, in `mb budgets list`, over the API and MCP, and in every figure that reads
`plan_<metric>` or `plan_variance_of_<metric>`. Setting a target for such a
metric is refused, also for its target owner. People who may see the metric
notice no change. The targets of all metrics share one column in the plan mart,
and a query written against that column follows the column's own tag. If you tag
a metric that has targets, give its targets a tagged column of their own there.

A report says what it is for. A Page file may hold `about:`, with the question
the page answers, the decision it helps with and the action that follows, for up
to four questions. `mb check` warns with `pages.about_missing` about a page that
leaves one out, and `documentation.page` in `conventions.yml` adds sections of
your own or turns a core one off. `mb page add` asks for the answers and now
refuses without them, so a script that adds pages passes `--question`,
`--decision` and `--action`.

The quality score counts pages as a fifth type, shown as Reports. **The project
score drops at first when reports have no answers**, with every other type
unchanged: a project at 80 with nothing written shows about 70. Write `about:`
in each page to bring it back; `mb quality --local --type page` lists what is
missing. A page's score is shown only to people who may open the page.

**See what a report is for, and find it by its question.** The (?) beside a report's title opens a panel with the question it answers, the decision it helps with, the action that follows, and the numbers on it. Search finds reports by those words as well as by title, and `get_page` gives agents the same answers. Nothing changes on a page that has no `about:`. Anyone who may open a page can read and search its answers, so keep restricted figures out of them.

An installed `mb` from before this release does not know the kind `page`, so its `mb search` fails with a protocol error once a report matches. Upgrade `mb` together with the deployment.

A `map` block with `places` is now a street map: roads, water, parks, districts and place names in the brand's colours, in light and dark. A picker flies to each place. The list beside the map follows the area on screen, and a reader can search it, choose a category, and sort or filter it by any of the block's metrics. Opening a point shows its linked page in the same panel. A button opens the map in full screen. Every street map credits Protomaps and OpenStreetMap in its corner, and exports do too. `image` names a dimension that holds a small photo of each point for the list. A map without `places` looks as before.

A `map` block takes `places`, the places it shows in street detail: `{name: Lisbon, bounds: {west: -9.25, south: 38.68, east: -9.08, north: 38.80}}`. A new job, `map_tiles`, cuts their tiles from a daily build of OpenStreetMap and stores them in Postgres, and the api serves them at `GET /api/v1/map-tiles`, so a page still loads nothing from another site. A city takes about 8 to 45 MB. `MAP_TILES_MAX_BYTES` on the jobs container (1 GiB by default) bounds the set. The job reads `https://build.protomaps.com`: allow that host if you limit what the jobs container can reach. A project whose maps name no places fetches nothing.

You can choose your own key numbers on the home. Customize, beside the Key numbers heading, opens a panel where you search the metrics you may see, add and remove them, and drag them into order. Until you have pinned a metric, the list starts as the project's own numbers, so adding one keeps the rest. The choice stops at 8, the most the home draws.

Your choice is your pinned metrics. Metrics you had already pinned now show under Key numbers instead of Pinned, and Pinned keeps pages and everything else. Nothing to do on upgrade.

Pinning your first metric from its own page keeps your project's key numbers on the home and adds the metric after them. It used to replace all of them. The home shows 8 numbers, and the page tells you when the metric you pin comes after the eighth and shows its name only. Nothing to do on upgrade.

The People page is one list instead of five sections. Each person has one line: address, title, access, team, status and the day of the last sign-in. An invited person is in the same list. Click a person to see every way they get a role, what each role opens, and what you can do: change roles, edit the title, view as, check access, suspend, or remove access. Each of those, and Add person, opens in a window of its own. You tick access roles and teams from the project's own lists instead of typing them. You can now change the roles of an invitation that is still waiting. People no rule lets in have their own tab, and so do the rules for a whole domain or group. Who may change access, what is asked first and what the audit log keeps are the same.

`GET /api/v1/admin/access/roles` and `mb access roles` list the roles a project uses, which of them are teams, and what each opens by itself: datasets, restricted domains, pages, reports, actions, record types, admin and ops work, and policy tags. The access policies decide the answer, and only an admin can read it.

The Teams page lists the teams your project declares under `teams:` in `shell.yml`, in that order and by the names the sidebar shows. It used to list every access role somebody holds, such as Admin or Viewer. The same list now decides who gets a home, alert editors and new team alerts, and which teams the usage figures name. A team with no home yet has no usage figures. A question goes to the team in a metric's owner tag only when that team is declared, otherwise to the admins. Saving a home or appointing an editor for another role is refused (`curation.unknown_team`, `alert_editors.unknown_team`).

Nothing saved is deleted. A home saved for a role that is no team still shows to the people who hold the role, and the Teams page lists it under "Not a team" until an admin clears it. Alerts and editors of such a role stay too, and can only be changed or removed; while it has alerts, an admin can appoint an editor to remove them. To keep curating one, add its name to a group's `teams:`.

Settings has a Secrets page. It shows which of the stack's secrets are set,
missing or due for rotation, what uses each, and when the api and the jobs
container last reported. It never shows a value. Admins see it by default, and
a project can widen each level to other roles. Nobody sees a name or the last
four characters without the permission for it, and none of them is kept in the
browser after the page closes. The public demo leaves the page out.

`GET /api/v1/admin/secrets` lists the stack's secrets with their state, age and
rotation date, and `GET /api/v1/admin/secrets/hints` gives the last four
characters of those that allow it, for each container that holds one. Only admins may read them, in their own browser session.
`mb upgrade` adds the two policies that say so, `secret.yaml` and
`secret_readers.yaml`, and their test to a project that has never had them, and
lists them under `policies_added`. Without them nobody can read the routes. A
project that deleted them stays closed, and so does a shallow clone, whose
history cannot tell: the upgrade lists them under `policies_missing`, and
`mb access policies sync` adds them. A project can widen who sees what: see
[Access policies](/docs/guides/access-policies/#let-someone-other-than-an-admin-see-secrets).

The Ops page and `mb ops doctor` now count the required secrets that are missing
and the ones due for rotation. Both checks have the code `secret_report`, and
neither changes the exit code of `mb ops doctor`. The report no longer has an item
for each secret in `secrets.yml`. `mb secrets list --json` gives each secret's
`position`, which the audit log uses in place of its name.

`mb secrets status --url <origin>` prints the same names, states and dates in the
terminal, and never the last four characters. It needs a new grant,
`mb login --scopes secrets:read`, which a person approves in the browser for at
most one hour. No connector, app or service account can get it. It exits 0
whatever the states are, so use `mb secrets check` to fail on a missing secret.
`mb upgrade` adds the rules that make Claude Code and Codex ask a person before an
agent runs it. If your project changed those files, the upgrade keeps yours and
lists them: add `Bash(*mb *secrets*status*)` under `ask` in
`.claude/settings.json`, and `status` to the `mb secrets` rules in
`.codex/rules/default.rules`.

The api now refuses a sign-in request that its checks and Better Auth could read
differently: a repeated field, JSON under a form content type, or a `grant_type`
with space around it. `mb` and standard OAuth clients never send these. Nothing to
do for a project.

**The quality score judges model keys fairly.** A key of several columns counts when its combination is tested unique. A `relationships` test is asked for only in marts, and one in a model the mart takes the column from is enough. Most model scores go up after the next build. A project can drop `relationships` tests that only repeat an earlier one without losing points.

A dbt model's page opens on what the model is: what one row is, what it is for, what it reads and who reads it, whether it is fresh and its tests pass, how many rows it has, and its columns. Storage, access and contract are folded in Details. The Documentation and Columns tabs are now one, Overview; the measured values of the columns moved to the Data tab, and older links still work. Nothing to do on upgrade.

**A model's page names the pages that use it.** "Used by" starts with the dashboards and guides that show a metric the model feeds. Readers see only pages they may open. Agents and scripts read the same list from `GET /api/v1/catalog/models/{name}/pages`. Nothing to do when you upgrade.

The catalog's model list and folders answer several times faster on a large project, and no longer slow down as runs pile up. A model counts as not built when the last run tried it and it failed or was skipped, or when no run ever built it. A model the last run left alone, because nothing it reads had changed, used to be counted too, so a healthy project could show most of its models in red. In the API, `not_built`, `not_built_count` and `only=not_built` follow the new meaning; `built_in_last_run` is unchanged.

A page explains itself behind a small (?) instead of in paragraphs between its blocks. Write `hint:` on a page, on a section with a title, or on a `kpi_tiles`, `trend`, `table`, `pivot`, `map`, `profit_and_loss` or `custom` block: one to three sentences, at most 400 characters, with the Markdown and links of `prose`. The text opens on hover, keyboard focus and a tap, and closes on Escape. `get_page` and the Markdown export print each hint, so an agent reads it too. PDF, PowerPoint, previews and Present leave hints out. A hint that links a metric a reader may not see is left out for that reader, and the block stays.

`pages: {prose_blocks: guides_only}` in `conventions.yml` makes `mb check` refuse a `prose` block on any page that is not `kind: guide`, with the page, the section and the hint to write instead. It is off by default, so an existing project passes as before. Pages you keep as they are go in with `mb conventions apply --baseline`. The template's dashboards now use hints.

A custom block can list more entity pages in `links:` beside `link:`, and `Anfra.block.open(key, page)` opens one of them, the page written exactly as declared. `Anfra.block.open(key)` still opens `link`. `mb check` refuses a page in `links` that is not an entity page of the project (`pages.unknown_page`).

**A capital letter in a name your query gives a column is now caught by `mb check`.** This concerns projects that declare a policy tag. There the api refuses such a query for everyone, and now answers 400 with the column and its lower case spelling, where it was a 503. The new `query_names` check finds these names in `blocks/`, `pages/` and reports (`policy_tags.query_name_capital`). What to do: run `mb check`, and write each name it lists in lower case with underscores, wherever the query and its script use it, such as `has_access` for `hasAccess`.

`mb check` warns with `policy_tags.target_untagged` when a policy tag withholds a metric and its targets are published in a plan mart column without a tag that hides them. Any reader of the dataset could query that column and read the targets. The warning names the metric, the tag and the column, and says how to give those targets a tagged column of their own. It never fails the check. A project without policy tags sees no change.

**A locked column's explanation no longer names models you may not see.** In `policy_tags_lineage_untagged` and `withheld_fields`, `origin` can now be null, and `suggestion` then says who can find the name. A `policy_tags.lineage_untagged` refusal names a column in its message, `field` and `suggestion` only if the caller may see it; otherwise `field` is `aql`. A client that reads `origin` must accept null.

**A locked column's suggestion no longer names a snapshot, a seed or another relation the catalog does not hold.** The API now shows a suggestion only to a reader who may see every relation it names. After an upgrade, the suggestions of columns that were already locked are withheld until the next run; `mb check` gives them at any time.

**The policy tag check before publish is faster, and slows down far less as runs add up.** It looks up which tags the rows of each model may hold from earlier runs, and asked the database once for each model. It now asks once for all. With 282 models and 49 recorded runs, our test went from about 18 seconds to under half a second; a project with a longer history can save more. It finds the same tags as before, and there is nothing to do on upgrade.

**Starts no longer wait for the table file.** On duckdb, a start read the run's whole table file before charts loaded, about half a minute for 8 GB. It now reads the file only when something has changed it, such as a restore. This works from the first publish after the upgrade, and there is nothing to do.

**Data runs finish sooner after publish on DuckDB, and show where the time went.** If you turned on `publish_model_previews` or list many models in `model_previews`, the catalog job now reads several models' samples at once, as many as the jobs container's CPUs and memory allow. In our test with 266 models, 8 CPUs and 12 GiB, this went from 61 to about 15 seconds. At the default 2,560 MiB it still reads one at a time; from about 4.5 GiB (`MB_JOBS_MEMORY`) and 2 CPUs it reads two. The run records the catalog job as four steps. There is nothing to do.

The development sign-in page of a local stack keeps its address filled in after the first 7 days. Nothing to do on upgrade.

**Model descriptions follow a new template.** A mart now needs its purpose, how it is worked out, what it leaves out and its known limits, beside what one row is. An intermediate model needs the purpose and how it is worked out. After the upgrade the documentation score of your models drops until these are written, and `mb check` warns with `model_description.only_grain` about marts and intermediate models that only say what one row is. Nothing stops a build. `mb quality --local --type model` lists what is missing. To leave a section out of the score, name it under `documentation: {model: {off: [...]}}` in `conventions.yml`.

A `custom` block takes `settings`, up to 16 plain values its script reads in `Anfra.block.inputs.settings`, so one script can draw many blocks. `mb check` refuses a setting that names a field or metric a model or dataset does not have (`blocks.unknown_field`), and a number JSON cannot hold (`blocks.setting_value`).

Every person in People has an Impersonate button. One click opens the app as they see it, and a bar on every screen names them, says how many minutes are left and has Exit. It replaces "View as" in the person's panel and works as that did: it only reads, works only in the browser, never targets an admin, ends after 15 minutes, and the audit log names both people. The button is greyed, with the reason, for yourself, an admin, a suspended person and someone who has not signed in yet. "Test an address" moved from the top of the page to the Domains and groups tab. `GET /api/v1/admin/people` says for each person whether you can impersonate them, in the new field `impersonate`.

**A mart that was not rebuilt keeps its earlier policy tags.** When a chain leaves a model out, through `select`, `exclude` or a failed build, the model's columns keep the tags of its last build until a run builds it again. If you remove a tag or add a `declassify`, build that model and the models that read it in the same run, for example with `{"select": "fct_orders+"}`. A chain that leaves it out, and would lock a column readers use, stops before publish with `policy_tags.new_locks_held` and names the model to build. An incremental model keeps its old rows, so add `"full_refresh": true` for one. If you have run chains with `select` or `exclude` before, run one chain without them after the upgrade, with `full_refresh` if you have incremental models.

**A deploy builds only the models that changed.** A run with `{"select": "state:modified+"}` builds the models that changed since their data was built, and everything downstream. A changed macro counts for every model that can reach it, also when it is looked up by name.

The run stops before it loads or builds anything when it cannot compare, or when a change can affect every model: `dispatch`, `quoting`, an `on-run-start` hook, or an override of one of dbt's own macros such as `create_table_as`. It says what changed and prints the command that builds everything. Run that command once. It never starts a full build by itself.

After upgrading, run one whole chain without `select` or `exclude`: `mbr run chain`. Add `--args '{"full_refresh": true}'` if the project has incremental models.

**A deploy that changes no model builds its images sooner.** `mb build` reuses dbt's work when a commit changes only pages, terms, semantic files or docs. A changed model still compiles again. The first build with a new core version does everything. This uses Docker's build cache, so the first build after that cache is cleared is a slow one. Docker also clears old layers by itself when the cache passes its size limit, so this can happen between two deploys.

Check one thing before you upgrade: every `*-paths` entry in `transform/dbt_project.yml` and every link in `transform/` must stay inside `transform/`. Write each path out, without Jinja and without `..`, and set `packages-install-path` to `dbt_packages` or leave it out. Remove `v2_parser` and `use_v2_parser` from `flags`. A top-level key with an invisible or special character is refused too. `mb check` and `mb build` refuse these with `build.dbt_path_outside`; a link is refused while the images build.

**anfra 0.26.0.** The semantic engine moves to its latest release. No metric changes value, and compile times stay the same. Nothing to do when you upgrade: `mb upgrade` brings the new image, and the next build pulls it.

**Restoring a backup by hand works for larger backups.** The `restore-app` block in the recovery guide stopped without a message for backups larger than about 64 KB. If you keep a copy of that block, replace it with the new one in `docs/operations/backup-restore.md`.

**`mb check` reads the right project in a nested worktree.** `mb check` in a git worktree inside another checkout of the same project now checks that worktree's project. Before, it left out five dbt checks, failed the SQL lint and read the outer project's syncs.

**orjson is no longer installed or used.** Its latest release has four open memory-safety advisories and no fix. Loads now read and write JSON with simplejson. If something imports dlt first and it picks orjson, the core stops with an error.

Your raw tables keep the same values, with a few rare exceptions listed in `docs/decisions/dependencies.md`. NaN and infinity still load as null and UUIDs as text. JSON text that cannot be read still goes to the column's `__v_text`, as long as the source sets `max_table_nesting=0`, which the pipelines standard requires. A file read by dlt's own JSONL reader now stops the load where it holds a whole number over 64 bits, which was rounded before.

Check one thing before you upgrade. The first load can append the rows at the last cursor value a second time when a float below 0.0001 is in those rows and the source yields Arrow or pandas tables without a `primary_key`, or yields pydantic models, or when the cursor or a table's `primary_key` is itself such a float, or sits in an object with one. Deduplicate those rows in staging.

Loads take longer: in our test, a million rows of 30 columns took 97 seconds instead of 76. Columns that hold JSON as text add a little more.

`mb ops queries` lists what readers ran before what the app ran to warm up its answers. Each statement also shows the warm-up's slowest run as `warm_up_ms`, and `warm_up_only` marks one that no reader ran.

- Check the nested worktree's own project ([#670](https://github.com/enum-studio/metrics-book/pull/670))
- Compare the numbers with the previous anfra pin, not with 0.14.2 ([#668](https://github.com/enum-studio/metrics-book/pull/668))
- Read the whole archive when listing a backup's contents by hand ([#667](https://github.com/enum-studio/metrics-book/pull/667))
- Build only the models that changed ([#666](https://github.com/enum-studio/metrics-book/pull/666))
- Record why anfra's Rust engine stays off for now ([#664](https://github.com/enum-studio/metrics-book/pull/664))
- Reuse dbt's work when a commit changes no model ([#656](https://github.com/enum-studio/metrics-book/pull/656))
- Overlap the report preview fixture's setup steps ([#652](https://github.com/enum-studio/metrics-book/pull/652))
- Move anfra to 0.26.0 and follow its maintainers' advice ([#650](https://github.com/enum-studio/metrics-book/pull/650))
- Name the checkbox's corner and read the right print rule ([#663](https://github.com/enum-studio/metrics-book/pull/663))
- Exempt two approved places from the secret and source scans ([#662](https://github.com/enum-studio/metrics-book/pull/662))
- Name the secrets tests' folder in a test group ([#661](https://github.com/enum-studio/metrics-book/pull/661))
- Bring the release's expected values up to date ([#660](https://github.com/enum-studio/metrics-book/pull/660))
- List readers' queries before the warm-up's, and bring five release tests up to date ([#659](https://github.com/enum-studio/metrics-book/pull/659))
- Clear the release scan's findings in the source ([#658](https://github.com/enum-studio/metrics-book/pull/658))
- Leave orjson out and load the same values with simplejson ([#657](https://github.com/enum-studio/metrics-book/pull/657))
- Update semver past GHSA-rfgr-cjwv-66j6 ([#655](https://github.com/enum-studio/metrics-book/pull/655))
- Repair four rules the full suite checks and a pull request does not ([#654](https://github.com/enum-studio/metrics-book/pull/654))
- Grade the wholesale exercise by the new description template ([#653](https://github.com/enum-studio/metrics-book/pull/653))
- Keep the earlier tags of a mart that was not rebuilt ([#651](https://github.com/enum-studio/metrics-book/pull/651))
- Let one script draw many custom blocks through settings ([#649](https://github.com/enum-studio/metrics-book/pull/649))
- Impersonate a person from their row in People ([#648](https://github.com/enum-studio/metrics-book/pull/648))
- Draw a map with places as a street map ([#647](https://github.com/enum-studio/metrics-book/pull/647))
- Name the pages that use a model on its page ([#646](https://github.com/enum-studio/metrics-book/pull/646))
- Read several models' samples at once after publish ([#645](https://github.com/enum-studio/metrics-book/pull/645))
- Show a locked column's fix only to readers who may see every name in it ([#644](https://github.com/enum-studio/metrics-book/pull/644))
- Make the People page one list, with every change in a modal ([#643](https://github.com/enum-studio/metrics-book/pull/643))
- Judge a model's key as it is declared, and a foreign key once ([#642](https://github.com/enum-studio/metrics-book/pull/642))
- Ask a model's documentation what it is for and how it is worked out ([#641](https://github.com/enum-studio/metrics-book/pull/641))
- Make the declared teams the only teams ([#640](https://github.com/enum-studio/metrics-book/pull/640))
- Give the query_names check its expected seconds ([#639](https://github.com/enum-studio/metrics-book/pull/639))
- Print a deployment's secret states with mb, under a one-hour grant ([#638](https://github.com/enum-studio/metrics-book/pull/638))
- Serve the street map of the places a page names ([#637](https://github.com/enum-studio/metrics-book/pull/637))
- Name a locked column's upstream only to readers who may see it ([#636](https://github.com/enum-studio/metrics-book/pull/636))
- Skip reading an untouched table file at a start ([#635](https://github.com/enum-studio/metrics-book/pull/635))
- Let a custom block open more than one entity page ([#634](https://github.com/enum-studio/metrics-book/pull/634))
- Show in Settings which secrets are set and when to replace them ([#633](https://github.com/enum-studio/metrics-book/pull/633))
- Open what a report is for from its title, and search by it ([#631](https://github.com/enum-studio/metrics-book/pull/631))
- Read every model's tag history in one query before publish ([#630](https://github.com/enum-studio/metrics-book/pull/630))
- Open a model page on what the model is, not how it is stored ([#629](https://github.com/enum-studio/metrics-book/pull/629))
- Keep the dev address filled in after its claim's date ([#628](https://github.com/enum-studio/metrics-book/pull/628))
- Wait for a step that exited before its stop on macOS ([#627](https://github.com/enum-studio/metrics-book/pull/627))
- Regenerate the app's copy of the saved guide ([#626](https://github.com/enum-studio/metrics-book/pull/626))
- Warn on targets of a tagged metric in an untagged plan column ([#625](https://github.com/enum-studio/metrics-book/pull/625))
- Serve secret names and hints to the people a project allows ([#624](https://github.com/enum-studio/metrics-book/pull/624))
- Keep the project's key numbers when a person pins their first metric ([#623](https://github.com/enum-studio/metrics-book/pull/623))
- Answer a capital in a query's name with 400 and catch it in mb check ([#622](https://github.com/enum-studio/metrics-book/pull/622))
- Pick the tests that use a changed test helper, not its whole folder ([#621](https://github.com/enum-studio/metrics-book/pull/621))
- Answer the model list from the kept catalog ([#620](https://github.com/enum-studio/metrics-book/pull/620))
- Add hints to pages: text behind a (?) beside a title ([#619](https://github.com/enum-studio/metrics-book/pull/619))
- Send a team's questions to the team after its invitations' dates ([#618](https://github.com/enum-studio/metrics-book/pull/618))
- Let a report say which question, decision and action it is for ([#617](https://github.com/enum-studio/metrics-book/pull/617))
- Choose the home's key numbers from the home ([#616](https://github.com/enum-studio/metrics-book/pull/616))
- Copy the performance standard to the example project ([#615](https://github.com/enum-studio/metrics-book/pull/615))
- Withhold a metric's targets where its value is withheld ([#614](https://github.com/enum-studio/metrics-book/pull/614))
- Show the project's policy tags in the catalog ([#613](https://github.com/enum-studio/metrics-book/pull/613))
- Lock only what a failed build left, not every column ([#612](https://github.com/enum-studio/metrics-book/pull/612))
- Publish in less than half the time by writing tables on every CPU ([#611](https://github.com/enum-studio/metrics-book/pull/611))
- Mark the last point of a line as to date while its period runs ([#610](https://github.com/enum-studio/metrics-book/pull/610))
- Give the quality bars round ends and quiet the full ones ([#609](https://github.com/enum-studio/metrics-book/pull/609))
- Open the team menu as a light panel and enlarge the sidebar's small icons ([#608](https://github.com/enum-studio/metrics-book/pull/608))
- Report which of a container's own secrets are set ([#607](https://github.com/enum-studio/metrics-book/pull/607))
- Give a PowerPoint export its page again ([#606](https://github.com/enum-studio/metrics-book/pull/606))
- Run an incremental project through every kind of chain and read it ([#605](https://github.com/enum-studio/metrics-book/pull/605))
- Keep report tables tables on a desktop, and show a block large ([#604](https://github.com/enum-studio/metrics-book/pull/604))
- Let the restore check expect the audit rows the api writes itself ([#603](https://github.com/enum-studio/metrics-book/pull/603))
- Stop a server proof after ten minutes, and skip the docs build for a changelog line ([#602](https://github.com/enum-studio/metrics-book/pull/602))
- Show a new version's first jobs as progress on the Ops page ([#601](https://github.com/enum-studio/metrics-book/pull/601))
- Measure a branch from the closer of main and origin/main in mb check ([#600](https://github.com/enum-studio/metrics-book/pull/600))
- Keep one number that cannot be read in its own place ([#599](https://github.com/enum-studio/metrics-book/pull/599))
- Stop a run before publish when it would lock a column readers use ([#598](https://github.com/enum-studio/metrics-book/pull/598))
- Release 0.5.15 with a tidier sidebar ([#597](https://github.com/enum-studio/metrics-book/pull/597))
- Show a page's important filters on its bar, and ask for the one it needs ([#596](https://github.com/enum-studio/metrics-book/pull/596))
- Tag a dimension without a definition by its own column ([#595](https://github.com/enum-studio/metrics-book/pull/595))
- Check in the fast suite that the CLI can read the API contract ([#594](https://github.com/enum-studio/metrics-book/pull/594))
- Withhold only the number a reader may not aggregate ([#593](https://github.com/enum-studio/metrics-book/pull/593))
- Refuse a query only for the locked column it reads ([#591](https://github.com/enum-studio/metrics-book/pull/591))
- Leave out a copied term's domain the project does not declare ([#589](https://github.com/enum-studio/metrics-book/pull/589))

## 0.5.15 (2026-12-15)

Project format 4. To upgrade: `mb upgrade 0.5.15`.

In the catalog, the panel under the sidebar's main list shows only the section
you are in: the metric folders on Metrics, the term folders on Terms, the
datasets on Datasets. It no longer repeats the other sections under Reference.
That list also said `dbt models 0` until its folder was opened, because the
models had not been read yet. dbt models keeps its own folder panel.

With `rail.items: large`, the team menu and its choices have the rail's text
size and row height, and every icon is 20 px. Sub pages and catalog folders are
14 px instead of 13. Icon-only buttons such as the bell, the collapse arrow and
help had shrunk their icon to as little as 8 px, and the collapsed rail drew its
page and team icons at 16 or 17 px.

On the home, a pinned page is a card with its icon, as under Recent. It was a
plain link in a line.

Resources now runs Metrics, Terms, Guides, Datasets, dbt models, Data sources,
Reverse ETL and Catalog.

Pages is no longer an entry under Resources, since the sidebar already lists the
pages of the team you picked. The list of every team's pages is in the Catalog,
under Reference.

A page keeps its place when you switch a trend between chart and table, sort,
search or page a table, change a filter or open a metric. It used to jump to the
top.

The team menu sits above Home in the sidebar, because the team it names decides
what Home and the pages below show.

A folder in the catalog panel stays open when you go to another section and come
back.

## 0.5.14 (2026-12-15)

Project format 4. To upgrade: `mb upgrade 0.5.14`.

An incremental model that reads its own table is no longer locked. In a project
with policy tags, a chain without `full_refresh` refused every column of such a
model that did not name every tag in the project, because the model's own table
(`{{ this }}`) counted as a table outside its `depends_on`. Each query that read
a column of that name was then refused too. The lineage step now reads the
model's own table as rows earlier runs built: a column needs the tags above its
model, the tags its model declares, and any tag an earlier run recorded for the
model since its table was last built from nothing. Every other table outside
`depends_on` still brings every tag.

A tag a column of such a model declared in an earlier run stays in force until
the model is rebuilt, even if you take it off or declassify it, since the rows it
kept may still hold the value. A model with no rebuild of its present table on
record, such as one you renamed, may hold any tag until then. The refusal says so
and names the command: `mbr run chain --args '{"full_refresh": true}'`.

Run it yourself when you first tag a column that such a model reads or has read.
No earlier run recorded the tag, so if the same change hashes and declassifies
the model's column, or stops reading the tagged one, its old rows stay readable
without a mask until the rebuild. Run it too after one such model takes over
another's table.

`mb check` also judges the SQL a later run of an incremental model builds, behind
a `flags.WHICH != "compile"` guard too. It refuses a table only that SQL reads.
Where the SQL queries the warehouse while it renders, `mb check` cannot see it and
says so with the warning `policy_tags.later_run_unread`. The lineage step on the
server judges it before publish.

Right after you upgrade, run one chain with `{"full_refresh": true}` if a project
has policy tags and an incremental model that reads its own table. It clears each
column 0.5.13 locked this way, and records the rebuild that later runs rely on.

A table's Total row can cover the rows it shows: `totals: rows`. Each metric is
worked out again over those rows, by one query per dataset narrowed to their
keys, so a rate or a distinct count over the rows is right, and the row is
headed `Total of 16 rows`. It covers at most 1,000 rows; past that, or when the
row key is masked for the reader, is a date or is missing on a row, the table
says why it has no total. `totals: true` keeps its meaning, everything the page's filters
select, so existing pages show the same numbers. The screen, the CSV and
`get_page` name which total they show.

`mb pages plan` works again. Since 0.5.13 it stopped with `KeyError: 'content'`
before it asked the API for the plan.

A table column with `bar: true` starts on the left, with its amounts right
after the bars, so bars and amounts line up down the column.

`mb ops queries` and a query's plan no longer show the SQL of a query whose
caller saw a policy tag in the clear that you see masked, since the SQL can
hold values of the tagged column. They show it as redacted, as they do for a
dataset with row rules.

A metric that reads a name its own `select` gives, a date literal such as
`@2026-06-01`, or `filter`, `group`, `keep_grains`, `relationship` or
`average` now keeps only the policy tags of the columns it reads. It used to
take every tag of its models, so a reader who sees any of them masked was
refused the metric. Masked readers can now read such metrics after the next
catalog sync.

The api and jobs containers now report which of their own secrets are set to the
app database, and when each value was first seen. No screen or command shows
this yet. No whole value leaves its container, and backups skip the reports.
`secrets.yml` takes a new setting, `hint: last4`, which lets the report hold a
secret's last four characters. Add it only for a token a vendor generated;
`mb check` refuses it on a name that says password, login or address. An
existing project changes nothing: its own secrets report no characters until it
adds the line.

The catalog's Terms page is built like the Metrics page: a switch with counts
per domain, a section per domain and a table per folder, with a search across
all of them. A term names its folder with the path a metric's `domain:` tag has:
`domain: sales.orders` in a term file, or `@tag('domain:sales.orders')` beside
`@tag('term')` on a dimension. The key is optional. A term without one is listed
last, under Other, and a project that uses none keeps a single table. `mb check`
refuses a domain `access/domains.yml` does not declare and names the nearest. A
term's folder never decides access. `get_term`, `mb term` and the catalog tree
return it as `domain`.

A dimension tagged `term` that already has a `domain:` tag may need a change:
`mb check` now refuses the tag when the domain is not declared, and refuses two
of them.

The Metrics page changes in two ways. Metrics filed directly in a folder that has
subfolders are now under that folder's heading, beside them. Metrics without a
domain are in a section of their own, last, under Other.

The Ops page says what is wrong, whether it matters and what to do next. Real
problems are under Needs attention; what a server never had, such as monitoring
nobody turned on, is under Not set up, and one row names every check that could
not run because of it. A missing outside check no longer counts as a pass. The
slowest steps and queries cover the latest passed run, not the last 7 days.

- Say on the Ops page what is wrong, not what was never turned on ([#585](https://github.com/enum-studio/metrics-book/pull/585))
- Let mb pages plan read a page whose reply can be empty ([#584](https://github.com/enum-studio/metrics-book/pull/584))
- Judge an incremental model's own table by what its rows may hold ([#583](https://github.com/enum-studio/metrics-book/pull/583))
- List the catalog's terms by folder, as its metrics are ([#582](https://github.com/enum-studio/metrics-book/pull/582))
- Line up a table's bars and their amounts on the left ([#581](https://github.com/enum-studio/metrics-book/pull/581))
- Let a table total the rows it shows ([#579](https://github.com/enum-studio/metrics-book/pull/579))
- Propose a Secrets page in Settings with three permission levels ([#578](https://github.com/enum-studio/metrics-book/pull/578))
- Read select names, date literals and grain functions in a metric's tags ([#577](https://github.com/enum-studio/metrics-book/pull/577))
- Release 0.5.13 ([#575](https://github.com/enum-studio/metrics-book/pull/575))

## 0.5.13 (2026-12-15)

Project format 4. To upgrade: `mb upgrade 0.5.13`.

A tile, a trend line or a table column can show one value of a field, so a
project no longer needs a metric per value:
`{metric: number_of_orders, where: {channel: web}, label: Web orders}`. `where`
takes breakdowns the metric offers in `semantic/metric_values.yml`, and the
label is required. The filter covers the figure's comparison, sparkline,
breakdown, Total row, CSV and exports, and shows in words on the page and in
`get_page`. It costs no query beside the whole metric, except for an unfolded
breakdown. A reader who sees the field masked, or who reads the dataset under a
row rule, gets the page without the figure. `label` alone renames a tile or a
trend line.

Upgrade before you use `where`. A browser tab opened before the upgrade does not
know it and can show the whole metric's number in a limited table column. Add
`where` in a later deploy, after open tabs were reloaded.

An alert can take a range. `above` may carry `at_most` and `below` may carry
`at_least`, so one metric has two severities as two rules: critical
`{above: 100}` and warning `{above: 50, at_most: 100}`, with no second metric
that goes empty above a bound. The near value is excluded and the far value is
included, so bands meet at 100 with no gap and no overlap. It works in project,
personal and team alerts, in `mb alerts create` and `mb alerts set`
(`--at-most`, `--at-least`), the API, MCP and Settings. A project alert with
`by:` may add `skip_empty: true` to leave out a group whose `by` values are
all empty. Existing conditions keep their form and meaning.

A `table` shows metric columns from several datasets. Its main dataset decides
the rows, each other dataset is one more query, and the answers join on the
row key with an empty cell where nothing matches. `totals: true` adds a Total
row: each metric over every row by its own query, so rates and distinct counts
are right. Both are in the CSV, Markdown, `get_page`, PDF and PowerPoint. A
table one dataset answers runs the same query as before.

An entity page can sit in the sidebar. List it in a `shell.yml` group as
`{page: "products/[product]", icon: package}`. It opens on a searchable list of
its entities, or directly on the one the reader opened last in this browser.
A button beside an entity page's title switches entity and keeps the filters
and the open tab. The names come from the `label` a statement or table already
has. `get_page` without a path says which dataset and dimensions hold each
entity page's keys, and `mb page list --json` gives `entity_label`. An entity
page that `shell.yml` already lists was left out of the sidebar until now and
shows after the upgrade.

A `table` or `map` link to an entity page encodes the row's key once. A key
with a colon, a space or another special character opened an empty page.

Readers who see a column masked now get tiles, trends and goals with a
comparison. A page reads a metric's two periods in one query, and that query
was refused when the table behind the metric held a masked column, such as a
customer id, that the metric never reads. It is now masked as the metric alone
is, also with a page filter such as one country set, on an entity page and in a
page export. A metric that carries a masked tag itself and a filter on a masked
column are still refused.

A figure a query computes from a metric, such as a share or a sum of two, now
follows the policy tags of each metric it names, as the metric alone does.

- Restore a backup that holds a check not yet validated ([#576](https://github.com/enum-studio/metrics-book/pull/576))
- Refuse a secret the Infisical CLI never read ([#574](https://github.com/enum-studio/metrics-book/pull/574))
- Mask a computed field by every metric it names ([#573](https://github.com/enum-studio/metrics-book/pull/573))
- Let a custom block open its entity page at the page's own address ([#572](https://github.com/enum-studio/metrics-book/pull/572))
- Draw a project's own fonts inside reports and custom blocks ([#571](https://github.com/enum-studio/metrics-book/pull/571))
- Give running checks one CPU budget that counts image builds ([#570](https://github.com/enum-studio/metrics-book/pull/570))
- Compile a trend's other tabs before a reader picks them ([#569](https://github.com/enum-studio/metrics-book/pull/569))
- Read plans and definitions before the api takes readers ([#568](https://github.com/enum-studio/metrics-book/pull/568))
- Alert when one of several anfra processes is down ([#567](https://github.com/enum-studio/metrics-book/pull/567))
- Show a metric for one value of a field in a tile, trend or table ([#566](https://github.com/enum-studio/metrics-book/pull/566))
- Serve marts from native DuckDB tables, and spill large queries to disk ([#564](https://github.com/enum-studio/metrics-book/pull/564))
- Set a metric's targets on its page, by day too ([#563](https://github.com/enum-studio/metrics-book/pull/563))
- Answer comparisons for readers who see a column masked ([#562](https://github.com/enum-studio/metrics-book/pull/562))
- Fix the page visit test, and keep stack tests out of --no-docker ([#561](https://github.com/enum-studio/metrics-book/pull/561))
- Let an alert take a range ([#560](https://github.com/enum-studio/metrics-book/pull/560))
- Say which report interaction fits which question ([#559](https://github.com/enum-studio/metrics-book/pull/559))
- Leave generic tests out of a partial run's docs compile ([#558](https://github.com/enum-studio/metrics-book/pull/558))
- Let a chain build without loading its sources ([#557](https://github.com/enum-studio/metrics-book/pull/557))
- Ask what question, decision and action each report block serves ([#556](https://github.com/enum-studio/metrics-book/pull/556))
- Let a project with an incremental model pass mb check and mb build ([#555](https://github.com/enum-studio/metrics-book/pull/555))
- Trace a model's columns again only when something it reads changed ([#554](https://github.com/enum-studio/metrics-book/pull/554))
- Refuse a symlinked AML file in mb check, not first in the image build ([#551](https://github.com/enum-studio/metrics-book/pull/551))
- Start loading a page while the pointer rests on its link ([#550](https://github.com/enum-studio/metrics-book/pull/550))
- Join datasets in one table, and open entity pages from the sidebar ([#549](https://github.com/enum-studio/metrics-book/pull/549))
- Open a dimension filter on its default, and link an entity by its whole key ([#541](https://github.com/enum-studio/metrics-book/pull/541))

## 0.5.12 (2026-12-14)

A page nobody has read yet opens in about half the time. anfra used to compile
each query twice, once to check its SQL and once to run it. The api now sends
back the SQL anfra itself compiled for that request, after every access,
masking and row rule check. SQL kept in Postgres carries a seal, and a row with
a wrong one is compiled again. The rail's badges and the home's key numbers are
read ahead after each publish, and the last chain step no longer asks dbt to
describe the build a second time.

Key number tiles unfold into a breakdown. `breakdown: country` on `kpi_tiles`
gives the section one Show breakdowns button that splits every tile by a
breakdown its metric already offers in `semantic/metric_values.yml`: amounts
and counts as shares of one bar, rates on a meter to 100%, the rest as dots on
one line. Nothing is read until a reader presses it. A metric can name a
breakdown of its own, and a block of tiles takes a `title`. `value_order` in
`metric_values.yml` sets the order and colours of a field's values once, for
every tile. `mb check` refuses an order over a field with a policy tag, and now
warns about a budget split by one, which it never did. With `change: inline`, a
rate's change now reads in points ("-3.0 pp") instead of percent of a percent.
A `trend` shows up to six metrics as buttons under their governed names, where
it showed three.

Previews and profiles work for dbt models that use macros or seeds, and
`publish_model_previews` in `stack.yml` (off by default) turns them on for every
model, masked for each reader. Resources lists every metric by folder. A custom
block takes a `height`, and a page with one export format downloads it
directly. `mb check` warns with `semantic.breakdown_metric` about a metric that
is another metric limited to one value of a field.

Usage counts a page opened in the app once a visit and leaves out what the
server reads for itself. Page reads in the app fall by about half from this
upgrade, and metric, dataset and agent counts fall too. Counts already made are
kept, so a comparison across the upgrade shows a drop no reader caused.

Existing pages stay valid. The api applies its database migration when it
starts.

Project format 4. To upgrade: `mb upgrade 0.5.12`.

- Expect the Download PDF button on a page with one export format ([#552](https://github.com/enum-studio/metrics-book/pull/552))
- Let a custom block set its height, and download a page's only format directly ([#548](https://github.com/enum-studio/metrics-book/pull/548))
- List the usage browser test in a web shard, and let mb check read a symlinked AML file ([#547](https://github.com/enum-studio/metrics-book/pull/547))
- Say a breakdown is a field in the query, never a metric ([#546](https://github.com/enum-studio/metrics-book/pull/546))
- Keep a page table a matrix where it has no room ([#544](https://github.com/enum-studio/metrics-book/pull/544))
- Run the outbound-call scan whenever a file it reads changes ([#543](https://github.com/enum-studio/metrics-book/pull/543))
- Register what the home and rail reads import for the outbound-call test ([#542](https://github.com/enum-studio/metrics-book/pull/542))
- Count a page opened in the app once a visit ([#540](https://github.com/enum-studio/metrics-book/pull/540))
- Warm the rail's badges and the home's key numbers before readers ask ([#539](https://github.com/enum-studio/metrics-book/pull/539))
- Unfold key number tiles into a breakdown ([#538](https://github.com/enum-studio/metrics-book/pull/538))
- Ask for the brand as a page's HTML arrives ([#537](https://github.com/enum-studio/metrics-book/pull/537))
- Read every container of a service in the host metrics ([#536](https://github.com/enum-studio/metrics-book/pull/536))
- Preview and profile dbt models that use macros or seeds ([#535](https://github.com/enum-studio/metrics-book/pull/535))
- List every metric under Resources, and fit the terms on one screen ([#534](https://github.com/enum-studio/metrics-book/pull/534))
- Describe a run's build with dbt once per chain ([#533](https://github.com/enum-studio/metrics-book/pull/533))
- Start end-to-end stacks where anfra runs several processes ([#532](https://github.com/enum-studio/metrics-book/pull/532))
- Point the host sizing decision at its open issues ([#531](https://github.com/enum-studio/metrics-book/pull/531))
- Follow the Markdown catalog's wiring in its security test ([#526](https://github.com/enum-studio/metrics-book/pull/526))
- Open UDP 443 for HTTP/3 in the VM deploy guide ([#525](https://github.com/enum-studio/metrics-book/pull/525))
- Send a page read's lines that land together as one chunk ([#524](https://github.com/enum-studio/metrics-book/pull/524))
- Keep a plan's binding to the recorded columns with its tag catalog ([#523](https://github.com/enum-studio/metrics-book/pull/523))
- Release 0.5.11 ([#522](https://github.com/enum-studio/metrics-book/pull/522))
- Run the SQL anfra already compiled instead of compiling it twice ([#510](https://github.com/enum-studio/metrics-book/pull/510))
- Make semgrep pass: literal SQL, test code out of the SQL rules, reviewed exceptions ([#483](https://github.com/enum-studio/metrics-book/pull/483))
- Count the tag catalog listener's pool in the recovery test ([#481](https://github.com/enum-studio/metrics-book/pull/481))

## 0.5.11 (2026-12-14)

A warm page read spends less CPU on checks. A masked query's plan proof is
kept with the tag catalog it was proved against, so the same SQL for the same
reader is not proved again until a catalog or policy change. A read works out
its repeated query checks once. The answer warm-up asks each Cerbos question
once, as a request does. Every page's next-day queries are compiled before
00:00 UTC, so the first read after midnight compiles nothing.

Project format 4. To upgrade: `mb upgrade 0.5.11`.

- Ask a warm-up read's Cerbos questions once, as a request does ([#521](https://github.com/enum-studio/metrics-book/pull/521))
- Work out a warm read's repeated query checks once ([#520](https://github.com/enum-studio/metrics-book/pull/520))
- Keep a masked plan's proof with the tag catalog it was proved against ([#519](https://github.com/enum-studio/metrics-book/pull/519))
- Compile every page's next-day read before 00:00 UTC ([#518](https://github.com/enum-studio/metrics-book/pull/518))

## 0.5.10 (2026-12-14)

A page read makes fewer trips to the app database: it checks each dataset's
row policy and catalog once per read, and groups its evidence inserts and
rate limit takes. It asks Cerbos about the page and the reader's datasets in
one check, one round trip fewer before the first query. The timing line
shares time between work running side by side, so a stage is charged only
for what it alone holds up. An impersonated metric read records its query
link rows.

Project format 4. To upgrade: `mb upgrade 0.5.10`.

- Ask a page's own Cerbos decision in one check with the reader's datasets ([#516](https://github.com/enum-studio/metrics-book/pull/516))
- Share a read's time between work running side by side in its timing line ([#515](https://github.com/enum-studio/metrics-book/pull/515))
- Cut a page read's app database round trips ([#514](https://github.com/enum-studio/metrics-book/pull/514))
- Let an impersonated read record its query link rows ([#512](https://github.com/enum-studio/metrics-book/pull/512))

## 0.5.9 (2026-12-13)

A signed-in person can click through pages as fast as they like: a browser
page read now costs one token from its own budget of 240 a minute, instead
of one per dataset from the shared query limit. API keys, MCP, the CLI and
service accounts keep the per-query limit. After a publish, the answer
warm-up reads pages side by side without query rate spacing, so kept answers
are ready in seconds instead of more than a minute. A query is masked by the
tag policies its own catalog digest covers. Tables sort faster.

Project format 4. To upgrade: `mb upgrade 0.5.9`.

- Sort a table's rows on keys worked out once per row ([#509](https://github.com/enum-studio/metrics-book/pull/509))
- Read the answer warm-up's pages side by side, without query rate spacing ([#508](https://github.com/enum-studio/metrics-book/pull/508))
- Open each glass test page with the reader's whole query allowance, after its rail and look.css ([#507](https://github.com/enum-studio/metrics-book/pull/507))
- Pass a caller's own error through the artifact root and served generations ([#506](https://github.com/enum-studio/metrics-book/pull/506))
- Mask a query by the tag policies its catalog digest covers ([#505](https://github.com/enum-studio/metrics-book/pull/505))
- Read Dockerfiles the way BuildKit does in the pin and dbt stage guards ([#504](https://github.com/enum-studio/metrics-book/pull/504))
- Let a signed-in browser click through pages without a 429 ([#503](https://github.com/enum-studio/metrics-book/pull/503))
- Draw the focus ring without look.css and let glass frost the stuck filter bar ([#502](https://github.com/enum-studio/metrics-book/pull/502))
- Restore every lineage table the rollback refusal case clears ([#499](https://github.com/enum-studio/metrics-book/pull/499))

## 0.5.8 (2026-12-13)

A page read spends less time on checks. Its queries share one read of the
runs in force and one decision per policy tag, instead of each query asking
again; every query still confirms, masks and audits its own answer. Audit
inserts no longer wait behind each other. A read whose audit insert fails
is refused at once. A browser tab keeps answers for one reader only, so a
view as someone else never shows under the admin.

Project format 4. To upgrade: `mb upgrade 0.5.8`.

- Start each turn's audit insert at once instead of behind the one in flight ([#500](https://github.com/enum-studio/metrics-book/pull/500))
- Refuse a rollback to an unrecorded lineage target in mb ops ([#498](https://github.com/enum-studio/metrics-book/pull/498))
- Read a page's runs in force and tag decisions once per read ([#497](https://github.com/enum-studio/metrics-book/pull/497))
- Refuse a page read at once when its audit insert fails ([#496](https://github.com/enum-studio/metrics-book/pull/496))
- Keep a tab's answers for one reader, so a view as someone else never lands under the admin ([#471](https://github.com/enum-studio/metrics-book/pull/471))

## 0.5.7 (2026-12-13)

A page opens sooner. A signed-in browser gets a page read's whole answer in
the response, and the stored copy for CSV links is published after it, off
the reader's path. A page screen's code loads as two files instead of
dozens, and its data read is sent first. A page read writes its audit rows
together. Jobs images start faster with precompiled bytecode.

Project format 4. To upgrade: `mb upgrade 0.5.7`.

- Fetch dbt packages on the build host's own platform ([#494](https://github.com/enum-studio/metrics-book/pull/494))
- Send a signed-in browser's page read its whole answer and publish the stored copy after ([#493](https://github.com/enum-studio/metrics-book/pull/493))
- Ship the standard library's and pip's bytecode in the jobs images ([#492](https://github.com/enum-studio/metrics-book/pull/492))
- Compile the emulated core's bytecode natively and give the packages test its own part ([#491](https://github.com/enum-studio/metrics-book/pull/491))
- Load a page screen's code in a few chunks, and send its read first ([#490](https://github.com/enum-studio/metrics-book/pull/490))
- Pass a caller's own error through the published readers unchanged ([#488](https://github.com/enum-studio/metrics-book/pull/488))
- Write a page read's audit rows together and send each answer once its row commits ([#487](https://github.com/enum-studio/metrics-book/pull/487))

## 0.5.6 (2026-12-13)

A page's first read compiles half as much. Every page's default queries are
compiled ahead at start and after each publish, so the first reader skips the
api's own compile, and a series is read together with its comparison window
in one query: the template's profit page plans 9 queries instead of 13. A
reader who asks for an answer the warm-up is already reading joins that read.
A page's code starts downloading as its HTML arrives. The security scanners
pass again apart from orjson, which has no fixed release.

Project format 4. To upgrade: `mb upgrade 0.5.6`.

- Let a reader join a read of the same answer that is already running ([#486](https://github.com/enum-studio/metrics-book/pull/486))
- Compile every page's default read ahead, so a page's first reader skips the api's compile ([#485](https://github.com/enum-studio/metrics-book/pull/485))
- Clone test VM runs from the mirror the VM's own checkout came from ([#484](https://github.com/enum-studio/metrics-book/pull/484))
- Name the answer caches among the tables the backup reader cannot read ([#482](https://github.com/enum-studio/metrics-book/pull/482))
- Clear gitleaks, patch css-what and x/net, and let semgrep read every file ([#480](https://github.com/enum-studio/metrics-book/pull/480))
- Read a series' overlapping windows in one query ([#479](https://github.com/enum-studio/metrics-book/pull/479))
- Read a series and its comparison window in one query ([#478](https://github.com/enum-studio/metrics-book/pull/478))
- Start a page's code as its HTML arrives, not after the app's script runs ([#477](https://github.com/enum-studio/metrics-book/pull/477))
- Leave test fixtures out of three project checks, and give eslint the heap --all needs ([#476](https://github.com/enum-studio/metrics-book/pull/476))
- Never keep the curation screen's answers ([#475](https://github.com/enum-studio/metrics-book/pull/475))
- Load each test page once now that the test image's Chromium ignores network changes ([#474](https://github.com/enum-studio/metrics-book/pull/474))
- Reserve ANFRA_PROCESSES for the core so a project cannot set it ([#473](https://github.com/enum-studio/metrics-book/pull/473))
- Read the ops jobs test's served values from one fixture process per stack ([#472](https://github.com/enum-studio/metrics-book/pull/472))

## 0.5.5 (2026-12-12)

0.5.4 was tagged but never published: its jobs image could not reach the
CDN for the report preview's files. 0.5.5 ships everything in 0.5.4 with
that fixed, and a page's first read after a restart is now warm. At every
api start the warm-up reads the pages of everyone who read data in the last
seven days, one pass per access shape, behind live readers, and reads again
what anfra failed. A line chart sets up its zoom when a mouse first arrives,
and Reset zoom shows after a drag.

Project format 4. To upgrade: `mb upgrade 0.5.5`.

- Fetch the image's preview assets from a jsDelivr mirror when the route fails ([#469](https://github.com/enum-studio/metrics-book/pull/469))
- Back off a failing reader-shapes query instead of rerunning it every look ([#468](https://github.com/enum-studio/metrics-book/pull/468))
- Add a line chart's zoom as a mouse arrives, and show Reset zoom after a drag ([#467](https://github.com/enum-studio/metrics-book/pull/467))
- Warm last week's readers' pages at every api start, and read again what anfra failed ([#466](https://github.com/enum-studio/metrics-book/pull/466))

## 0.5.4 (2026-12-12)

Pages come back sooner after a restart and on first open. Proved answers
are kept across a restart while the same generation is served, still masked
and sealed, and weekly trends are now kept like the rest on DuckDB and
Postgres. The app paints a page as this tab last drew it while it loads,
marked as updating, and drops that copy when the reader's access changes or
they sign out. Each served view tells the warehouse its row count, so joins
filter the fact first. A page read no longer waits on the rate limit, its
connection pools match the api's query slots, and the read's timing counts
audit as the time spent waiting on its audit commit. The test image and
test VM script run more reliably beside other runs.

Project format 4. To upgrade: `mb upgrade 0.5.4`.

- Keep the anfra health check's busy-load test inside the worker's memory ([#464](https://github.com/enum-studio/metrics-book/pull/464))
- Let install hold every test slot instead of refusing beside queued runs ([#463](https://github.com/enum-studio/metrics-book/pull/463))
- Count only the person's query tokens in the report query-limit test ([#462](https://github.com/enum-studio/metrics-book/pull/462))
- Tell Chromium in the test image nothing about network changes ([#461](https://github.com/enum-studio/metrics-book/pull/461))
- Keep the answers of week trends, on DuckDB and Postgres ([#460](https://github.com/enum-studio/metrics-book/pull/460))
- Run test-vm.sh as the checkouts folder's owner when started as root ([#459](https://github.com/enum-studio/metrics-book/pull/459))
- Say in the page plan when a page's compiled SQL is kept ([#458](https://github.com/enum-studio/metrics-book/pull/458))
- Plant the refused styles in an uncompressed sign-in page ([#457](https://github.com/enum-studio/metrics-book/pull/457))
- Ask the goals fold test's queries as a real reader ([#456](https://github.com/enum-studio/metrics-book/pull/456))
- Let the anfra pool pass the outbound-calls security test ([#455](https://github.com/enum-studio/metrics-book/pull/455))
- Pause and run on the queue the installed test container uses ([#454](https://github.com/enum-studio/metrics-book/pull/454))
- Keep answers across a restart, masked and under a MAC, while one generation is served ([#453](https://github.com/enum-studio/metrics-book/pull/453))
- Give test runs every CPU at the lowest weight, and fewer slots while a stack's jobs run ([#452](https://github.com/enum-studio/metrics-book/pull/452))
- Take the rate limit off a page read's path ([#451](https://github.com/enum-studio/metrics-book/pull/451))
- Tell each served view its row count so joins filter the fact ([#450](https://github.com/enum-studio/metrics-book/pull/450))
- Count audit as the time a read waits on its audit commit ([#421](https://github.com/enum-studio/metrics-book/pull/421))
- Keep as many connections open as the api's sized query slots in the pools every read uses ([#415](https://github.com/enum-studio/metrics-book/pull/415))
- Paint a page as this tab last drew it while the app loads ([#402](https://github.com/enum-studio/metrics-book/pull/402))

## 0.5.3 (2026-12-12)

A page's first read after a restart, a deploy or midnight compiles far less.
The stack runs one anfra process per core of anfra's share, at most 8, and
spreads each page's queries across them. Every page's queries are compiled
at boot and again before midnight UTC, and compiled SQL is kept per dataset,
so a deploy recompiles only the datasets whose definitions changed. `cast`,
`date_trunc` and other pure functions no longer stop compiled SQL being kept,
every clock string Postgres reads is refused, and `mb check` warns when one
token stops the api keeping dated SQL. A page read runs its independent work
together, the app starts as soon as its script arrives, and proved answers
are warmed for the heaviest pages after each publish.

Project format 4. To upgrade: `mb upgrade 0.5.3`.

- Key compiled SQL by what each dataset's compile reads ([#448](https://github.com/enum-studio/metrics-book/pull/448))
- Report a paused build lane once per pause, and count it empty only from scans no fork overlapped ([#447](https://github.com/enum-studio/metrics-book/pull/447))
- Run one anfra process per core and spread each page's queries across them ([#446](https://github.com/enum-studio/metrics-book/pull/446))
- Watch an ops job to its own end in the ops jobs security test ([#445](https://github.com/enum-studio/metrics-book/pull/445))
- Allow cast and other pure functions in calendar replay, and refuse every clock string Postgres reads ([#444](https://github.com/enum-studio/metrics-book/pull/444))
- Name to_date, not cast, as the refused call in the SQL reuse warning ([#443](https://github.com/enum-studio/metrics-book/pull/443))
- Warn when an AML token stops the api reusing dated compiled SQL ([#442](https://github.com/enum-studio/metrics-book/pull/442))
- Refuse a default stack memory budget other containers leave below the minimum ([#441](https://github.com/enum-studio/metrics-book/pull/441))
- Compile every page's queries ahead of the reader: at boot and before midnight UTC ([#440](https://github.com/enum-studio/metrics-book/pull/440))
- Load dlt only when a load uses it, and time the exec refusal from its step ([#439](https://github.com/enum-studio/metrics-book/pull/439))
- Run two test slots on a 32 GB VM, and let a measurement take every slot ([#438](https://github.com/enum-studio/metrics-book/pull/438))
- Log which step failed when the api refuses with a 500 or 503 ([#437](https://github.com/enum-studio/metrics-book/pull/437))
- Keep proved answers per reader and warm the heaviest pages first after a publish ([#436](https://github.com/enum-studio/metrics-book/pull/436))
- Settle a page of many charts sooner after its data arrives ([#435](https://github.com/enum-studio/metrics-book/pull/435))
- Start the app when its script arrives, preload /me and /shell, and hold background calls until a page's figure or read ([#433](https://github.com/enum-studio/metrics-book/pull/433))
- Run a page read's independent work together, top block first ([#365](https://github.com/enum-studio/metrics-book/pull/365))
- Report a rollback past the lake as its refusal, and prove the format 3 to DuckLake upgrade end to end ([#362](https://github.com/enum-studio/metrics-book/pull/362))

## 0.5.2 (2026-12-12)

Pages answer from what they already read without compiling again. A cached
answer whose dates are a day or coarser relative period is replayed until
midnight UTC without asking anfra to compile, now for tables with segment
columns too. A repeated Cerbos question is answered from a 10-second store,
the masking tag catalogs are loaded at start and read again on a change
notice, and a page's definition reaches browsers that accept compressed
answers inside its HTML again. Every read is still decided by Cerbos, masked
and audited as before. A project with pages and no `report_preview` account
now gets `preview_account_missing` instead of a failed render.

Project format 4. To upgrade: `mb upgrade 0.5.2`. The format is unchanged, and
the API applies migration 0129 when it starts.

- Carry a page's definition in its HTML for browsers that accept compressed answers ([#432](https://github.com/enum-studio/metrics-book/pull/432))
- Catch adapter switches in the warehouse names test and move dbt rules behind an adapter trait ([#431](https://github.com/enum-studio/metrics-book/pull/431))
- Keep the test VMs' build cache and untagged images under a disk-sized cap ([#430](https://github.com/enum-studio/metrics-book/pull/430))
- Pin the api's host-sized limits in the sync networks security test ([#429](https://github.com/enum-studio/metrics-book/pull/429))
- Refuse pages without the report_preview account by name ([#428](https://github.com/enum-studio/metrics-book/pull/428))
- Replay a table with segment columns without compiling ([#427](https://github.com/enum-studio/metrics-book/pull/427))
- Go on after a failed cap only under caps that already fit the share ([#426](https://github.com/enum-studio/metrics-book/pull/426))
- Refuse a run the test container's cap cannot be set for ([#425](https://github.com/enum-studio/metrics-book/pull/425))
- Cap the test container at the host less what its other containers may use ([#424](https://github.com/enum-studio/metrics-book/pull/424))
- Give the api image test's project an apps.yml so it proves the file is copied ([#423](https://github.com/enum-studio/metrics-book/pull/423))
- Hold the test VM to its slot count with a lock ([#420](https://github.com/enum-studio/metrics-book/pull/420))
- Read the tag catalogs again on a change notice, and warm masking at start ([#419](https://github.com/enum-studio/metrics-book/pull/419))
- Give the API's test Cerbos what a deployed Cerbos gets on a host this size ([#417](https://github.com/enum-studio/metrics-book/pull/417))
- Compress the api's text answers, flushed per piece, never for a request another site could start ([#414](https://github.com/enum-studio/metrics-book/pull/414))
- Replay a day or coarser relative period within its UTC day without compiling ([#412](https://github.com/enum-studio/metrics-book/pull/412))
- Keep a Cerbos answer for 10 s so a repeated question skips Cerbos across requests ([#380](https://github.com/enum-studio/metrics-book/pull/380))

## 0.5.1 (2026-12-12)

Pages, reports, REST, the CLI and MCP answer faster. The HTML carries a
signed-in person's page definition and starts its first read, the api keeps
the catalog graph, the masking tag catalogs and its database connections ready
before the first reader asks, and each governed query compiles once per deploy,
shared across api processes. Alerts blocks are answered inside the page read.
anfra queries pass one fair admission point sized from the host, which also
sizes the api's memory, Postgres and Cerbos CPUs. Every read is still decided
by Cerbos, masked and audited as before.

Project format 4. To upgrade: `mb upgrade 0.5.1`. The format is unchanged, and
the API applies migrations 0126 through 0128 when it starts.

- Read the tag catalogs masking needs before the first reader asks ([#416](https://github.com/enum-studio/metrics-book/pull/416))
- Wait for on-demand renderers and saves in the web tests instead of luck ([#413](https://github.com/enum-studio/metrics-book/pull/413))
- Keep a render's alerts on GET /api/v1/alerts, where the renderer checks them ([#411](https://github.com/enum-studio/metrics-book/pull/411))
- Assert store setup removes a step's old marts entries in the published export test ([#410](https://github.com/enum-studio/metrics-book/pull/410))
- Sort the January 2025 retention golden by months since first order ([#409](https://github.com/enum-studio/metrics-book/pull/409))
- Prove a refused over-share page keeps its stored result ([#408](https://github.com/enum-studio/metrics-book/pull/408))
- Build the memory test's wide rows inside the AQL guard and cut store pages at 2 MiB serialized ([#407](https://github.com/enum-studio/metrics-book/pull/407))
- Draw the SPA's last literal looks from tokens ([#406](https://github.com/enum-studio/metrics-book/pull/406))
- Fix three of main's test reds its CI does not run ([#405](https://github.com/enum-studio/metrics-book/pull/405))
- Keep the api's database connections open between a reader's pages ([#404](https://github.com/enum-studio/metrics-book/pull/404))
- Refuse a window ranked by a masked measure, as a sort is refused ([#403](https://github.com/enum-studio/metrics-book/pull/403))
- Cut the browser's own long tasks on a page load ([#400](https://github.com/enum-studio/metrics-book/pull/400))
- Read max_by, min_by and long-named metrics under masking ([#399](https://github.com/enum-studio/metrics-book/pull/399))
- Let plain mb check run on main again ([#398](https://github.com/enum-studio/metrics-book/pull/398))
- Start a native child's deadline when the child is ready, not when it is spawned ([#397](https://github.com/enum-studio/metrics-book/pull/397))
- Keep the catalog graph loaded, so the first reader after a sync or restart does not read it whole ([#396](https://github.com/enum-studio/metrics-book/pull/396))
- Size a large first load from the host and refuse a missing served run before loading ([#395](https://github.com/enum-studio/metrics-book/pull/395))
- Leave change records out of backups and make recovery advance every change mark ([#394](https://github.com/enum-studio/metrics-book/pull/394))
- Carry a page's definition in a person's HTML and start its first read from it ([#393](https://github.com/enum-studio/metrics-book/pull/393))
- Answer alerts blocks inside the page read ([#392](https://github.com/enum-studio/metrics-book/pull/392))
- Let the retry test own its deadline instead of waiting a real 500 ms ([#391](https://github.com/enum-studio/metrics-book/pull/391))
- Bound the AQL constant scan to a step budget and scan the structured input too ([#390](https://github.com/enum-studio/metrics-book/pull/390))
- Let each parser memory probe case wait as long as its hang guard ([#389](https://github.com/enum-studio/metrics-book/pull/389))
- Consult the session hold only for a cookie whose signature verifies ([#388](https://github.com/enum-studio/metrics-book/pull/388))
- List the two result publication refusals in the refusal code reference ([#387](https://github.com/enum-studio/metrics-book/pull/387))
- Send anfra queries through one fair, host-sized admission point ([#386](https://github.com/enum-studio/metrics-book/pull/386))
- Register the four transport-free imports main added, and keep pg out of the compiled SQL store ([#385](https://github.com/enum-studio/metrics-book/pull/385))
- Refuse a wide AQL constant before anfra builds it, and restart anfra when its worker dies ([#383](https://github.com/enum-studio/metrics-book/pull/383))
- Load anfra's datasets again when anfra restarts while the api runs ([#382](https://github.com/enum-studio/metrics-book/pull/382))
- Time only the page read and /query, never a search or a list ([#381](https://github.com/enum-studio/metrics-book/pull/381))
- Charge a REST answer for the CSV link its reader really gets ([#378](https://github.com/enum-studio/metrics-book/pull/378))
- Answer warm catalog reads from a graph kept under the catalog's change mark ([#377](https://github.com/enum-studio/metrics-book/pull/377))
- Match the timed catalog wiring in the Markdown export security test ([#376](https://github.com/enum-studio/metrics-book/pull/376))
- Send a request's concurrent Cerbos questions in one check, and write a query's decision row during its masking reads ([#375](https://github.com/enum-studio/metrics-book/pull/375))
- Size the oversized-hash restore case to what the sandbox holds without swap ([#374](https://github.com/enum-studio/metrics-book/pull/374))
- Keep the tag catalog while no write it could not see has committed ([#373](https://github.com/enum-studio/metrics-book/pull/373))
- Decide a note's narrow masking once per reader in its security test ([#372](https://github.com/enum-studio/metrics-book/pull/372))
- Store small query answers beside each other under the caps lock's shared mode ([#371](https://github.com/enum-studio/metrics-book/pull/371))
- Import the metric link pattern from its own module in the runner ([#370](https://github.com/enum-studio/metrics-book/pull/370))
- Load a page's chart and Markdown code when its definition arrives ([#369](https://github.com/enum-studio/metrics-book/pull/369))
- Hold a signed-in person's verified credential while nothing it was checked against changed ([#367](https://github.com/enum-studio/metrics-book/pull/367))
- Answer a signed-in reader's Markdown page from the page read ([#364](https://github.com/enum-studio/metrics-book/pull/364))
- Start an open page's read from the HTML ([#363](https://github.com/enum-studio/metrics-book/pull/363))
- Size the api's memory, anfra query slots, Postgres and Cerbos CPUs from the host ([#360](https://github.com/enum-studio/metrics-book/pull/360))
- Compile each governed query once per deploy, shared across api processes ([#359](https://github.com/enum-studio/metrics-book/pull/359))
- Read a signed-in reader's Markdown page blocks side by side ([#358](https://github.com/enum-studio/metrics-book/pull/358))
- Keep the graph layout library out of the startup script ([#357](https://github.com/enum-studio/metrics-book/pull/357))
- Draw a planned linked table without describing its dataset ([#355](https://github.com/enum-studio/metrics-book/pull/355))
- Start mb remote reads without loading httpx's command line ([#354](https://github.com/enum-studio/metrics-book/pull/354))
- Parse each compiled plan once and validate the tag catalog once per page ([#353](https://github.com/enum-studio/metrics-book/pull/353))
- Answer once-read service queries without storing their results ([#352](https://github.com/enum-studio/metrics-book/pull/352))
- Record where each API request's time goes ([#351](https://github.com/enum-studio/metrics-book/pull/351))
- Ask Cerbos each question once per request and write a query's link and decision rows together ([#349](https://github.com/enum-studio/metrics-book/pull/349))
- Send the SPA's scripts and styles compressed ([#348](https://github.com/enum-studio/metrics-book/pull/348))

## 0.5.0 (2026-12-11)

Marts are now tables in DuckLake, the stack sizes itself from the host it runs
on, and pages gain a profit and loss statement. People get Guides, a space of
their own sections, and a project's own frontend can sign each of them in and
read as them.

Project format 4. Run `mb upgrade 0.5.0`, then read "Before you upgrade": the
first run after it rebuilds every mart, and starting the data fresh is the
simplest path. The API applies migrations 0121 through 0124 when it starts.
Migration 0123 builds the masking projection and indexes in the catalog.
Migration 0124 records whether an MCP download is ready.

`mbr run chain --args '{"full_refresh": true}'` rebuilds incremental models
from nothing, and `mbr run` takes `--json`.

Report tables share dataset metadata during planning. The API plans up to four
blocks at once and sends table layouts with the data. KPI tiles load the
previous period's weekly detail when a reader inspects the tile. Repeated
queries can reuse eligible results on projects without row rules. A group of
up to four KPIs over fixed dates reuses an eligible compiled query. The queries
of one report reuse where the catalog places each policy tag, while every
reader still gets their own authorization, masks and audit records.

Interactive reports send small complete answers directly to the browser. A
table's Download CSV button prepares the selected table on demand and checks
that its figures still match. Paginated results and CSV URLs used by custom
drawing scripts still have stored results. MCP writes batches of rows while the
warehouse produces the next batch. An eligible signed-in MCP query can return
its first page and a pending CSV link before the last transaction commits.
A reader that follows the link or asks for the next page waits for publication.
An interrupted writer gives the reader a rerun response.

The web app downloads its startup JavaScript in one file. Opening a report
fetches the account, brand, navigation and page definition while the screen
loads. Tables and figures draw before the chart engine, the Markdown parser or
the custom drawing host arrives: each loads when a block on the page needs it. Returning to a fresh report in the same signed-in tab can display its
cached data without a second report request.

The stack takes the host it runs on. `mb sizing apply` gives jobs and anfra
what the other services leave of the host, less a reserve and any other
containers, past floors that fit an 8 GiB VM; `mb dev up` sizes its own stack
to half the Docker host on every start. `MB_STACK_MEMORY`, `MB_STACK_CPUS` and
`MB_STACK_CPU_MODE` set the budget, `mb sizing show --json` says why each value
is what it is, and `mb sizing set` changes a setting with a diff. Serving gets
8 times jobs' CPU weight and reserved memory, and jobs is the first the host's
OOM killer picks.

anfra moves to 0.25.1. Its DuckDB opens the served marts with community
extensions off, so SQL run through anfra cannot install one, such as shellfs,
which runs shell commands. The served marts need only core extensions, which
anfra links in, so a project changes nothing.

### Before you upgrade


This core refuses a format 3 project until `mb upgrade` moves it to format 4.
The migration rewrites each `materialized:` that was `"{{ 'external' if
target.type == 'duckdb' else 'table' }}"` to `table`, drops the zstd `options`
line the lake no longer needs, renames `partition_by` to `partitioned_by`, and
replaces `transform/macros/generate_schema_name.sql` when it is still the
shipped format 3 text. It rewrites template copies too, and a copy you had not
edited still counts as unedited. It lists a mart whose materialization it does
not recognise, a view or ephemeral mart on duckdb, which `mb check` now
refuses, and a schema macro you edited, rather than guess. The first run after
the upgrade rebuilds every mart, and no rollback reaches a run published
before it.

The simplest upgrade is to start the data fresh: run `mb upgrade`, remove the
build, marts and anfra config volumes together, and run the load and the build
again. Nothing carries the old Parquet runs into the lake. Keep the old anfra
config volume and it still names the last old run as served. That run is not on
the fresh marts volume, so the first chain refuses with `publish.lake_refused`
on `served_generation`, which it rightly does rather than start from an empty
lake. From the release after 0.5.0 the chain checks this before it loads any
source, so the refusal costs seconds, not the loads.

A large project's first full load on 0.5.0 can stop on two fixed limits that
the release after it sizes from the host instead:

- `load.scratch_ceiling`: one pipeline wrote more than 8 GiB of dlt files.
  Set `LOAD_SCRATCH_CEILING_BYTES` above that source's size, with the disk to
  hold it.
- The kernel stops the jobs container at its memory limit while a load opens
  DuckDB: the load's own process already held memory DuckDB did not count,
  such as a large Parquet file's footer. Set `DUCKDB_HEADROOM_BYTES` to leave
  room for it, for example 8 GiB on a 25 GiB `jobs` limit.

Remove both settings once you run the release after 0.5.0: `mb sizing show`
names what it measures for each.

On `duckdb`, a dbt build now locks DuckDB's configuration. A model, hook or
macro that changes a setting with `SET`, `RESET` or `PRAGMA`, such as
`SET TimeZone` or `SET threads`, fails with `the configuration has been locked`:
remove the statement. `SET VARIABLE`, `SET schema`, `SET search_path` and the
profiling pre-hook still work. `mb check` finds this before you deploy.

In the e-commerce template, `fct_ecommerce_high_level__variant_days` is now
incremental on duckdb and writes only the rows that changed. It no longer
holds `is_variant_for_sale` or `abc_grade`: read the first on
`dim_products_base__variants` and the second on the new
`dim_ecommerce_high_level__variant_grades`. A project that installed the
template keeps its own copy and does not change.

Size the stack before you start the upgraded one. Run
`mb sizing apply --to /etc/metrics-book/<project>.sizing.env --env-file /etc/metrics-book/<project>.env --project-name <project> --json`
on the host and add `--env-file /etc/metrics-book/<project>.sizing.env` after
the host env file in your `dc` function; on Dokploy, write
`../files/mb.sizing.env` and name `--env-file .env --env-file ../files/mb.sizing.env`
in the custom command (deploy guides). Until you do, both keep their old limits, 2,560 MiB and 2,048
MiB with 2 CPUs each. Anfra's limit is now `MB_ANFRA_MEMORY` and
`MB_ANFRA_CPUS` when you set them, and `MB_JOBS_CPUS` joins `MB_JOBS_MEMORY`.
An `MB_JOBS_MEMORY` you set still wins; remove it to let the host size `jobs`.
The API gets two CPUs when the effective stack budget is eight CPUs or more.
Smaller budgets get one API CPU. Set `MB_API_CPUS` to pin it explicitly.

`LOAD_DISK_FLOOR_BYTES` is renamed `BUILD_DISK_FLOOR_BYTES`, since the floor
now guards the lake's build steps as well as a load. A value you set under the
old name is ignored and the 2 GiB default applies, so move it to the new name
before you upgrade.

Each time `jobs` or `serve_init` starts, and each time a root `mbr` runs in the
jobs container, it removes anything a build step made directly in the marts
volume's root under an older version, before any step runs, and logs what it
removed. No release wrote anything there, so a volume that only Metrics Book used
loses nothing. A start that finds such an entry it cannot remove still refuses
unless the host's `fs.protected_hardlinks` is 1, as it did before.

A page at `pages/guides.yml` must move. The path `guides` now opens the
Guides overview, as `book` opens the Metrics Book, so `mb check` and
`mb build` refuse a page there with `pages.reserved_path`. Move the page to
another path, for example `pages/team/guides.yml`. Pages under
`pages/guides/` are not affected.

### Builds

- A dbt build on duckdb no longer runs out of memory in the jobs container.
  DuckDB kept memory it had freed, about 800 MiB in the sample at scale 1,
  outside the budget it reports, so a build at its full budget reached the
  container's limit and a busy host killed it. The jobs image now sets
  `DUCKDB_JE_MALLOC_CONF`, so DuckDB returns freed memory at once.
- DuckDB's budget is the jobs container's limit less `DUCKDB_HEADROOM_BYTES`,
  default 1 GiB, where it was the smaller of 60% and the limit less 1 GiB. A
  larger `MB_JOBS_MEMORY` now goes to DuckDB: `8g` gives it 7 GiB, not 4.8.
  The default 2,560 MiB still gives 1,536 MiB. A headroom below 512 MiB, or
  one that leaves DuckDB less than 512 MiB, stops the build with
  `build.duckdb_headroom`.
- The duckdb benchmark (`mb ops bench`) builds in a DuckLake folder of its own
  inside its scratch space, even when `LAKE_URI` names the live lake, and
  removes it when it ends. Before, it failed after its work with a permission
  error on the lake folder
  ([#361](https://github.com/enum-studio/metrics-book/pull/361)).

### Pages

- A `profit_and_loss` block draws a profit and loss statement from your
  metrics: lines added and taken off down to the bottom line, subtotals,
  nested lines that fold, a column per month, the period's total, each line's
  share of a base line such as net sales, and its change on the comparison
  period. `mb check` proves a total or a group against its sum in
  `metric_tree.yml` and refuses one that does not add up. The ecommerce
  template's Profit page opens with one, in place of the daily costs table.
  Subtotals show bold over a rule and the bottom line alone on a light tint,
  so colour means only better or worse. `ratio: true` lines show a governed
  rate such as gross margin with its change in points, and `section` lines
  open each part of the statement with a bold heading.
  [Pages](/docs/guides/pages/) shows how to write one.
- A page that holds a `statement` block prints as a document when exported as
  PDF: a masthead with the logo, title, period and issue date, every table row
  in its declared order with the header repeated on each page, empty sections
  and columns left out, and a footer from the new brand key
  `statement_footer` with "Page X of N".
- On a phone the profit and loss statement reads as a list: each line's label
  on the left and its amount on the right, the change under it, and section
  headings that stay in view while their lines scroll.
- A Home key number shows in its compact form (€1.2m) on one line at every
  width, with the exact value as its title.

### For people

- **Guides.** `/guides` holds 13 guides for the people who use a setup, in
  five sections: Get started, Metrics Book, Read the numbers, Plan ahead and
  Keep track. The Metrics Book is now one section of Guides. A page at
  `pages/guides.yml` must move (Before you upgrade).
- **Your space replaces All teams** for a person signed in as themselves:
  sections of their own saved items, in their order, with Move, Rename and
  Remove on desktop and phone. Any block of a live dashboard can be added to
  it with its filters kept, and it draws live there. Resources gains Pages,
  every page the reader may open. `mb saved space` prints the space. Saved
  items keep the order people saw.
- Something a person saved or pinned that they may no longer open shows one
  grey "No longer available" card under the name they saved it with, and a
  Remove button. It looks the same whether their access changed or the item
  was deleted, so it says nothing about which.

### Sign-in

- Google and Microsoft sign-in now ask which account to use. Before, Google
  signed in with the browser's default account, so a person signed in to
  several Google accounts could not choose the one that has access.

### For custom frontends

- **A project's own frontend can sign each person in.** `access/apps.yml`
  declares it: name, exact redirect URIs, browser origins and scopes among
  `metrics:read`, `profile` and `offline_access`. It signs in with the
  authorization code flow and PKCE, the person approves on the consent page,
  and its token reads `/api/v1` as that person, with their roles, row rules
  and masking, audited as theirs. It is refused at MCP, the admin reads and
  the ops routes. `mb check` refuses an unsafe declaration with an `apps.*`
  code. [Build your own frontend](/docs/guides/build-your-own-frontend/)
  shows the full sign-in.
- Each release publishes two npm packages at its own version, with
  provenance: `@metrics-book/client`, the typed `/api/v1` client the web app
  uses, and `@enum-studio/tokens`, the look. The client calls with a session
  cookie, or with a `token` function for a declared app or a service account,
  which it sends as `Authorization: Bearer` and never with the cookie.
  [Build your own frontend](/docs/guides/build-your-own-frontend/#use-the-typed-client)
  shows it.
- A declared app's token that holds `profile` reads `GET /api/v1/me`: the
  signed-in person's own profile, the same answer their session gets. The
  OpenAPI document lists the `oauth2` scheme with `profile` for that route.
  The person's own pins, saved items, recents and home choices, and every
  personal write, stay with their own sign-in: a browser session or the CLI.
- A declared app can end its own grant at the token revocation endpoint
  (RFC 7009), `POST /api/auth/oauth2/revoke`, which the authorization server
  metadata names as `revocation_endpoint`. Send `client_id` and either token
  as a form; the whole grant ends, as ending the connection under Settings
  does, and the answer is an empty 200 whatever the token. A token from a
  grant that already ended, or a rotated refresh token, ends nothing. Other
  clients are refused with `invalid_client`, as RFC 6749 section 5.2 names a
  client the server cannot authenticate.
- At the token and revocation endpoints, a request from a declared app's
  page must name that app's own `client_id`, once: one naming another app,
  another kind of client or none is refused with `origin_refused`, so one
  app's page can neither refresh nor end another app's grant. A page that
  sent another app's `client_id`, or none, reached the endpoint before.
- The authorization server metadata answers a declared app's origin with
  CORS, so a browser app can discover the endpoints with a standard OAuth
  library. It answered no browser on another origin before.
- A declared app's page calls `GET /api/v1/me`, `POST /api/v1/query` and the
  other routes its token may use from its own origin. Those routes refused
  any request whose `Sec-Fetch-Site` was not `same-origin`, a bearer token's
  included, so a browser app on another origin or port got 403. The rule
  guards only the session cookie.
- `access/apps.yml` takes `http://[::1]` as loopback at start, as `mb check`
  and the typed client already did.
- `examples/ecommerce` declares no app. The custom frontend example ships its
  declaration in `examples/custom-frontend/apps.yml`, to copy into the
  project a local stack runs: its plain http addresses would stop a stack
  served over https.
- `@metrics-book/client` sets `detail.error` for every refusal code of the
  API, a rate limit's included, and resolves
  `@metrics-book/client/openapi.json` inside the repository's workspace too.

### Monitoring

- A kit render run (`mb kit preview`) reports under its own job name,
  `kit_preview`, and the rendered Gatus configuration lists it. It reported as
  `unknown` before. The CLI's list of job names had missed it since the job
  shipped in 0.1.3, and the security test that compares that list with the
  runner's jobs had been failing since then.

### Security

- The agent eval grader's file phase fails when anything changed the graded
  project while it ran. Since 0.3.0
  ([#235](https://github.com/enum-studio/metrics-book/pull/235)) the phase
  checked a writable copy, so a file check that ran the agent's dbt Jinja could
  rewrite a file before another check read it, and the phase passed a project
  it should fail. The grader now records each path's inode, mode, size,
  modification and change time before the phase and compares them after. A
  change fails the phase with `a file check changed the graded project` and
  the paths, even one that restored the bytes. `.git` and the `transform/`
  folder itself are read-only, so git and dbt write nothing in the graded
  copy. Only a misclassified check could do this: no shipped file check runs
  agent Jinja. Checks that read copies of their own, outside the graded
  project, are tracked in
  [#312](https://github.com/enum-studio/metrics-book/issues/312).
- A masked field no longer reads as untagged while a catalog sync lands. Two
  reads decided policy tags in several catalog queries: the recheck of a
  stored answer (a stored page, its CSV, a download link, a page export's
  release) and the masking of a note's or budget's narrow. A sync that
  committed between those queries could move a tag where neither query saw
  it, and the field was sent in the clear although both catalogs mask it.
  Both reads now take the tag catalog from one repeatable-read snapshot, and
  the connection is released before Cerbos decides
  ([#346](https://github.com/enum-studio/metrics-book/pull/346)).
- anfra moves to 0.25.1, whose DuckDB opens data sources with community
  extensions turned off, so SQL that runs through anfra can no longer install
  one, such as an extension that runs shell commands. The served marts need
  only the `parquet`, `icu` and `core_functions` extensions, which are built
  into anfra's DuckDB, so projects change nothing and no number moves. The
  serving trust check also refuses a data source path that would turn
  community extensions back on
  ([#356](https://github.com/enum-studio/metrics-book/pull/356)).

### For contributors

- The outbound-calls security test passes again. It failed since the profit
  and loss statement and the custom frontend work added seven imports it did
  not know, none of which calls the network. Each is now allowed by file and
  symbol, and the OpenAPI contract builder rebuilds a responses map instead of
  deleting from it
  ([#329](https://github.com/enum-studio/metrics-book/pull/329)).
- The metric values security test expects what the custom frontend work
  decided: the cross-site rule guards the session cookie, not a bearer token,
  so an API key's values GET from another site is answered as that key's
  service account. A cookie sent beside a Basic, bare Bearer or invalid key
  `Authorization` header is refused with 401 before any query
  ([#347](https://github.com/enum-studio/metrics-book/pull/347)).
- The agent eval environment test states the DuckLake extension folder: without
  `MB_DUCKDB_EXTENSION_DIR` the eval process gets exactly the allowed names, and
  with it only that one more. It failed on every run since the CLI tests began
  setting the folder
  ([#350](https://github.com/enum-studio/metrics-book/pull/350)).
- Migration `0125_saved_item_block_check_form` writes the saved item block
  check as `>= 1 and <= 512`, which prints the same after a dump and restore,
  so the restore drill's schema comparison passes again. The rule is
  unchanged
  ([#366](https://github.com/enum-studio/metrics-book/pull/366)).
- The generated `/api/v1` types moved to `packages/client/src/schema.d.ts`.
  `pnpm --filter @metrics-book/client gen:api` writes them, and the web app's
  `gen:api` runs the same command. The warehouse provider is now a literal
  union, the same type without the import from the runner.

- The goals security test of a withheld window passes again. It was red
  since 0.1.3: anfra 0.25.0's compiler v2
  ([#204](https://github.com/enum-studio/metrics-book/pull/204)) reads net
  sales in one scan of the reader's own rows, which the row-plan verifier
  proves, so the refusal the test expected no longer came. Nothing leaked: a
  row-ruled reader got their own countries' total. The test now reads net
  sales by the calendar date, a join no row rule reaches, so the verifier
  refuses the window however anfra compiles it, and it checks the route too.
  A new test pins that a row-ruled reader's net sales come from their own
  countries' rows alone.
- The test that recompiles every `unique()` join shape against anfra records
  a shape as refused only when anfra refuses it (`query_invalid`). Before, any
  failed `docker exec`, under load too, read as a refusal, and the test failed
  as if anfra had changed. Another failure is tried again, then fails the test
  with what docker and anfra printed.

## 0.4.1 (2026-12-10)

The first published release of everything listed under 0.4.0. The v0.4.0 tag
was pushed, but its release checks stopped before anything was published:
ESLint ran out of memory linting the whole repository. Nothing of 0.4.0 reached
PyPI or the image registry, so upgrade from 0.3.x straight to 0.4.1 with
`mb upgrade 0.4.1`, and read 0.4.0's "Upgrading" section below first.

### For contributors

- The release lint step gets an 8 GB heap. Typed lint of the whole repository
  had grown past Node's default of about 4 GB.

## 0.4.0 (2026-12-10)

Pages get new blocks: a pivot, a map and entity tabs. Tables sort, label and
choose their dataset. Metric formats follow Excel's section rules and can show
a status chip. The status colours are now one family. A note's narrow values
are masked like every other data exit.

Project format 3, unchanged, so the project files need no migration. This is a
minor version because `mb check` and the API now refuse some pages and formats
that 0.3.2 accepted: "Before you upgrade" lists each one with its fix.
`mb upgrade 0.4.0` moves the core line and the Cerbos pin, and `mb fmt` moves
each report's 0.3.0 kit block to kit 0.5.0. The API applies migration 0120
when it starts.

### Before you upgrade

Run `mb check` on 0.4.0 before you deploy. A project that passed 0.3.2's check
can fail it for these reasons, each with its fix:

- **A page in a `[name]` folder needs its entity page.**
  `pages/products/[product]/orders.yml` without `pages/products/[product].yml`
  used to be served as a plain page at its literal path, with no entity
  filter. Now `mb check` and `mb page add` refuse it with
  `pages.subpage_orphan`, and the API refuses to start with a catalog that
  holds one. `mb upgrade` cannot fix this. Add the entity page, or move the
  file out of the `[name]` folder; the refusal's suggestion names the move.
  ([#245](https://github.com/enum-studio/metrics-book/pull/245))
- **A page over 40 queries is refused before deploy.** The API already refused
  to read such a page with `page.too_many_queries`. Now `mb check` says so
  before deploy, with the same code. Move the blocks its suggestion names to a
  sub page. ([#243](https://github.com/enum-studio/metrics-book/pull/243))
- **A table no single dataset can answer is refused** with
  `pages.table_dataset`. One dataset must hold a table's rows, label and every
  column. Split the table, or declare the columns in the dataset the
  suggestion names.
  ([#243](https://github.com/enum-studio/metrics-book/pull/243))
- **A metric format no renderer reads is refused** with
  `semantic.format_invalid`: one that cannot be parsed, has more than four
  sections, uses an unknown bracket such as `[Red]`, or has a section no value
  can reach. Before, such a format printed a wrong label without a warning.
  Use the format the suggestion gives.
  ([#254](https://github.com/enum-studio/metrics-book/pull/254))
- **A write can be refused for masking.** See Security below, and read
  `mb check`'s `policy_tags` warnings after upgrading.
  ([#266](https://github.com/enum-studio/metrics-book/pull/266))
- **Run `mb fmt` after upgrading.** It moves each report's 0.3.0 kit block to
  kit 0.5.0 and refreshes each report's palette block for the new status
  colours. `palette.report.stale` names the reports that still need it.

The ecommerce template passes `mb check` on 0.4.0 with none of these.

### Security

**Who can now get a 403.** A reader or writer without a policy tag can now be
refused on a note's narrow. The narrow is the value a note or budget is
attached to, such as a market. The refusal applies when that narrow is set by
a dimension carrying a policy tag the person may not unmask.
- A filter on a masked narrow key is refused with `masked_field_filter`, or
  `masked_field_denied` when the tag's rule is `deny`.
- A reader's row rule on a masked narrow key is refused the same way. A
  record's history answers it like a missing record, so a match and a miss
  look the same.
- Before this release, such a reader saw the narrow value as written.
  ([#266](https://github.com/enum-studio/metrics-book/pull/266))

**Which writes are affected.** Two kinds of write can now be refused for a
writer without the tag, with the same two codes:
- a budget split by a tagged dimension;
- a note narrowed by a tagged dimension.

The refusal comes before the row rule is checked, so it says nothing about
which values the rule allows. A write that passed on 0.3.2 can fail on 0.4.0.
A budget refusal for a period another record holds now names that record by
id, grain and dates, never by value.

**What readers see.** On the page, `GET /api/v1/records/<type>`, MCP and the
PDF export, a masked narrow value is shown as a query shows that dimension: a
`sha256` narrow equals the chart's value, and a `deny` or `null` narrow is
left out while the note stays. Each record lists what it masks in
`masked_fields`, and the read's `audit_event` records the tags unmasked and
masked. A dimension with no `reads` edge now takes every tag of its model, so
masking reaches further than before.

**How a project checks itself.** `mb check` gives two warnings:
- `policy_tags.narrow_by_tagged`: a record type's `attach.narrow_by` names a
  dimension carrying a policy tag;
- `policy_tags.split_by_tagged`: a budget's `split_by` names a breakdown bound
  to one. The budget publishes its split value as `_split_value`, which the
  project must tag itself.

Both are warnings and neither fails the check. A project with neither warning
has no write the masking refusal can reach. The ecommerce template has none.

**Every API route was checked for a credential again.** The test that walks
every `/api/v1` route and proves it refuses without a credential stopped
running in 0.3.2. An endpoint count before it was pinned one short, and the
count failed first. Every route was walked for this release and refuses
without a credential, as before, except the token download and the render
exchange, which are public by design. The walk is now its own test, so a count
can't hide it again.
([#274](https://github.com/enum-studio/metrics-book/pull/274))

**Pinned images.** Cerbos moves to 0.58.0, which fixes two HIGH findings in
its Go dependencies. The project anfra image installs the Debian `libzstd1`
security fix. anfra's own binaries still carry a `golang.org/x/net` finding
that no anfra release fixes yet. It is bounded by anfra being reachable only
from the API. ([#253](https://github.com/enum-studio/metrics-book/pull/253))

### Pages

- **Entity pages can have tabs.** A product page at `/pages/products/P-1` can
  have Orders and Returns tabs, each read for product P-1. A sub page takes
  its parent's parameter and dimension, and Cerbos decides it together with
  its parent. The page read's audit names the tab served. Refusing a sub page
  whose parameter conflicts with its parent, and the agent-facing output for
  page families, come in 0.5.0.
  ([#245](https://github.com/enum-studio/metrics-book/pull/245))
- **A pivot block** shows one metric across two dimensions, each cell shaded
  by its value, with a metric picker and totals that are queried, never
  summed. A pivot draws at most 200 rows, 30 columns and 50,000 cells, and
  says where it was cut.
  ([#242](https://github.com/enum-studio/metrics-book/pull/242))
- **A map block** draws places on a world basemap by latitude and longitude.
  It is sized and coloured by a governed metric, with points, heatmap and
  cluster views, a comparison period and links to entity pages. It reads up to
  5,000 points; anonymous readers get 2,000 and are told so.
  ([#255](https://github.com/enum-studio/metrics-book/pull/255))
  - **A PDF export waits for each map to draw.** An export with any block
    still loading fails with `preview_block_not_drawn`, naming up to 8 blocks
    by place and kind, instead of printing it.
    ([#273](https://github.com/enum-studio/metrics-book/pull/273))
- **Tables** sort by a declared column, show a label beside the key, keep
  their own sort and search per block, name the dataset that answers them, and
  draw text and date metrics.
  ([#243](https://github.com/enum-studio/metrics-book/pull/243))
- **`mb check` counts the page plan.** It refuses a page over the API's limit
  of 40 queries with `page.too_many_queries` before it is deployed, and names
  the blocks to move to a sub page. The API's limit is unchanged.
  ([#243](https://github.com/enum-studio/metrics-book/pull/243))
- **A PDF export of a page with a trend renders again**, with the same notes
  the signed-in reader sees on the page.
  ([#263](https://github.com/enum-studio/metrics-book/pull/263))

### Metrics

- **Metric formats follow Excel's section rules.** A format can have up to
  four sections, with conditions such as `[>=2]`. A section can name a status:
  `[status:better|warning|worse]` shows its label as a chip in the kit's
  status colour. `mb check` refuses a format no renderer reads. Before this
  release, only the first section was read, so a level format printed the
  wrong label. ([#254](https://github.com/enum-studio/metrics-book/pull/254))
- **`mb check` warns when a `unique()` list comes from another fact**
  (`semantic.unique_source_other_fact`). When a metric such as average daily
  spend is broken down by a dimension several facts share, anfra can list
  another fact's dates. The warning names both facts. It prints a
  `with_relationships` pin only where anfra is shown to clear the warning with
  it. Where no single pin fixes it, it says why and suggests nothing. The
  check follows anfra's pick through many-to-many joins and walks. It was
  compared with anfra's compiled SQL on 322 join shapes and 7,101 random
  datasets, and every pin it printed cleared in anfra.
  ([#264](https://github.com/enum-studio/metrics-book/pull/264),
  [#271](https://github.com/enum-studio/metrics-book/pull/271))
- `metrics.money_endings` docs and the template copy rename say `_local`
  wherever they describe a currency code.
  ([#251](https://github.com/enum-studio/metrics-book/pull/251))

### Design kit

- **The status colours are one family.** Better, warning and worse, with their
  soft grounds, are derived by one rule in every core palette and in every
  palette that extends one. `mb brand theme` no longer writes them.
  ([#260](https://github.com/enum-studio/metrics-book/pull/260))
- **A change under a status is quiet.** A tile that shows a text status gives
  its change in muted words, such as "1 level worse than last year", with no
  arrow or colour.
  ([#260](https://github.com/enum-studio/metrics-book/pull/260))
- **A change that rounds to zero is neutral.** A "€0.00" change shows no
  arrow, no colour and no sign.
  ([#265](https://github.com/enum-studio/metrics-book/pull/265))
- **The dark logo keeps its palette's colour** and passes contrast on a dark
  surface in every core palette. A project with only a dark logo builds; its
  light logo comes from the core, recoloured.
  ([#265](https://github.com/enum-studio/metrics-book/pull/265))
- Bottle's warning chip uses the shared amber.
  ([#256](https://github.com/enum-studio/metrics-book/pull/256))
- The kit is version 0.5.0: 0.4.0 added the status chip (#254), and 0.5.0 the
  derived status colours (#260).

### For contributors

- The light gate checks that every function and view a migration creates is
  known to restore.
  ([#269](https://github.com/enum-studio/metrics-book/pull/269))
- The light gate refuses a migration missing from a pinned chain list. A PR
  that adds a migration also runs the ops-upgrade and sync-schema security
  tests in Docker.
  ([#267](https://github.com/enum-studio/metrics-book/pull/267),
  [#268](https://github.com/enum-studio/metrics-book/pull/268))
- The UI contrast check skips disabled controls, as WCAG allows, and the phone
  check reads only the page declaration.
  ([#257](https://github.com/enum-studio/metrics-book/pull/257))
- A CI job builds the page preview bundle on every pull request.
  ([#263](https://github.com/enum-studio/metrics-book/pull/263))
- Report and kit previews render the same pixels on every run. Both Chromium
  launches raster on the CPU, redraw whole tiles and turn off glyph hinting,
  and a test pins both flag lists.
  ([#270](https://github.com/enum-studio/metrics-book/pull/270),
  [#272](https://github.com/enum-studio/metrics-book/pull/272))
- The light gate runs the `unique()` check against its recorded anfra join
  shapes, and the fast suite runs its seeded fuzz.
  ([#271](https://github.com/enum-studio/metrics-book/pull/271))
- The impersonation security test reloads its own Cerbos explicitly, so it
  passes where file watches don't cross a Docker bind mount.
  ([#275](https://github.com/enum-studio/metrics-book/pull/275))
- A PR that adds or changes an API route, a page block's planner or an import
  in `apps/api/src/http` runs every `apps/api/src/http` security test before
  it is sent. ([#274](https://github.com/enum-studio/metrics-book/pull/274))
- `/api/v1/cache` is recorded in the threat model as a rule-5 exception: it
  makes no Cerbos decision and writes no audit, because it returns only a
  digest that reads no data.

### Site

- The product pages are rewritten for readers new to them: each opens with the
  reader's problem and what they gain, and files, commands and code follow as
  proof. ([#247](https://github.com/enum-studio/metrics-book/pull/247))

## 0.3.2 (2026-12-09)

Money metrics can end in `_local`, and KPI labels can keep their own case.
Project format 3, unchanged, so a 0.3.x project needs no migration:
`mb upgrade 0.3.2` moves its core line, and `mb fmt` moves each report's kit
block to kit 0.3.0.

### Metrics

- **A money metric can end in `_local`,** as the naming standard says for a
  local-currency amount read with a `currency_code` column, such as
  `total_net_sales_excl_vat_local`. `metrics.money_endings` accepted only a
  three-letter currency code after `_excl_vat` or `_incl_vat`, so it refused
  that name. Any three letters still pass, so a project that used a
  workaround such as `_lcy` keeps passing and can rename at its own pace.
  ([#248](https://github.com/enum-studio/metrics-book/pull/248))

### Design kit

- **KPI labels can keep their own case.** `fonts.labels.kpi_case` in the
  brand file takes `none` or `upper`, like `case`, and applies to KPI tile
  labels only; every other label follows `case`. Left out, nothing changes.
  ([#241](https://github.com/enum-studio/metrics-book/pull/241))
- **The kit is version 0.3.0.** `mb fmt` replaces a report's 0.2.0 kit block
  with the 0.3.0 one.
  ([#241](https://github.com/enum-studio/metrics-book/pull/241))

### Site

- The own-UI page is rewritten for readers new to it: what you can build on
  the APIs, and how that compares with embedding a BI tool or building on the
  warehouse. ([#238](https://github.com/enum-studio/metrics-book/pull/238))

## 0.3.1 (2026-12-09)

A fix for restoring backups taken on 0.3.0. Project format 3, unchanged from
0.3.0, so a 0.3.0 project needs no migration: `mb upgrade 0.3.1` moves its core
line only.

### Backups

- **A backup taken on 0.3.0 restores again.** Restore refused every backup
  whose database held `connector_grant_live`, the function migration 0118
  added for connector writes, because the function was missing from restore's
  inventory of known definitions. Restore now skips it like every other known
  function, and the restore inventory's security test names it.
  ([#244](https://github.com/enum-studio/metrics-book/pull/244))

### For contributors

- The templates and verify test shards pass on main again: their fixtures
  follow format 3 and the metric values reply that #220 changed, and `mb check`
  starts a check that needs no Git on a host without Git.
  ([#239](https://github.com/enum-studio/metrics-book/pull/239),
  [#240](https://github.com/enum-studio/metrics-book/pull/240))
- The site's preview images show the current app.
  ([#244](https://github.com/enum-studio/metrics-book/pull/244))

## 0.3.0 (2026-12-09)

Project format 3: every dbt model has one name. Claude and ChatGPT now stay
connected for up to 30 days, a project can run its own frontend on the
published API, and marts whose model sets an alias are served again in
projects that declare policy tags. To upgrade: `mb upgrade 0.3.0`.

### Before you upgrade

This core refuses a format 2 project until `mb upgrade` moves it to format 3.
`mb upgrade 0.3.0 --dry-run` shows the diff first, and the upgrade applies all
of it or none. The migration renames each of the project's own aliased models
to its alias, so every relation in the warehouse keeps its name: it moves the
SQL file, deletes the `alias:` line, and rewrites every `ref()`, unit test
`model:`, staging adapter and `fill:` edit that named the old model.

It lists what it leaves for the agent: an alias set in a model's SQL or in
`dbt_project.yml`, one it cannot apply safely, and each template whose copies
carry an alias. For each template it lists, run `mb templates install <id>`,
which replaces every copy you have not edited. The ecommerce template renames
eight models this way. Then run `mb check`.

The API applies migrations 0117 to 0119 when it starts.
([#233](https://github.com/enum-studio/metrics-book/pull/233))

### dbt models

- **A model has one name.** An alias gave a model a second name: the
  warehouse, AML `table_name` and every query used the alias, while the
  catalog, lineage and `mb check` used the model's name. `mb check` refuses a
  project model whose `alias:` differs from its name (`models.one_name`), with
  the rename that passes. The SQL standard and the model skill say to choose
  one short, precise name within 51 characters.
  ([#233](https://github.com/enum-studio/metrics-book/pull/233))
- **The ecommerce template sets no alias.** Eight models take their former
  alias as their name, such as
  `stg_orders_base__sample_ecommerce_refund_lines` and
  `int_ecommerce_high_level__find_line_unit_costs`. Their tables keep their
  names. ([#233](https://github.com/enum-studio/metrics-book/pull/233))
- **Aliased marts are served under policy tags.** In a project that declares
  policy tags, every query, page, CSV and alert on a mart whose model set an
  alias was refused, because the lineage record named the model and the plan
  read the alias. The record now keeps the relation each mart is served as,
  and the API checks and masks an aliased mart by its model's recorded columns
  and tags. A relation no run in force recorded is still refused.
  ([#225](https://github.com/enum-studio/metrics-book/pull/225))

### Connectors

- **Claude, ChatGPT and Claude Code stay connected for up to 30 days.** They
  dropped the connection after an hour, because the resource metadata did not
  list `offline_access` and so no refresh token was issued. A connector now
  outlives the browser session that approved it and asks for one Reconnect 30
  days after the sign-in that connected it. Sign out everywhere, a password
  reset, a revoke or a disabled client still end it at once. The CLI is
  unchanged. ([#215](https://github.com/enum-studio/metrics-book/pull/215))
- **"My connected apps" opens with "Connect an app",** with numbered steps
  for Claude, ChatGPT, Claude Code, Cursor, Codex and the command line. Home
  links there until a person has connected an app.
  ([#215](https://github.com/enum-studio/metrics-book/pull/215))
- **A connector's writes use its live grant.** The database functions behind
  record writes, alert follow-ups and team alert changes accept a connector
  whose consent stands and whose refresh token is live, as well as a browser
  session. The browser and the CLI still write only on their own session.
  ([#224](https://github.com/enum-studio/metrics-book/pull/224))

### Your own frontend

- **`shell.yml` gets a `ui` block.** It turns the web app off
  (`enabled: false`), turns off sections (`sections: {off: [catalog, goals]}`),
  and points link kinds at the project's own frontend. `mb check` validates
  it and `mb shell` edits it.
- **Off sections are not served,** and the web app hides them from the
  sidebar, home, search and the command menu. Sign-in, `/docs` and every
  `/api` route are always served.
- **Every link carries `link_target`,** and alert emails and Slack messages
  resolve links the same way.
- **The contract is published** at `GET /api/v1/openapi.json` and
  `GET /api/v1/brand.schema.json`. A new guide, "Build your own frontend",
  shows what a custom frontend can and cannot do.
  ([#227](https://github.com/enum-studio/metrics-book/pull/227))

### For contributors

- The API test setup names why it cannot start, such as a test database that
  recorded a renumbered migration, instead of a bare Vitest error.
  ([#234](https://github.com/enum-studio/metrics-book/pull/234))
- The agent eval grader checks its file phase on a copy with its own Git
  repository, so the house style evals pass again.
  ([#235](https://github.com/enum-studio/metrics-book/pull/235))
- A design for DuckLake marts on the duckdb warehouse is in
  `docs/specs/2026-12-09-ducklake-marts.md`.
  ([#232](https://github.com/enum-studio/metrics-book/pull/232))

## 0.2.2 (2026-12-09)

Project format 2. To upgrade: `mb upgrade 0.2.2`.

- Let a shell page entry name its sidebar icon ([#229](https://github.com/enum-studio/metrics-book/pull/229))
- Expect mb init's model folder READMEs in the anonymous sample check ([#228](https://github.com/enum-studio/metrics-book/pull/228))
- Show the current app in every picture on the site ([#226](https://github.com/enum-studio/metrics-book/pull/226))
- Narrow a period annotation's notes by breakdown name, and prove notes stay out where they must ([#223](https://github.com/enum-studio/metrics-book/pull/223))
- Signal the main thread in the upgrade fault driver ([#222](https://github.com/enum-studio/metrics-book/pull/222))
- Show a tab's last answers at once, fresh for a window the project sets ([#221](https://github.com/enum-studio/metrics-book/pull/221))
- Show annotations wherever a metric is read, and on the charts they belong to ([#220](https://github.com/enum-studio/metrics-book/pull/220))
- Serve the brand's favicons at the site root ([#218](https://github.com/enum-studio/metrics-book/pull/218))

## 0.2.1 (2026-12-09)

The first published release of project format 2, with the C library patched
in every image. It carries everything in 0.2.0, which was tagged but never
published: the release scan found CVE-2026-136270 in its images. Project
format 2. To upgrade: `mb upgrade 0.2.1`.

### Before you upgrade

From 0.1.x, read [0.2.0's notes](/docs/changelog/#020-2026-12-09) first.
This core refuses a format 1 project until `mb upgrade 0.2.1` moves it to
format 2, and the migration lists what is left for the project's agent to fix.

### Security

- **glibc patched against CVE-2026-136270** (HIGH) in the api, jobs and
  anfra images: `libc6` and `libc-bin` 2.41-12+deb13u6, from Debian's signed
  security archive.
  ([#214](https://github.com/enum-studio/metrics-book/pull/214))

## 0.2.0 (2026-12-09)

Not published: install 0.2.1, which carries all of it.

Project format 2: the design kit's warnings become refusals, so every page,
report and custom block a project's agent writes is held to the kit, and
text fields get an edge people can see. To upgrade: `mb upgrade 0.2.1`.

### Before you upgrade

This core refuses a format 1 project with "run mb upgrade". `mb upgrade 0.2.1`
moves it to format 2 on a copy and applies all of it or none;
`mb upgrade 0.2.1 --dry-run` shows the diff first. The migration:

- moves the palette's `input` colour, the edge of text fields, selects and
  checkboxes, to the nearest colour at its hue that reaches 3:1 on `surface`.
  On the default palette that is 1.53:1 to 3.00:1 in light and 1.65:1 to
  3.06:1 in dark;
- rewrites a font size or space literal that is exactly a kit token to that
  token, counting rem and em at 16 px;
- writes the palette, look and kit blocks into every report;
- lists what is left for the agent: every kit refusal it could not fix, an
  input colour with no passing shade, dark grounds out of order, and every
  file that is not UTF-8. It never guesses a colour.

Run `mb check` after the upgrade and fix what the migration listed. A project
with a symlinked report, block or palette is refused and left unchanged.
([#202](https://github.com/enum-studio/metrics-book/pull/202))

### Design kit

- **Kit warnings are refusals at format 2.** `mb check` refuses a palette's
  `input` below 3:1 on `surface` (`palette.contrast.input`), dark grounds
  that do not grow lighter (`palette.grounds.order`), a literal where a kit
  token belongs (`kit.literal.*`), a palette role used for the wrong property
  (`kit.role.property`), the kit's composition rules (`kit.compose.*`), and a
  report, block or page that is not UTF-8 (`kit.file.encoding`).
- **Some stay warnings:** a foreign look or kit block, ink below 7:1, and a
  stale kit variant.
  ([#202](https://github.com/enum-studio/metrics-book/pull/202))

### For contributors

- **A project format change below 1.0 ships as a minor version**, such as
  0.1.3 to 0.2.0. From 1.0 on it needs a major one; `release.py check-tag`
  enforces both. ([#210](https://github.com/enum-studio/metrics-book/pull/210))

## 0.1.3 (2026-12-09)

Password sign-in for organisations without a sign-in provider, pipelines
ready for production-sized loads with columns kept out of the warehouse,
partial dbt builds, test details in the catalog, and the design kit across
the app. Project format 1. To upgrade: `mb upgrade 0.1.3`.

### Before you upgrade

Run `mb check` after the upgrade. Three changes can refuse what 0.1.2
accepted, and each refusal names what to change. A fourth sets a new limit.

- **Name every computed field in a query.** Queries now compile with anfra
  0.25's AQL compiler v2, which refuses a computed field it cannot name,
  such as a constant or a metric passed through `relative_period`. `mb check`
  points at each one in a report; the API answers 400 `invalid_query`. No
  number changes.
  ([#204](https://github.com/enum-studio/metrics-book/pull/204))
- **Keep `${` out of warehouse settings and credentials.** anfra now reads
  `${NAME}` as an environment reference, so the runner refuses a value that
  holds it (`data_source_environment_reference`).
  ([#204](https://github.com/enum-studio/metrics-book/pull/204))
- **A look may declare at most 16 font faces** (`brand.font_too_many`).
  ([#206](https://github.com/enum-studio/metrics-book/pull/206))
- **A pipeline package stops after 360 minutes** unless its new
  `pipeline.yml` sets another timeout.
  ([#207](https://github.com/enum-studio/metrics-book/pull/207))

### Sign-in

- **Email and password sign-in.** Turn it on with
  `sign_in: {providers: [password]}`. Nobody signs up and the stack sends no
  email: an admin invites an address and hands over a one-time link from
  `mb access password-link`, which lives 24 hours and also resets a
  forgotten password. Wrong guesses make an address wait longer each time,
  and a browser that signed in before is never held up by someone else's
  guessing. ([#162](https://github.com/enum-studio/metrics-book/pull/162))
- **Sign-in, consent and device pages use the look's font**, shipped in the
  brand image, so the build stays offline.
  ([#206](https://github.com/enum-studio/metrics-book/pull/206))

### Pipelines and builds

- **Large sources load without running out of memory.** dlt's working files
  live on disk instead of in memory, capped by `LOAD_SCRATCH_CEILING_BYTES`
  and `LOAD_DISK_FLOOR_BYTES`. A load past either stops before anything is
  published. ([#207](https://github.com/enum-studio/metrics-book/pull/207))
- **Leave out or pseudonymize columns before they load.**
  `pipelines/<package>/pipeline.yml` names them per resource; neither the
  clear value nor a dropped column reaches the warehouse or a backup.
  Pseudonyms are keyed HMAC-SHA256 under a new generated secret,
  `PIPELINES_PSEUDONYMIZE_KEY`. The same file sets a package's timeout,
  buffer sizes and workers, and `mb check` validates it.
  ([#207](https://github.com/enum-studio/metrics-book/pull/207))
- **Build only part of the dbt project.** A chain takes dbt's own selection,
  for example `mbr run chain --args '{"select": "fct_orders+"}'`, including
  `state:modified+`, and serves every model it skipped from the current
  generation. DuckDB for now; other warehouses refuse a selection.
  ([#196](https://github.com/enum-studio/metrics-book/pull/196))
- **Smaller, faster DuckDB builds.** Runs skip the dbt_project_evaluator
  package, and marts are written as zstd Parquet: the sample's marts went
  from 85.5 MB to 52.9 MB. The performance standard gains a Builds section
  for agents. ([#191](https://github.com/enum-studio/metrics-book/pull/191))
- **anfra 0.25 with AQL compiler v2.** Every pinned total, daily and golden
  answer is unchanged.
  ([#204](https://github.com/enum-studio/metrics-book/pull/204))

### Catalog

- **What each dbt test checks.** On a model's Tests tab each test folds out
  with its description, its rule, what its severity does, the latest run's
  failing row count and message, and its SQL where the project publishes
  model SQL. `mb model tests` prints the same.
  ([#205](https://github.com/enum-studio/metrics-book/pull/205))
- **Describe a model folder with a `README.md`.** The models screen shows
  its first paragraph and the folder's page the whole README. `mb check`
  warns about a folder without one.
  ([#171](https://github.com/enum-studio/metrics-book/pull/171))
- **The metric card reads top to bottom**: what the metric is and why it
  matters, how it is counted, how to use it, then reference details.
  ([#182](https://github.com/enum-studio/metrics-book/pull/182))
- **Dataset descriptions render as Markdown**, as metric cards do.
  ([#180](https://github.com/enum-studio/metrics-book/pull/180))
- **Reports left the Resources menu.** They stay in the sidebar's Reports
  tree. ([#165](https://github.com/enum-studio/metrics-book/pull/165))

### Design kit and the app

- **The app's buttons, tables, focus rings and charts come from the kit**,
  so a report looks like the app beside it. On a phone, controls are 44 px
  tall and chip rows scroll sideways.
  ([#203](https://github.com/enum-studio/metrics-book/pull/203))
- **See a page before calling it done.** `mb kit preview` draws a page or
  report at 375, 768, 1280 and 1920 pixels in light and dark, saves the
  PNGs, and checks contrast, text size, zoom, overflow, tap targets and chart
  labels. `--specimen` shoots every kit component and the sign-in page.
  ([#170](https://github.com/enum-studio/metrics-book/pull/170),
  [#206](https://github.com/enum-studio/metrics-book/pull/206))
- **Open a list card or row from anywhere on it.**
  ([#166](https://github.com/enum-studio/metrics-book/pull/166))
- **A KPI tile's graph shows the value under the pointer**, by touch and
  keyboard too. ([#168](https://github.com/enum-studio/metrics-book/pull/168))
- **One calm notice when a page can't show its numbers**, with the details
  for admins, instead of an error in every block.
  ([#181](https://github.com/enum-studio/metrics-book/pull/181))
- **`mb brand preview` adds a sheet of every colour role** with its
  contrast. ([#206](https://github.com/enum-studio/metrics-book/pull/206))
- **The kit is version 0.2.0.** Reports made with 0.1.2 keep working, and
  `mb fmt` replaces their kit block.
  ([#179](https://github.com/enum-studio/metrics-book/pull/179))

### For contributors

- **A full check run replays green checks whose inputs are byte-identical**,
  and the full run keeps every security test while the rest moves to
  releases. ([#183](https://github.com/enum-studio/metrics-book/pull/183),
  [#200](https://github.com/enum-studio/metrics-book/pull/200))

## 0.1.2 (2026-12-08)

Project format 1. To upgrade: `mb upgrade 0.1.2`. Nothing in a project has to
change by hand: every new check is a warning, and every new setting keeps
today's look when it is left out.

### Design kit for a project's agent

- **One vocabulary for reports and custom blocks.** Every size, space,
  corner, shadow, face and colour is a `--mb-` token, named as Material 3 and
  Apple name theirs. `mb fmt` writes the project's values into each report as
  a look block, and custom blocks get the same tokens. `mb help kit` has a
  crosswalk to Material 3 and Apple.
  ([#122](https://github.com/enum-studio/metrics-book/pull/122),
  [#128](https://github.com/enum-studio/metrics-book/pull/128),
  [#131](https://github.com/enum-studio/metrics-book/pull/131),
  [#133](https://github.com/enum-studio/metrics-book/pull/133),
  [#138](https://github.com/enum-studio/metrics-book/pull/138))
- **The app's components in every report.** `kit.css` holds twelve
  components, such as KPI tiles, tables, trends, buttons and notices, in the
  project's look. `mb fmt` writes it into each report, and
  `mb kit components --json` lists each one with its markup.
  ([#144](https://github.com/enum-studio/metrics-book/pull/144))
- **The app draws its KPI tiles from the same kit.** KPI tiles, their change
  pills, notices and section titles in the app now come from `kit.css`, so a
  report's tile looks like the dashboard beside it. Figures are semibold with
  tabular digits.
  ([#160](https://github.com/enum-studio/metrics-book/pull/160))
- **Warnings where a report skips the kit.** `mb kit check` and `mb check`
  warn on a literal value that should be a token, a palette role used for the
  wrong property, and weak palette contrast, each with a suggestion that
  passes. The core palettes' field edges now reach 3:1.
  ([#135](https://github.com/enum-studio/metrics-book/pull/135))
- **Warnings on a crowded page.** `mb check` warns when a dashboard row holds
  more than eight KPI tiles, or a page has more than one glow or primary
  button. ([#163](https://github.com/enum-studio/metrics-book/pull/163))

### Brand and house style

- **A house style without CSS.** The rail can fill the current row, use
  larger items and size the logo from 12 to 32 pixels, which also sizes the
  logo in the sign-in corner. Tooltips can be inverse, a gradient strip can
  run across the top, and section numbers and KPI tiles take more styles.
  ([#136](https://github.com/enum-studio/metrics-book/pull/136),
  [#141](https://github.com/enum-studio/metrics-book/pull/141),
  [#145](https://github.com/enum-studio/metrics-book/pull/145))
- **Glass.** `material: glass` frosts what floats over the page: the stuck
  filter bar, menus, popovers and the phone top bar. Under the default,
  `solid`, the phone top bar is now solid in the page colour.
  ([#149](https://github.com/enum-studio/metrics-book/pull/149))
- **The core's logo is the filled tile** in light and dark, as on
  metricsbook.io. A project's own logo is untouched.
  ([#151](https://github.com/enum-studio/metrics-book/pull/151))
- **A light-only project keeps a dark rail dark**, and `mb check` measures
  its dark colours and dark logo.
  ([#139](https://github.com/enum-studio/metrics-book/pull/139))

### Sign-in

- **A brand panel with your photo or video.** `sign_in` takes an eyebrow,
  headline and line over the palette's dark colours, or over a photo and a
  silent looping video. `pause_button: false` leaves out the video's pause
  button, and `inset: none` draws the panel edge to edge. The logo now sits
  only in the page's corner, never on the panel, and the headline scales with
  the panel's width.
  ([#141](https://github.com/enum-studio/metrics-book/pull/141),
  [#147](https://github.com/enum-studio/metrics-book/pull/147),
  [#148](https://github.com/enum-studio/metrics-book/pull/148),
  [#150](https://github.com/enum-studio/metrics-book/pull/150),
  [#154](https://github.com/enum-studio/metrics-book/pull/154))
- **Declare the sign-in options in `stack.yml`.**
  `sign_in: {providers: [microsoft, oidc]}` shows exactly those buttons, in
  that order, and the api refuses to start when a declared option has no
  client or a client is set for an undeclared one. A project without the
  block keeps today's behaviour, with a warning at start. `mb help sign_in`
  explains it.
  ([#127](https://github.com/enum-studio/metrics-book/pull/127))
- **A development stack with no provider shows a plain sign-in form.**
  ([#137](https://github.com/enum-studio/metrics-book/pull/137))
- **`mb brand preview` draws the sign-in page as it looks.**
  ([#125](https://github.com/enum-studio/metrics-book/pull/125))

### Fixes

- **Two development stacks on one machine no longer sign each other out.**
  On plain http the session cookie's name carries the port. https is
  unchanged. ([#129](https://github.com/enum-studio/metrics-book/pull/129))
- **The PyPI page shows the README with its pictures.**
  ([#134](https://github.com/enum-studio/metrics-book/pull/134))
- **A project with a large page catalog builds its images.** The page and
  report catalogs reach the api image as files, not build arguments, which
  Linux caps at 128 KiB.
  ([#157](https://github.com/enum-studio/metrics-book/pull/157))
- **`mb marts build` loads a project's seeds before its models**, so a mart
  that reads a seed builds and `mb marts compare` can run.
  ([#158](https://github.com/enum-studio/metrics-book/pull/158))

## 0.1.1 (2026-12-07)

Project format 1. To upgrade: `mb upgrade 0.1.1`. Nothing in a project has to
change by hand.

### Security

- **The API refuses casts to array catalog types.** In 0.1.0 the plan wall
  refused a cast to `regclass`, `regrole` and the other `reg*` types and to
  `xml`, but not to their array types, such as `'{pg_class}'::_regclass`. A
  definition that casts to one could read catalog names on Postgres. It needed
  a definition merged through a reviewed pull request, so callers could not
  write it themselves. The wall now refuses the array types too.
- **`mb check` refuses model SQL that reads beyond its arguments.** A model
  field's or dataset dimension's raw `@sql` that calls a setting, session,
  catalog, file or sequence function, or casts to a `reg*` or `xml` type, is
  refused as `semantic.raw_sql_reads_beyond_arguments`, before it can run in
  the warehouse. The list is the API's plan wall list, so the two cannot
  drift. Read such a value in a dbt model instead.
  ([#116](https://github.com/enum-studio/metrics-book/pull/116))

### Pages

- **A trend can draw its own window.** `window: 13` with `grain: month`
  shows the 13 months ending with the page period's last day, whatever the
  filter bar holds, so a monthly trend under month to date no longer draws one
  point. A month trend now compares with the same months a year earlier
  whenever the page compares, and its comparison line and the Markdown
  export's heading say "Last year" or "Previous period". No metric number
  moves. ([#119](https://github.com/enum-studio/metrics-book/pull/119))

### Sign-in and brand

- **Sign-in looks like the app.** Pill buttons, the shared tokens and the
  project's fonts and radii, in light and dark, with a picture of a person's
  agent answering beside a rising chart from 1024 pixels wide. The page no
  longer shows CLI commands.
  ([#120](https://github.com/enum-studio/metrics-book/pull/120),
  [#121](https://github.com/enum-studio/metrics-book/pull/121))
- **`mb brand theme` makes one coherent theme for light and dark** from one or
  two brand colours, with Material 3 tonal palettes placed in OKLCH. Every
  brand gets the same contrast, and a colour that fails is refused with the
  nearest one at the same hue that passes. `mb help brand` explains it.
  ([#120](https://github.com/enum-studio/metrics-book/pull/120))

### For a project's agent

- **`mb help preview`** and a new section of the project's `AGENTS.md` block
  tell an agent to run the stack and check every screen it changed in a
  browser, at four widths in light and dark, before calling it done.
  `mb upgrade` writes `.claude/launch.json` for Claude Code.
  ([#120](https://github.com/enum-studio/metrics-book/pull/120))

## 0.1.0 (2026-12-06)

The first release. Project format 1.

Install the CLI with `uv tool install metrics-book`, then run `mb init <name>`
to make a project pinned to core 0.1.0. The [quickstart](/docs/quickstart/)
runs the whole stack on your machine with the e-commerce template. The core
images are `ghcr.io/enum-studio/metrics-book-api:0.1.0` and
`ghcr.io/enum-studio/metrics-book-jobs:0.1.0`, for amd64 and arm64, with SBOM
and provenance attestations. The release workflow signs them with cosign;
[verify a released core image](/docs/deploy/#verify-a-released-core-image)
shows the command.

### What 0.1.0 includes

- **The data path.** dlt pipelines load your sources, dbt transforms them, and
  the marts land in DuckDB, or in Postgres if you choose it.
- **Governed metrics.** anfra holds the metric definitions in your project's
  git repository. Every data request is decided by Cerbos before it reaches
  anfra and is written to an audit log, whether it comes from the web app, the
  CLI, MCP or a service account.
- **One API with an MCP connector.** Claude, or any MCP client, searches the
  catalog and queries governed metrics. The `mb` CLI reads the same catalog
  and data remotely with a person's device login or a service account.
- **People access and team curation.** Admins assign roles and curate teams in
  the People screen or with `mb access` and `mb curation`. Every change is
  audited.
- **Column policy tags and masking.** A project declares its own tags in
  `access/policy_tags.yml`. Tagged columns are masked at every exit unless
  Cerbos lets the reader unmask the tag.
- **Pages.** Project-defined pages, entity views, reusable blocks, records and
  actions, previews, presentation mode, and exports to PDF, PowerPoint and
  Markdown. Notifications reach people by email and Slack.
- **Syncs.** Send a published mart to another tool under the same access
  decisions and audit, with tagged columns masked unless the sync unmasks them.
- **Fast pages.** A report page reads its data in one planned request, top of
  the page first. A governed query compiles once, and a repeated query is
  answered from memory, still decided by Cerbos, audited and masked for its
  reader.
- **Guides for readers.** The docs explain the app to the people who use it:
  [finding your way](/docs/use/find-your-way/), dashboards, metrics, goals,
  budgets, alerts, hidden values and asking your agent.
- **Operating tools.** Monitoring and alerts, backups with a restore proof,
  `mb ops`, and read-only deployment checks with `mb verify-baseline` and
  `mb verify`.
- **The e-commerce template.** Sample data, models, metrics and pages,
  labelled as sample data everywhere they are copied and removable with
  `mb templates remove ecommerce`.
- **Built for agents.** Every command takes `--json`, a refusal carries a
  stable code and a suggestion that would pass, and a change across several
  files shows as a diff with `--dry-run`.

### Known limits

- BigQuery and Snowflake are [early access](/docs/deploy/warehouses/), not
  supported warehouses.
- The VM guide has end-to-end coverage on DuckDB and Postgres. The Dokploy,
  Coolify and Railway guides have not yet been run on live accounts.
- There is no Kubernetes chart.
- `mb build` does not verify image signatures. Run `cosign verify` yourself.
- anfra's compiler and query runner are closed binaries from Holistics. The
  stack reaches anfra through one module.

### From a project made before 0.1.0

Cerbos now starts again by itself after the Docker daemon restarts, on a host
reboot or a Docker update. Its image keeps the project's policies in
`/config/policies` in its own read-only root instead of a mount. A project made
from an unreleased core needs `mb upgrade` and `mb build`, then once `docker
compose up -d --force-recreate --renew-anon-volumes cerbos`, then `docker
compose up -d`. Without that one step, compose carries the old container's
`/policies` mount over and stops with `invalid reference format`. `mb dev up`
takes the step by itself and lists `containers/cerbos` under `changed`.
