# Use one chart engine and keep report data behind the API

Phase 8 serves the React SPA from the API. Screens and the CLI read the same
governed services. The [screen spec](../specs/2026-10-30-phase-8-screens.md)
records the choices approved by Martin and the layouts settled by inspection.

## ECharts for every chart

Reports, Values and Operations use pinned ECharts 6.1.0. Sharing the engine
keeps chart behavior and palette roles consistent. Values exports use its
server-side renderer, so an agent can read the chart a person sees. Screens
import only the chart types they use and take every color from the palette.
Numbers remain available as tables or CSV.

This stops being right when a required chart or accessible interaction
cannot be built with ECharts, or measured bundle or rendering costs exceed the
project's budgets.
Compare an alternative against the screen, exports and reports together.

## Render a preview for each audience role

A preview contains warehouse numbers. The renderer signs in as
`report_preview` narrowed to one audience role for each render. Before it
serves an image, the API asks Cerbos for the report's `view` and for `query` on
every dataset the report declares, with the reader's full principal. It then
serves the first audience role the reader holds and names it in
`X-Report-Role`. Any refusal returns `preview_not_found`. Postgres stores the
PNGs outside git and backups; a failed render preserves the previous row. Only
passed runs matching the served git SHA are eligible.

This keeps one stored image per audience role while requiring each reader to
hold current permission for every dataset in the report. See the
[reports decision](reports.md) for preview storage and the frame boundary.
This stops being right when principal-specific rendered numbers are required
or per-role rendering exceeds its budget. A replacement must preserve each
reader's current data permissions.

## Keep the report frame at allow-scripts

Report HTML runs in an opaque-origin frame with `sandbox="allow-scripts"`.
Its bridge sends queries through the API's query service, Cerbos and audit.
Without `allow-same-origin`, report scripts cannot use the host's origin to
read its DOM, cookies or storage. The host validates bridge messages and
keeps credentials outside the report.

This stops being right when a required report capability cannot use this
sandbox and bridge. That requires a security review and a separately isolated
origin before any frame permission expands. A report dependency asking for same-origin access
alone is not a reason to change the boundary.
