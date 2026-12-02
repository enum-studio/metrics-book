# Give report rendering a narrow route to the API

Recorded 20 November 2026 from the existing Compose implementation.

`report_preview` joins only api and jobs on an internal network. The existing
report renderer in jobs reaches authenticated API routes over it. It adds
neither a shared volume nor another route to Cerbos or Postgres.

`stack/compose.yml:46` and line 335 declare the members; line 763 declares
the internal network. The renderer uses its own short-lived role token,
restricted routes and isolated uid 1002. The
[report decision](reports.md) records those controls and the accepted risk:
native renderer code can reach jobs' networks. Browser request restrictions
are not network isolation.

One renderer child and Chromium serve all targets of one role and one token.
Each target gets a fresh browser context with service workers blocked and its
own request policy. The context closes before the next target starts. The
worker sends a JSON target list over stdin. Results use a four-byte big-endian
length followed by a PNG or a JSON refusal, bounded per target. The worker
validates every PNG and redacts and hashes blocked URLs. It acknowledges each
result before the child starts the next target, preserving the per-page
180-second bound within the remaining 360-second job budget.

An ordinary page failure closes its context and rendering continues, as the
previous loop did. A broken pipe, malformed frame, process timeout or cleanup
failure stops that child. Remaining targets fail without storing a PNG or
pruning old rows. Descendant cleanup and the private temp directory cover the
whole role batch. These changes do not move the uid or network boundary.

Each target retains its dataset and alert-rule allowlist. PDF and PowerPoint
exports use the single-target child with the requester's export credential,
filters and format-specific output cap. Script errors wake pending page waits
immediately; request-policy refusals retain their diagnostic precedence.

Syncs use the existing Postgres control path, not a new API connection over
this network ([sync decision](reverse_etl.md)).

This stops being right when rendering leaves jobs, requires additional API
capabilities, or needs isolation from jobs' network reach. Review that boundary
before adding a member or widening the renderer's route access.
