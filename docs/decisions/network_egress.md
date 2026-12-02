# Give jobs its own outbound network

Recorded 20 November 2026 from the existing Compose implementation.

`egress` gives jobs outbound access to sources, embedding providers and
reviewed sync destinations. It is separate from the API's `edge` network.
The base stack puts only jobs on it. The optional warehouse overlay also
joins `warehouse_gateway` to it. Neither anfra nor the relay joins it.

`stack/compose.yml:335` declares jobs' membership; line 766 declares the
network without `internal: true`. `stack/compose.warehouse_gateway.yml:69`
adds the gateway. The gateway binds its listener to its internal network
alias, rather than its egress interface. Its allowlist and checked-address
dial are described in [the runner decision](runner.md).

Network membership permits connectivity, not arbitrary core HTTP calls.
Sync delivery still uses the guarded sender and API-issued Postgres grants
([sync decision](reverse_etl.md)). Trusted project pipelines can reach their
sources from jobs.

This stops being right when jobs needs to be isolated from the warehouse
gateway, or outbound components move to separate hosts. Review the outbound
boundary before changing membership or replacing it with a shared network.
