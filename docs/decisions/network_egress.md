# Give jobs its own outbound network

Recorded 20 November 2026 from the existing Compose implementation.

`egress` gives jobs outbound access to sources, embedding providers and
reviewed sync destinations. It is separate from the API's `edge` network.
The base stack puts only jobs on it. anfra is not on it and has no route out.

`stack/compose.yml` declares jobs' membership and the network without
`internal: true`.

Network membership permits connectivity, not arbitrary core HTTP calls.
Sync delivery still uses the guarded sender and API-issued Postgres grants
([sync decision](reverse_etl.md)). Trusted project pipelines can reach their
sources from jobs.

This stops being right when outbound components move to separate hosts. Review the outbound
boundary before changing membership or replacing it with a shared network.
