# Report performance handoff for 0.5.0

Updated 11 December 2026. Use the website reader’s wait as the first priority, MCP response and download time second, and background resource use third. The target is a complete page API response in under 100 ms. Time to first figure, the last visible block and the full response measure different things.

## Where to resume

| Work | Status and next check |
| --- | --- |
| Release | [0.5.0 candidate #324](https://github.com/enum-studio/metrics-book/pull/324) is a draft. It includes the report fixes through [#343](https://github.com/enum-studio/metrics-book/pull/343). Merge later reviewed fixes into the candidate, regenerate the OpenAPI contract if needed, and run the release dry run on its exact SHA. |
| Website startup | [#341](https://github.com/enum-studio/metrics-book/pull/341) bundles the common entry modules and starts account, branding, shell and page reads while loading the report route. The next experiment defers the chart runtime and custom script host until the report uses them. Check plain tables, real charts, printed reports and custom drawings. |
| Warm API | [#340](https://github.com/enum-studio/metrics-book/pull/340) serves ordinary complete page parts inline. [#343](https://github.com/enum-studio/metrics-book/pull/343) avoids compiling certain fixed-date groups of up to four KPIs. [#344](https://github.com/enum-studio/metrics-book/pull/344) reuses verified reader-independent catalog metadata. At its first review, the oversized-catalog fallback needed consistent snapshots and the optional validator needed bounded work on large values. Require independent re-review and fresh HTTP measurement on the fix. A separate experiment reuses token checks for identical SQL while keeping reader-specific policy decisions live. |
| Monthly trends | Investigating an explicit precomputed calendar bucket for a built-in interactive trend. The original date must still filter each period. Verify current and prior periods and preserve existing API, export, custom drawing and default page behavior. |
| MCP | [#342](https://github.com/enum-studio/metrics-book/pull/342) returns the first page after recording a pending result while final rows commit. Download and next-page callers wait with a deadline and recheck access. Anonymous demo requests and busy publication slots use synchronous delivery. A writer lost before commit yields a rerun response. Independent review approved the corrected head. Verify the migration, normal query, download, restore and MCP suites before merging. |

## Benchmark interpretation

The local e-commerce runs use the same served generation, account, filters and warehouse configuration for each arm. Alternate baseline and candidate reads. Check every field, row, warning and mask alongside fresh authorization and audit counts. A cold browser navigation, same-tab browser cache hit, fresh API process and repeated warm HTTP POST are separate cases. Repeat the final integrated benchmark before publication.

- Browser startup in #341 went from 69 common JavaScript requests to one and from 218 to 195 kB compressed. With HTTP/2 and 25 ms simulated latency, the first table in the 13-table fixture fell from 583 to 487 ms median across eight cold contexts in each arm. The report can still fetch route and block code.
- Complete small results in #340 left zero stored query results across Overview, Profit and the table stress page. A normal table CSV click read the selected table again and returned an authenticated download. Scripted and paginated answers kept their existing handles.
- In the preliminary combined KPI and metadata experiment, 20 paired warm reads gave Overview 166 to 102 ms median for the full response and Profit 222 to 179 ms. First figure was 64 and 74 ms respectively on the candidate. Nine Overview and zero Profit complete responses met 100 ms. These timings precede the catalog review fixes.
- Inspect the query, page-read and compiled-SQL Vitest suites, the migration and masking security cases, and the web page and custom-drawing stack tests. Check a fresh process as well as a warm one. Release signoff still needs the coordinated full gate. The release PR and the Metrics Book Stagepost room carry the latest handoff.
