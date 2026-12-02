# Apply project file changes

Install and remove stage changes inside `.metrics_book/state/`. Files land one
at a time. The reviewed drop list lands first and the template lock lands last.
Ctrl-C, SIGTERM and SIGHUP roll back the files landed by that process. Only the
first dispatched handler raises. CPython dispatches pending handlers in ascending
signal-number order, so the lowest pending number determines the exit code.

Empty parents are removed after the last chance to roll back, with signals
blocked. A signal arriving then fires after handlers are restored. The command
can exit non-zero with the full file change already landed. Empty folders can
stay, and a locked file's staging copy can stay permanently.

SIGKILL or power loss can leave a partial landing. Nothing recovers it
automatically. `git status` shows the changed files. Rerun the same command to
finish, or use `git restore` and `git clean` on the listed files to go back.
A `--keep-data` retry withdraws this removal's unrecorded interrupted entry and
reports its id. Entries already recorded by the lock stay.
Commit before a removal if you have work you want back. Rollback restores file
contents and modes. Hard links to unchanged files become separate files.

A failed rollback reports `transaction.rollback_failed`, the project paths not
restored and any remaining backup directory. Save those backups and follow its
copy or Git suggestion before another run can clean up old staging.
A signal in the last lines can lose this report: the folder stays, but no JSON
is printed. This window lasts microseconds.

The directory lock excludes cooperating install and remove commands in the same
kernel. It does not exclude host from container on Docker Desktop. Do not run two
writers across that boundary. `mb fmt` and `mb templates copy` ignore the lock.
An edit saved between comparing and landing is silently overwritten.

A later writer deletes abandoned staging only when its name has the eight random
characters made by `tempfile` and it is over an hour old. It reads no saved
contents. Recent staging, personal files and a person's `atomic-notes` stay.
A person's older folder with a matching eight-character suffix in this state
folder can be removed too. The staging directory has mode 0700 and may hold
copies of files such as `.env.local` until a later run removes it. Failed
leftover cleanup does not block that run.

An install killed after the fills file or `packages.yml` lands can finish on
retry. Existing fills and hub packages are then kept as project-owned, so the
lock loses their `fill:` or `hub_package:` ownership. Parsing and checking the
installed project still pass. A later full removal can leave fill lines in
`transform/macros/staging_adapters.sql` and dbt_utils in `transform/packages.yml`.
Remove those by hand if you no longer need them.

A lock restored by hand with the drop list kept can reuse an applied entry, so
no new drop is written. This state cannot be distinguished from a killed run.
An unrecorded entry withdrawn by `--keep-data` may have been edited, reviewed,
merged or applied already: prune reads the list without consulting the lock.
The withdrawal appears in the pull request diff. Data already dropped stays
dropped. Other unrecorded entries with this template's removal reason are
reported and still schedule drops until someone removes them from the list.
After a full removal's lock has landed, a rerun exits 1 and suggests install,
which reverses that removal. A completed sample-only removal reports that the
sample is already gone.
