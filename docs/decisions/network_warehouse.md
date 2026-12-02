# Keep anfra's Postgres reads off the jobs network

Recorded 20 November 2026 from the existing Compose implementation.

`warehouse` joins only anfra and postgres. It is internal and publishes no
port. It lets anfra query the Postgres warehouse without joining `data`,
where jobs, restore and serve_init reach the database.

`stack/compose.yml:141` and line 211 declare the two members; line 776
declares the internal network. This network remains present with DuckDB,
even though DuckDB serving reads the marts store instead.
Database credentials and reader grants still control the tables anfra can
read. Membership alone grants no SQL permission.

The optional cloud warehouse relay and gateway use their own networks.
They do not join `warehouse`; see [the runner decision](runner.md).

This stops being right when the warehouse moves off this server, when anfra
needs another local database peer, or when another service needs to join.
Review the database and anfra boundaries before widening membership.
