# Apps with their own backend are declared in git, and denied unless given

`apps/<name>.yml` declares a tool that has its own backend: its screens, what a
person can do there and which roles may. The
[dated spec](../specs/2026-12-23-apps-and-their-contracts.md) records the whole
design. This page holds the decisions of the parts that are built.

Built so far: the file, its checks, its policies, the compiled catalog, `@metrics-book/app`,
the starter, and `mb apps list`, `show`, `new`, `feed` and `verify`. In the api: the token, the reads,
the routes for work and people, the apps in `/shell`, the page's `frame-src` and `APP_ORIGINS`. In the
web app: the frame, the bridge and the entries in the navigation. In the runner: the feeds job. An app
opens, reads, gives its tables back and says what waits for people, which the inbox page lists. What it
accepts is sent as an action is ([Calling outside APIs from an action](connections.md)).

## Decision

- **Denied unless given.** A permission is held by the roles its file lists.
  `admin` is not exempt, as with actions. A role list that is missing, empty or not
  a list gives nobody, in the policy and in the compiled catalog.
- **Cerbos decides, with the file as its input.** Three resource kinds ship with
  every project: `app` (`open`), `app_permission` (`hold`) and `app_service`
  (`set_work`, `list_people`, `read`). The first two allow people only. The third
  allows only the service account the app's file names, whatever its roles are.
- **`viewer` is the role everyone has.** The channel, domain and anonymous rules
  already read it so. A `sensitive` permission is refused for it.
- **The folder is reviewed like `access/`.** `apps/` and `handlers/` need an owner in
  `CODEOWNERS` once they hold a file or a submodule. Both are in the definition digest.
- **Syncs ask for the owner only when the folder is in the commit.** A project from
  before the folders keeps its `CODEOWNERS`, and so its activation. `mb check` looks at
  the protected base and the change, each in its own Git tree. The api looks at the parent
  and the merged tree. `mb build` also looks at the folder on disk, because the image
  copies it. Any entry counts: a file, a link or a submodule. Only `apps/` and
  `handlers/` are treated so (`owners_when_present` in `definition-paths.json`).
- **`mb upgrade` writes owners above a project's rules, and only for what it holds.** The
  last match wins in `CODEOWNERS`, so a line added below could take a file from its
  reviewer. It writes in the file GitHub reads, the first of `.github/CODEOWNERS`,
  `CODEOWNERS` and `docs/CODEOWNERS`, and starts one only for a project with none: a new
  `.github/CODEOWNERS` would silence the owners in the others. A project with more than
  one is told, and a person merges them. The owner is that of the `/access/` rule, else
  of the rule for that file, and never a placeholder. With neither, nothing is written. A folder the project
  lacks, or one with only the `.gitkeep` that `mb init` made, gets no line, so upgrading
  asks no new activation of a project with syncs for folders it does not use.
  `mb check` reports a missing owner of `apps/`, `handlers/` and `shell/` only. Stops
  being right when GitHub gives an earlier rule precedence over a later one.
- **A new folder's owner is one the protected branch already names.** Otherwise one
  change could add an app and name its author as the reviewer. The base must also own
  its `CODEOWNERS` file. A folder that the base holds without an owner counts as new.
  Ownership is read at the protected branch's last commit, not where the change
  started, and a change that adds a folder must hold that commit. Without a protected
  base, such as in a shallow checkout, `mb check` cannot tell. It warns, and the guide
  gives the order: owner first, folder second. It also warns in a project below the
  repository's root, whose `CODEOWNERS` GitHub does not read.
- **An error stops the build as well as the check.** `mb build` runs the same rules
  when it compiles the catalog, so an app that `mb check` refuses is never served.
  Only the two rules that need git or `CODEOWNERS`, and the one that looks for the
  policies, are the check's alone.
- **One name, one owner.** An app shares its name with no connection, pipeline or
  frontend, compared as secrets are named. `records` is taken as well as `goals`: a
  feed loads into `raw_<app>`, and `raw_records` holds the published records.
- **An app shares its origin with no other app and no frontend.** A browser lets pages
  of one origin read each other. The api refuses to start with one on the host of
  `PUBLIC_BASE_URL`, on any port, because a browser sends a host's cookies to all of them.
- **The origin is a public host on the default port.** The sender that will deliver
  operations and read feeds takes nothing else, so a port is refused in git and not
  at the first send.
- **Only the web app's own shell names an app.** The catalog keeps the entries out of
  the shell's pages and their places beside, so a search, an export and an assistant
  still read pages alone. `GET /api/v1/shell` puts them back for a person's own browser
  session, and only the apps and screens they may open. On an open demo it puts back those
  that take guests for a visitor.
- **Opening needs a permission held, not `open` alone.** A project can narrow
  `app_permission` with a rule of its own. Someone left with none sees no app.
- **`APP_ORIGINS` replaces an app's origin where the catalog is loaded.** Everything after
  reads one origin: the token's audience, the policy, the shell and the version. The
  operator sets it, and it passes the rules of the file.
- **`CONNECTION_ORIGINS` moves where the sender sends, and a queued send is bound to it.**
  With no origin for any connection an action may call, its binding is the files' alone, as
  before. Otherwise it also covers those connections' origins, so an api and a sender that
  hold different values send nothing. Once set it names every connection, since one left
  out would be sent to production. The sender reads the variable from its own environment
  and admits one origin for an operation, never one a caller passes. A value it cannot read
  sends nothing. A token address on the connection's own origin moves along; one on a login
  service's host stays. No rule of the files keeps two connections off one origin, so none
  holds the variable to it. It would stop being right if the api and the sender could no
  longer be configured apart.
- **One audit row when a person opens an app, and one when what they hold changes** (`open_app`,
  `app_permissions_changed`), not one for each token. `app_visit_record` writes the visit and its
  row in one transaction before the token is signed. The key of a visit has the person, since the
  browser makes its id, and the part, since each part or view has permissions of its own: a page
  with two parts would otherwise change its permissions with every token. The row holds the
  session and when it was opened: the same id from another session, or a day later, is another
  opening, so an id that is used again hides none for longer. The nightly retention job deletes
  the visits opened over a day ago (`app_visit_prune`). They are in no backup. A refused token
  still has a row each time, bounded by the tokens a minute.
- **`/apps/*` is the section `apps`, apart from `pages`.** A project can have its own apps in
  our navigation and none of our pages. Off means no entry, no card, 404 and no token.
- **A name nobody may open costs what an unknown one does.** Each token asks Cerbos about
  every app of the project, so a long answer says nothing. Stops being right when a project
  has so many apps that the question is slow.
- **Tokens have a limit a person, 120 a minute over all apps.** The operator sets
  `MB_APP_TOKENS_PER_MINUTE`. It is counted under the id `app_token:<person>` in the bucket
  of the queries, as downloads are, because a bucket of its own needs a migration.
- **The document loads again once when its policy blocks an app.** The menu follows an
  access change at once and the policy cannot. The tab remembers the origin and version it
  did that for, and never forgets them, so an app cannot make it go round.
- **A page says hello before its `load` event ends.** The shell cannot tell a late hello
  from the next page's early one. Where the browser reports a closed port, a late page
  loses its port when it goes.
- **A page says over its port that it leaves.** One that is left before it has loaded has no
  `load` event, so the next page's looked like its own and the old title stayed. The word
  closes nothing by itself: the shell waits for the next page's hello or load, or an app
  whose server draws its pages would blink at each press. Stops being right when every
  browser reports a closed port.

- **The package is two entries and one file.** `person` and `need` for the server, `connect`
  for the page, and `vectors.json`. It uses `jose`, the library that signs our tokens. A call
  the shell does not answer yet is not in the package: it comes when it works, and only the
  guide says what is planned.
- **The hello carries the file's words for the permissions.** The app's server refuses by
  name and knows no label. The page gets the labels from the shell, so nobody copies them
  into the app, where they would grow apart from the file.
- **The vectors need no clock.** A good one lives until 2100, so a check in any language runs
  them as they are. A check that also limits a token's whole life would refuse them. Those
  under `cookies` are judged by their age, so each names the time to set the clock to. The
  keys that signed them were thrown away. A token is stored in three parts, because secret
  scanners take a whole one for a leaked credential.
- **The app's manifest names one `protected` address.** `mb apps verify` needs a route to
  ask, and a route of the app's own is a better proof than one made for the question.
- **`mb apps verify` proves the signature check alone.** It holds no key of ours, so each of
  its tokens is wrongly signed. The rest is proven by the app's tests on the vectors.
- **`mb apps new` writes the file, and the app only with `--starter DIR`.** An app usually
  lives in a repository of its own. `DIR` is refused inside the project's own folders. The
  copy takes `@metrics-book/app` from a file, since npm does not have it. The wheel carries the files of `examples/app-starter` by
  name (`assets/public_documents.py`), and no copy of them is in the source.
- **`mb apps new` names the feed's secret and does not require it.** The starter gives its
  orders as a feed, so `secrets.yml` gets `SOURCES__<APP>__TOKEN`. An app is declared before
  it runs: a required name without a value would fail the project's secrets check until then. The feeds
  job says when it is missing.
- **A feed of the package pages on a change number.** The app gives rows above a number, and
  the package refuses two with the same one, since a page could end between them. It keeps
  no state. An app that cannot number its changes answers the wire itself.
- **`mb apps feed` counts rows and adds nothing up.** A declaration does not say whether a
  number is a total, a price or a share, and a wrong sum would be a governed one. It asks
  for the domain, because that decides who reads the numbers.
- **`mb apps feed` writes files once.** A feed declared later gets yml files of its own
  beside the first ones, so nothing that was shaped by hand is rewritten.
- **`mb dev up --app` is not remembered.** Each start says it again, so a stack never opens
  an app from a machine by surprise.
- **Record reads have a limit a person, 600 a minute.** The web app's own pages share it: one
  chart with notes is one read. It is counted as the tokens are.

## An app's own session

- **The cookie is the newest token** (`session` and `mb.session` of `@metrics-book/app`). An app that
  draws its pages on its server cannot send a header with a link, so it needs a cookie. Holding the
  token there needs no secret of the app's, no store and nothing new signed, and a right is never
  older than the token. Stops being right when a token no longer fits in a cookie, 4 KB: the browser
  then keeps none, and the page goes on with the header.
- **Two minutes at most, decided by the maintainer on 24 December 2026,** with 30 seconds of clock skew
  either way. The cookie is taken for 90 seconds after its token was made, by the app server's clock,
  as long as the token in the header is. A clock 30 seconds behind makes that two minutes. The page
  trades 45 seconds after it asked for the last token, and gives a trade 10 seconds. So one lost
  trade costs nothing while the clocks agree. Where the server's is 30 seconds ahead, the cookie is
  over 15 seconds after a lost trade, and the next page is drawn again. It must not grow to hide
  a slow one.
- **The browser drops it when the server would refuse it,** so 90 seconds after the trade at the
  latest. The server counts from when the token was made, so a kept copy ends as well.
- **The page says whom it was drawn for** (`drawnFor`), and nothing asks whose the cookie is. With two
  tabs open the cookie may have become another person's since the page was drawn. A page that was
  drawn for the token's person is shown before its trade is answered: the server knew them by a
  cookie that was good a moment ago.
- **A page that is told to forget names whom it knew** (`Mb-Person`), and the server leaves the cookie
  of anyone else. So a tab the last person left open does not sign out the next. A page drawn for nobody
  has no name to send and drops whatever is there: the next page is then loaded once more.
- **It is refused in a view, before a token is asked for.** A view runs the same script on the app's
  origin, and its refusals would drop the cookie of the whole app. `mb.session` asks for the
  actions first, which a view has none of and the shell answers by itself.
- **An `Origin` that is there must be the app's own, also on a read.** That is more than a change
  needs. It costs a page of the app nothing, since a browser sends none with its reads, and it
  closes a web socket, which is a GET.
- **A page that was drawn for nobody is loaded again once,** as one drawn for someone else is. An
  app that draws on its server has nothing to show before that. The page remembers in the tab's
  storage that it did, so it cannot go round.
- **A refusal ends the session and a fault does not.** Metrics Book's codes of a fault are listed in
  `browser.ts`, so a code of its nobody thought of ends it. The app's own server is judged by its
  status, 401 and 403 alone, since a proxy before it answers in words of its own.
- **The shell tells the apps of a sign-out before it asks for it,** over a `BroadcastChannel`, since
  the button stands on another screen than the app. Where the message is lost, the 2 minutes hold.
- **The starter does not use it.** Its page asks for everything with `mb.fetch`, which is simpler and
  is over within 90 seconds.

## Reads

- **A read is a page's table.** The api plans it with the page planner and runs it through
  the query service. One path decides, scopes, masks and records both, so the two cannot
  grow apart. Stops being right when a read needs what no table can show.
- **Masked unless listed is one narrowing of one function.** A read sets `app_read` on the
  principal, and `decideTags` asks Cerbos only about the tags the file lists. Nothing
  after it knows of apps.
- **The semantic layer knows nothing of apps.** The query service sees a principal and
  queries, as for a page.
- **The server's key alone answers as the service account.** A night's job needs numbers
  and has no person. The answer says whose numbers it holds, in `for`, and the SDK refuses
  another's for a person.
- **A limit of its own, a person and an app, counted by query.** 30 a minute, half the
  person's query rate, so one app cannot use all of it. A read of metrics from two datasets
  counts twice. Two apps together can still use it all.
- **Refused calls are counted too,** at ten times that limit, and a minute's first refusal
  is recorded and no later one. So a loop cannot fill the audit log. An app's server is
  counted for each person whose live token it holds.
- **The app's server has a total, taken after the person's count.** 1200 calls a minute for
  one service account, with a key or a key pair: four people at their own limit of 300. A
  person's calls past their own limit take nothing from it, so one person's loop does not
  stop the app for the others, short of the key's ceiling of ten times the total. An API key's 120 a minute would have, so declared reads do not count
  against it. Stops being right when an app serves more people at once than the total holds.
- **`mb check` holds a read to a table's rules.** Every name exists, and each metric's
  dataset holds the rows and filters. It does not compile the AQL: a definition anfra
  refuses is refused where every other definition is.
- **A metric's page names the apps that read it,** to who the shell shows an app: a person's
  own browser session. An agent reads the files in git.

## Pausing

- **By name alone.** `paused` has one row a name, because `mb check` keeps an app and a
  connection from sharing one. The database cannot know which names git declares, so the api
  refuses an unknown one and the table refuses a name no file can have.
- **Only `access_pause` writes it,** with the audit row in the same transaction. The roles that
  read it can only read. Pausing what is paused writes nothing, an audit row neither, so the
  first reason stands: to change it, resume and pause again, which the audit then shows.
- **Other people get a name, never an address or the reason.** They read it in the navigation
  and in an action's refusal, and can ask that person. `apps.paused` names nobody, because the
  web app hands it on to the app's page, and a service account is told no name. The reason is
  written for those who can read Access or the audit log, and may say what a suspicion is.
- **An open page goes, and the shell says so.** The frame is the app's own page and can still
  talk to the app's server, so leaving it in place would let it send. The paused screen says
  that what was not saved is lost, also where the app never told of unsaved changes, since the
  shell cannot know.
- **Access asks Cerbos which roles give a permission.** It asks what the token route asks,
  `open` on the app and `hold` on the permission, about every role the file or the workspace
  names. So a project's own rule shows: one that refuses a role takes it off the line, and one
  that allows a role the file does not list puts it on.
  - Each person who holds the role is asked about as themselves, with that role alone and then
    with all their roles. Where all of them have the permission the line says how many. Where
    some do, it says "some of them", and where none does the role is left out. A role nobody
    holds is asked about for a person without attributes and reads "nobody yet".
  - One read makes about 2,000 checks, on some 1,000 holders in a project whose apps fit one
    check of 50. The first holder of each role comes before the second of any. A role with
    holders who were not asked about reads "some of them".
  - A permission that a person has only with two roles together is listed under those of theirs
    that the file names, else under all of them, as "some of them". So is a role the file lists
    where none asked about has the permission but not all its holders were asked.
  - What this misses: a role the file does not list, that only holders past the bound have a
    permission through, is left out. So is a role nobody holds whose rule needs an attribute,
    though somebody given both would be allowed. A role that only a policy names is in no list,
    and the workspace's roles past the first 100, the core's, the teams and the held ones first,
    are not asked about unless an app's file names them. A rule that reads the clock is
    answered for now.
  - Stops being right when a project has so many people that most lines read "some of them".
- **`can_change` is Cerbos's answer, for the buttons alone.** Each change is decided again.
- **The api counts what waits for a handler.** Which actions may call a connection stands in
  the deployed files, not in the send, so the api names them to `action_send_waiting`. A send
  to an app stands under the app's name, so the same function counts it.
- **It is asked at each use and kept nowhere,** so it holds from the next request on. A token
  given before lives out its minute. Without an answer from Postgres nothing is signed.
- **The frame's address stays in the page's policy.** The web app decides to show the pause, and
  a frame without a token shows nothing of ours. An open page is told by nobody, so the shell
  reads the menu before it answers `records`, `open` or `action`. It asks for no token there,
  as each one counts against the person's allowance. What a tab has heard stands until it has read the menu again or is reloaded:
  a failed read draws no frame and offers to try again.
- **Its service account keeps its other rights.** A pause stops the app's own routes. The metrics
  it may query as any service account are stopped by revoking its key.
- **`mb connections test`, `mb actions can` and `mb apps verify` still run.** A person runs them
  from the project's files, and they do not ask the stack.

## Sensitive permissions

- **The database refuses and records, on a table the api fills.** `sensitive_role` says which roles
  give which permission. `sensitive_holder` says who held it at the last change, so a gain is told
  once and no route around `access_apply` is missed: a trigger settles every other change of an
  assignment or of what a sign-in proved.
- **It would sooner tell too much.** `sure` marks a role that gives the permission to all who hold
  it and to somebody without values. Without it, any change of the person's roles or values is a
  gain. So an owner can hear of somebody whom a rule of the project still refuses.
- **It refuses on what its maker really holds.** Before a change the api has the database make it
  and take it back (`access_change_standing`). It then asks Cerbos, as the token route does, what
  the maker holds with their real roles and values before and after, and after a sign-in through the
  rule's provider. `access_apply_answered` takes an answer only for exactly the roles and values
  that it finds itself, and refuses each permission that is there after and was not before. So an
  administrator may edit, narrow or revoke a rule that they are under themselves. Without an
  answer, such as when another change came between, every possible gain is refused.
- **A revoke or a narrowing passes where every other administrator would gain one by it too.** A
  rule may refuse a role, so that losing the role gives the permission. If all administrators have
  that role from one rule, nobody else could take it away. Then the change is made, recorded and
  told. Narrowing means that no role and no value is new. Cerbos is asked about 20 other
  administrators, and one not asked about counts as able to make it. A change that adds something is
  always refused, since another administrator can give the permission directly.
- **What it misses** is what the reading of Access misses, above, less the values that a live rule,
  an open invitation or the change itself holds: those are asked. Also: a rule that reads the
  clock, one person's id or a value only the identity provider would bring. A role that the file does
  not name, and that a policy lets in only with a value from another rule, is asked with the values
  of each rule alone and never with both. A policy whose
  refusal ends when a person loses another role is seen only for a role that is not `sure`. More
  than 200 rules with values are not all asked. What it misses is told at the next reading that sees
  it. The refusal misses less, since it asks about the maker as they are: only the clock, and what
  the identity provider brings later.
- **Every role under `roles:` is guarded,** whoever holds the permission now. A rule of the project
  or the permission's `policy:` may turn on a value that nobody holds yet, or that comes from another
  rule than the role, and then no reading would find the role. A role is `sure` only where
  everyone who holds it has the permission, and somebody without values too. With the shipped
  policies that is each of them, unless more people hold it than one reading asks about.
- **A suspension is named, not refused.** One administrator left alone must not be locked out, so
  suspending the others opens the way. For 24 hours the audit, the owner's notice and the preview
  then name them.
  A day covers what is done in one go; a longer time would name people who left long ago. The
  time comes from the audit, the only place that has it. Stops being right when audit rows are
  deleted within a day, or when somebody waits a day to stay unnamed.
- **A suspension and a revoke wait on no reading of the roles.** They are often urgent and give no
  role, so what the database was last told stands. A revoke of a rule that its own maker is under
  still asks Cerbos about that one person.
- **A deployed file or policy counts,** with the cause `reading` and nobody as its maker. Nobody is
  refused then: the change was reviewed in git.
- **The inbox alone.** The notice names a colleague and what they may see, so it does not leave the
  system by email or Slack. It is the kind of notice an administrator gets when an alert did not
  reach its channel. Stops being right when owners say they did not see it.
- **An owner without an account is told nothing.** An address outside the system is sent nothing.
  The audit, the change's answer and the preview say so.
- **The preview makes the change and takes it back,** in one function, so it refuses for the same
  reasons. Cerbos is asked after that, with no lock held.
- **`--dry-run` stays local.** It makes no request, as in every command, so `--preview` is an
  option of its own. Both together are refused.
- **A rollback stops while a permission is guarded.** The older version would let it pass unseen.

## Telling people about work

`app_work_tell` tells at most 1,000 people in one statement, under the api's limit of
5 seconds. That took about 2.2 seconds on a server under load, so 2,000 would not fit: a
higher cap needs the telling split into several statements.

## A permission's own policy

- **It is a second question, never another policy for the first.** `hold` is asked of the
  shipped `app_permission` policy as before, and `submit` of the named policy beside it, in
  one call (`permissionResources` in `access/action-runs.ts`). Both must say yes. So the file cannot widen `roles:`, and no
  place that asks about a permission can forget it.
- **It lies with the actions' policies,** as `resource: action`. So `mb check` reads it with
  the same reader, a principal policy that could answer `submit` is refused as for an
  action, and `mb access policies new` writes one. An action and a permission may share a
  file that reads only the person and the app.
- **An action on an app's operation asks it too,** at the press, the release and in every list,
  before the action's own policy. The build copies the name into the action and its digest, so a
  policy named later stops what waits.
- **It hears no email and no door.** A token, the Access tab and the people an app reads
  must get the same answer, and only a request knows its door.
- **A test for both answers,** in `access/tests`, and the refusal is of a person: a service
  account is refused by `hold` whatever the file says.
- **A role nobody holds, whose policy needs an assigned value,** is not listed on the Access
  tab, as for any rule that needs one.

## What `mb verify` lists

`mb verify` compares each file in `apps/` at two commits, in the project's checkout: the
baseline's and `--sha` after a deploy, or `--permissions-from` and `--sha` for a pull request,
from git alone with no deployment or credential. It lists the roles that gain or lose a
permission, and what each permission covers and unmasks. A gain carries that coverage, or a new,
harmlessly named permission could take over an operation unseen. Every other key of the app's
file is compared whole, before and after, since `origin` and `attributes` alone decide where a
person's identity goes. A key the schema gains later is listed without a change here.

It does not ask the deployment which roles Cerbos gives a permission: the route that answers it,
Access's own, takes a person's sign-in, and verification runs on a read-only service account. It
evaluates no policy. A permission's `policy:` is named, and so is a changed file under
`access/policies/`, so a change to a policy alone shows as a changed file and not as "a role
gains". It lists roles and not people: who has a role is database state no pull request changes.
The list is no check, and a checkout without the two commits says it did not compare.

Stops being right when a read-only account may ask the deployment which roles hold a
permission, or a policy starts to decide what no file in `apps/` says.

## Guests of an open demo

How a visitor gets an id is in [auth](auth.md#give-a-visitor-of-the-demo-an-id-of-their-own-in-an-app).
What it means for an app:

- **The app has to say it takes guests,** with `metricsBook({ guests: true })`. `person` refuses
  one otherwise, and `operations({ guests: true })` their actions. Code that keeps a row for `who.id`, or shares rows among everyone it lets in,
  would do it for a stranger without knowing.
- **`person.guest` is the one new field,** and it is absent for people. The id begins with
  `guest:`, which no person's does, and the two are held to go together.
- **The shell gives a guest a small app:** its open screens, the actions that take guests, and no
  read, record, link, work, part or view. The api leaves them out of the menu's answer and refuses them besides, and
  `guest: true` on the app is what lets the web app draw it for a visitor.
- **The starter keeps guests' orders apart,** in memory (`src/guests.ts`) and never in the database
  of the team's. So no list, column, feed or operation can mix them, and a restart ends them.
  A guest sees the sent orders of the first start, made anew for each answer, and not what
  people did with them.
- **A full store drops the order left alone the longest** and refuses nobody. With a refusal, one
  stranger could fill it in minutes and close the demo for a day.
- **The image is the demo's and not the starter's.** `stack/dev/demo_orders.Dockerfile` builds
  it, since everybody who copies the starter would get its files.
- **A guest types no text.** The note is refused, so nobody can leave words for another reader
  or in a log.
- **A guest's order is sent as a person's is:** the shell's dialog, the queue and one signed call.
  No faked answer on the screen, and no second way in. The app holds a guest to ten sent orders, on
  top of the five a day of Metrics Book, since it cannot see that count.
- **The app's page tells a guest where the order is,** and no panel of the shell's does. The panel
  points to Sent, which a guest has none of, and two that ask after one send use up what the demo
  lets a visitor ask. What the api refuses the shell still shows, as for a person.
- **An open demo has the pretend supplier alone.** `src/demo.ts` starts it in the same process and
  refuses a `SUPPLIER_URL`, so no setting can turn a stranger's order into a real one.

Stops being right when a second action takes guests: the caps count sends of any action, and their
words on the screen say orders.

## Left for a later step

An app that trades the token for a session of its own.
`@metrics-book/app` is not on npm until a maintainer publishes it once and sets
`NPM_PUBLISH_APP` ([release](release.md)).

An operation's signing key, `CONNECTION__<APP>__SIGNING_KEY`, is asked for once an action
targets the app. An operation that no action uses needs none.

## When this stops being right

- When a contract is run: `SERVED` in `commands/apps.py` gains it, or `mb apps show` keeps
  saying "not served yet".
- When a permission's rule needs what only a request says, such as the door or a verified
  email: every place that decides a permission would have to send it.
- When `contract: 1` is released, `CONTRACTS` in `project/app_files.py` gains it, and
  `CONTRACT` in both entries of `packages/app`.
