import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Activity } from "lucide-react";
import { useId, useState } from "react";
import { api, read, ApiError } from "../../api/client";
import { DataRow, DataTable } from "../../shell/data-table";
import { BreakableName } from "../../shell/page";
import {
  LockNote,
  PolicyTags,
  type LineageLock,
  type PolicyTagNote,
} from "../../shell/policy-tags";
import { ErrorState } from "../../shell/states";
import { meQuery } from "../../shell/theme";
import type { LineageNode } from "../lineage/graph";
import { VIEW_UNSAMPLED, WithheldNote } from "./material";
import { retryModelMaterial } from "./retry";
import { modelTestsQuery } from "../../api/catalog";
import { ColumnTestChips } from "./tests";
import { utcDateTime } from "../../shell/dates";
import { ColumnDistribution, profileRoleLabel } from "./profile-distribution";

export function ModelColumns({
  node,
  profiling,
  keys = [],
  shown,
}: {
  node: LineageNode;
  profiling: boolean;
  /** The columns that name one row, listed first and marked. */
  keys?: readonly string[];
  /** Draw only this many rows while nobody searches. */
  shown?: number;
}) {
  const [query, setQuery] = useState("");
  const restrictionId = useId();
  const linkedColumns = node.columns ?? [];
  const rawTable = node.node_kind === "raw_table";
  const person = useQuery({ ...meQuery, enabled: profiling && !rawTable });
  const profileName = rawTable ? node.id.slice("raw_table:".length) : node.name;
  const client = useQueryClient();
  const key = [
    "catalog",
    rawTable ? "raw-table-profile" : "model-profile",
    profileName,
  ];
  const latest = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => {
      const options = { params: { path: { name: profileName } }, signal };
      return rawTable
        ? read(api.GET("/api/v1/catalog/raw-tables/{name}/profile", options))
        : read(api.GET("/api/v1/catalog/models/{name}/profile", options));
    },
    enabled: profiling,
    retry: retryModelMaterial,
    retryDelay: 1000,
    refetchInterval: (result) => (result.state.data?.pending ? 2500 : false),
  });
  const tests = useQuery({
    ...modelTestsQuery(node.name),
    enabled: !rawTable && node.node_kind === "dbt_model",
  });
  const testsByColumn = Map.groupBy(
    tests.data?.tests ?? [],
    (test) => test.column,
  );
  const request = useMutation({
    mutationFn: () =>
      read(
        api.POST("/api/v1/catalog/models/{name}/profile", {
          params: { path: { name: node.name } },
        }),
      ),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: key });
    },
  });
  const profile = profiling ? latest.data?.profile : undefined;
  const stats = new Map(profile?.columns.map((c) => [c.name, c]));
  // The columns the profile shows this reader at counts only, with the tag
  // and mask that apply: chips for a column the catalog lists no tags for.
  const profileMasked = new Map<string, PolicyTagNote[]>();
  for (const { field, tag, mask } of profiling
    ? (latest.data?.masked_fields ?? [])
    : [])
    profileMasked.set(field, [
      ...(profileMasked.get(field) ?? []),
      { name: tag, description: null, masked: true, mask },
    ]);
  const linkedNames = new Set(linkedColumns.map((c) => c.name));
  const extraColumns = (profile?.columns ?? []).filter(
    (c) => !linkedNames.has(c.name),
  );
  const columns = [
    ...linkedColumns,
    ...extraColumns.map((c) => ({
      id: undefined,
      name: c.name,
      data_type: c.data_type,
      description: undefined,
      primary_key: undefined,
      policy_tags: undefined,
      policy_tags_fallback: undefined,
      policy_tags_unfit: undefined,
      policy_tags_lineage_untagged: undefined,
    })),
  ];
  if (extraColumns.length) columns.sort((a, b) => a.name.localeCompare(b.name));
  const showKeys =
    rawTable && columns.some((column) => column.primary_key === true);
  if (keys.length > 0)
    columns.sort(
      (a, b) => Number(keys.includes(b.name)) - Number(keys.includes(a.name)),
    );
  const searched = query.trim().toLowerCase();
  const visible = columns
    .filter((c) => c.name.toLowerCase().includes(searched))
    .slice(0, searched === "" ? shown : undefined);
  const shared = sharedLocks(columns);
  const comparison = profiling ? latest.data?.comparison : undefined;
  const previous =
    comparison?.status === "comparable" ? comparison.previous : null;
  const busy = request.isPending || latest.data?.pending === true;
  const restriction = latest.data?.can_request
    ? undefined
    : person.data?.kind === "anonymous"
      ? "The demo is read-only."
      : latest.data?.can_request === false
        ? "Profiling is unavailable in your current view."
        : undefined;
  return (
    <section aria-label={rawTable ? "Raw table columns" : "Model columns"}>
      <h2 className="section-title">
        Columns ({columns.length}
        {node.columns_truncated ? "+" : ""})
      </h2>
      {profiling && (
        <div className="mt-2 grid gap-1">
          {profile && (
            <p className="text-ui text-ink-secondary">
              Last profiled{" "}
              <time dateTime={profile.measured_at}>
                {utcDateTime(profile.measured_at)}
              </time>{" "}
              · {profile.row_count.toLocaleString()}{" "}
              {profile.sampled ? "sampled rows" : "rows"}
            </p>
          )}
          {profile && comparison && (
            <p className="text-ui text-ink-muted">
              {comparison.status === "comparable" && previous
                ? "Compared with " + utcDateTime(previous.measured_at)
                : comparison.status === "awaiting_current"
                  ? "Showing an earlier publication while the current profile is unavailable."
                  : comparison.status === "incomparable"
                    ? "The previous profile used a different scope, sample or definition."
                    : "First profile with this scope."}
            </p>
          )}
          {busy && (
            <p role="status" className="text-ui text-ink-secondary">
              {request.isPending
                ? "Requesting profile…"
                : "Profiling in progress…"}
            </p>
          )}
          {!busy && latest.data?.status === "failed" && (
            <p role="status" className="text-ui text-ink-secondary">
              The latest profile run failed.
              {!profile &&
                node.materialization === "view" &&
                ` ${VIEW_UNSAMPLED}`}
            </p>
          )}
          {!profile && latest.data?.status === "never" && (
            <p className="text-ui text-ink-muted">
              No profile has been published yet.
              {node.materialization === "view" && ` ${VIEW_UNSAMPLED}`}
            </p>
          )}
          {rawTable &&
            latest.error instanceof ApiError &&
            latest.error.status === 404 && (
              <p className="text-ui text-ink-muted">
                No published profile is available for this table.
              </p>
            )}
          {latest.isError &&
            !(
              latest.error instanceof ApiError && latest.error.status === 404
            ) && <ErrorState error={latest.error} />}
          {request.isError && <ErrorState error={request.error} />}
          <WithheldNote
            fields={profile && latest.data?.withheld_fields}
            what="profile"
          />
        </div>
      )}
      {(columns.length > 0 || profiling) && (
        <div className="my-3 flex flex-wrap items-center gap-3">
          {columns.length > 0 && (
            <input
              type="search"
              className="field min-w-44 flex-1"
              aria-label="Filter columns"
              placeholder="Find a column"
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
              }}
            />
          )}
          {profiling && !rawTable && (
            <div className="ml-auto flex flex-wrap items-center gap-2">
              {restriction && (
                <p className="text-ui text-ink-muted" id={restrictionId}>
                  {restriction}
                </p>
              )}
              <button
                aria-describedby={restriction ? restrictionId : undefined}
                className="mb-button"
                type="button"
                disabled={busy || latest.data?.can_request !== true}
                onClick={() => {
                  request.mutate();
                }}
              >
                <Activity aria-hidden="true" size={15} />
                Run profiler
              </button>
            </div>
          )}
        </div>
      )}
      {shared.length > 0 && (
        <div
          className="mb-3 grid gap-1 rounded-md border border-border p-3"
          data-policy-tags-shared="lineage"
        >
          <p className="text-ui text-ink">
            Every column of this {rawTable ? "raw table" : "model"} has the same
            lock:
          </p>
          {shared.map(({ lock, fixes }) => (
            <LockNote key={lock.tag} lock={lock} fixes={fixes} />
          ))}
        </div>
      )}
      {visible.length > 0 ? (
        <DataTable
          label="Column details"
          fixed
          head={[
            { label: "Column", className: "font-mono font-medium" },
            "Type",
            "Description",
            ...(showKeys ? ["Key"] : []),
            ...(profile
              ? [
                  { label: "Distinct", className: "tabular-nums" },
                  "Distribution",
                ]
              : []),
          ]}
          columnWidths={[
            "w-1/4",
            "w-36",
            "",
            ...(showKeys ? ["w-28"] : []),
            ...(profile ? ["w-24", "w-40"] : []),
          ]}
        >
          {visible.map((column) => {
            const columnStats = stats.get(column.name);
            return (
              <DataRow
                key={column.name}
                cells={[
                  <>
                    {column.id ? (
                      <Link
                        className="link"
                        to="/catalog/lineage/$node"
                        params={{ node: column.id }}
                        search={(previous) => ({
                          ...previous,
                          view: undefined,
                          level: "columns",
                          compare: undefined,
                        })}
                      >
                        <BreakableName value={column.name} />
                      </Link>
                    ) : (
                      <BreakableName value={column.name} />
                    )}
                    {keys.includes(column.name) && (
                      <span className="ms-2 rounded-full border border-border px-2 font-sans text-meta text-ink-secondary">
                        Key
                      </span>
                    )}
                    <PolicyTags
                      tags={
                        column.policy_tags?.length
                          ? column.policy_tags
                          : profileMasked.get(column.name)
                      }
                      fallback={column.policy_tags_fallback}
                      unfit={column.policy_tags_unfit}
                      lineage={column.policy_tags_lineage_untagged}
                      compact={shared.length > 0}
                      className="ms-2"
                    />
                    <ColumnTestChips
                      tests={testsByColumn.get(column.name) ?? []}
                    />
                  </>,
                  <>
                    <code>{column.data_type ?? "—"}</code>
                    {columnStats?.classification && (
                      <div className="text-meta text-ink-secondary">
                        {profileRoleLabel(columnStats.classification.role)}
                      </div>
                    )}
                  </>,
                  column.description ?? "—",
                  ...(showKeys
                    ? [column.primary_key ? "Primary key" : "—"]
                    : []),
                  ...(profile
                    ? [
                        columnStats?.distinct_count.toLocaleString() ?? "—",
                        columnStats ? (
                          <ColumnDistribution
                            column={columnStats}
                            description={column.description}
                            count={profile.row_count}
                            sampled={profile.sampled}
                            previous={previous?.columns.find(
                              (item) => item.name === column.name,
                            )}
                            previousCount={previous?.row_count}
                          />
                        ) : (
                          "—"
                        ),
                      ]
                    : []),
                ]}
              />
            );
          })}
        </DataTable>
      ) : (
        <p role="status">
          {columns.length
            ? "No matching columns."
            : rawTable
              ? "No columns have been published for this raw table."
              : "No columns have been published for this model."}
        </p>
      )}
      {node.columns_truncated && (
        <p className="page-note">
          Showing the first {columns.length} published columns.
        </p>
      )}
    </section>
  );
}

/**
 * The locks every column carries alike (same tag, origin and code), each with
 * every column's fix, so the table states them once above its rows. None when
 * a column carries no lock or a different one.
 */
export function sharedLocks(
  columns: readonly {
    policy_tags_lineage_untagged?: readonly LineageLock[] | null;
  }[],
): { lock: LineageLock; fixes: string[] }[] {
  const keyOf = (lock: LineageLock) =>
    JSON.stringify([lock.tag, lock.origin, lock.code]);
  const sets = columns.map((column) =>
    (column.policy_tags_lineage_untagged ?? []).map(keyOf).sort().join("\n"),
  );
  const [first] = sets;
  if (!first || sets.some((set) => set !== first)) return [];
  const byKey = new Map<string, { lock: LineageLock; fixes: string[] }>();
  for (const lock of columns.flatMap(
    (column) => column.policy_tags_lineage_untagged ?? [],
  )) {
    const entry = byKey.get(keyOf(lock)) ?? { lock, fixes: [] };
    if (!entry.fixes.includes(lock.suggestion))
      entry.fixes.push(lock.suggestion);
    byKey.set(keyOf(lock), entry);
  }
  return [...byKey.values()];
}
