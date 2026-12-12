# Knowing a cached reading is still current

A process that keeps something it resolved from Postgres, such as the tag
catalog a query is masked under, needs to know cheaply whether the rows
behind it changed. Every transaction that writes a table of a domain records
its own transaction id in `change_record`, through statement triggers, in
the writer's own transaction. A reader keeps the snapshot it resolved under,
and its reading is current while no committed record of the domain is
missing from that snapshot. Decided on 11 December 2026, after a single
counter row stalled every catalog writer behind one open transaction.

## The rule

- **Writing.** `change_record_write(domain)` runs after every INSERT, UPDATE,
  DELETE and TRUNCATE statement on the domain's tables, statements that
  match no row and foreign key cascades included, and inserts
  `(domain, pg_current_xact_id())` with `on conflict do nothing`. It is a
  security definer function; no application role can write the record.
- **Marking.** A reader calls `checkChanges(db, domain)` before, or in the
  same repeatable-read snapshot as, the rows it resolves, and keeps the mark:
  `pg_current_snapshot()` and the domain's `change_horizon` row as that
  snapshot saw it, value and xmin.
- **Checking.** `checkChanges(db, domain, mark)` answers, in one statement, a
  fresh mark and whether the earlier one holds: the horizon row is the one
  it saw, and no record of the domain with an id at or above the snapshot's
  xmin is invisible to the snapshot.

## Why it is sound

A change a reading could not see came from a transaction that was running
when the snapshot was taken, or that started after it. Either way its id is
not visible in the snapshot. Once it commits, its record row is visible to
every later check, so the next check fails. A transaction that rolls back
leaves no row. A transaction that committed before the snapshot is visible
in it, and its change is in the reading.

A transaction that was running at the mark and writes nothing to the domain
never records, so it changes nothing. A reader that is running when a writer
commits takes no lock and waits for nothing.

## Why not a counter

One row updated by every writer would be simpler. But every writer of the
domain would then queue on that row's lock until the holder commits. A long
transaction, or an application that holds one transaction while a second
connection writes, stalls all of them; the second case is a deadlock
Postgres cannot see. The tests found it: a fixture that keeps a catalog
transaction open for a whole file stopped every other catalog write.

A sequence is no use either: `nextval` is visible before commit, so a reader
could resolve the old state and file it under the new number.

## Compaction and restore

About one write statement in 64 calls `change_record_compact(domain)`. It
takes the domain's horizon row with `for update nowait`, so it skips at once
if another fold holds it, and a repeatable read or serializable writer whose
snapshot is older than the last fold skips too rather than fail its write.
It deletes the domain's records below the oldest running transaction and
writes the horizon row anew, raising its value when it can. A mark holds
only while the horizon row is the one it saw, so every fold makes every
earlier mark stale. The row is written anew even when the value stays, so
a fold that deleted records never lets a mark hold past a change it never
saw.

A backup leaves `change_record` out: its ids belong to the cluster that
wrote them. Restoring writes each horizon row anew, which gives it a new
xmin, and the recovery runbook's `clear-logins` step then deletes any
records an older archive brought and writes each horizon row again at its
own transaction id, before any API starts. So no mark from before the
restore holds, the horizon is in the new cluster's ids, and a fresh mark
holds again once recovery ends. The sandbox restore test skips
`change_record` data too. A missing horizon row answers changed.

A mark compares the horizon row's xmin, a 32-bit id. A restore into another
cluster with an API process left running could in principle give the new row
the same xmin and value as the one a mark saw; the runbook keeps the API
stopped until `clear-logins` has run and then starts new processes, which
makes that out of reach.

## What it does not cover

The migrator, which owns the tables, or a superuser can disable a trigger
or set `session_replication_role = replica`; neither is reachable by an
application role, and `change-marks_security_test.ts` proves the triggers
are enabled. Revisit this if a domain's tables gain a writer that bypasses
triggers, such as logical replication into them.
