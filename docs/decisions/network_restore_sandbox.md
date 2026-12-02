# Keep restored archive SQL away from live services

Recorded 20 November 2026 from the existing Compose implementation.

`restore_sandbox` joins only restore and its capped Postgres sandbox. It is
internal. The sandbox has no network route to the live database, jobs, API
or internet. Archive SQL runs there, rather than on the live server.

`stack/compose.yml:416` and line 468 declare the members; line 782 declares
the internal network. Restore also joins `data` for its queue, but the
sandbox does not. Database roles, restore limits and cleanup checks remain
necessary inside the sandbox ([ops decision](ops.md)).

The sandbox writes its own `restore_pgdata` volume. Restore mounts it
read-only to measure disk use. This shared-store exception is bounded in
[the infrastructure decision](infra_boundaries.md).

This stops being right when another service joins, restored SQL needs an
external resource, or restore and its sandbox run on different hosts. Review
archive containment before changing the network or adding outbound access.
