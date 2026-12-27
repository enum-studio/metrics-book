import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import { useState } from "react";
import { api, ApiError, read } from "../../api/client";
import type { operations } from "../../api/schema";
import {
  EmptyState,
  ErrorState,
  Loading,
  RefusalState,
} from "../../shell/states";
import { utcDateTime } from "../../shell/dates";
import { DataRow, DataTable } from "../../shell/data-table";
import { usePhone } from "../../shell/phone";
import {
  LockFix,
  lockOrigin,
  MASKED_VALUE,
  maskedValueTitle,
  PolicyTags,
  type PolicyTagNote,
} from "../../shell/policy-tags";
import type { LineageNode } from "../lineage/graph";
import { retryModelMaterial } from "./retry";

export function ModelSql({ name }: { name: string }) {
  const [mode, setMode] = useState<"raw_code" | "compiled_code">("raw_code");
  const source = useQuery({
    queryKey: ["catalog", "model-sql", name],
    queryFn: ({ signal }) =>
      read(
        api.GET("/api/v1/catalog/models/{name}/sql", {
          params: { path: { name } },
          signal,
        }),
      ),
    retry: false,
  });
  if (source.isPending) return <Loading what="model SQL" />;
  if (source.isError)
    return source.error instanceof ApiError && source.error.status === 404 ? (
      <p>No SQL source has been published for this model.</p>
    ) : (
      <ErrorState error={source.error} />
    );
  const code = source.data[mode];
  return (
    <section aria-label="Model SQL" className="lineage-source min-w-0">
      <div className="mb-segmented" role="group" aria-label="SQL version">
        {(["raw_code", "compiled_code"] as const).map((key) => (
          <button
            key={key}
            type="button"
            aria-pressed={key === mode}
            onClick={() => {
              setMode(key);
            }}
          >
            {key === "raw_code" ? "dbt code" : "Compiled SQL"}
          </button>
        ))}
      </div>
      {code ? (
        <pre
          aria-label={mode === "raw_code" ? "dbt code" : "Compiled SQL"}
          tabIndex={0}
        >
          <code>{code}</code>
        </pre>
      ) : (
        <p className="page-note">
          {mode === "raw_code"
            ? "The published manifest has no dbt source for this model."
            : "This model has no published compiled SQL."}
        </p>
      )}
    </section>
  );
}

/** A column the catalog lists for a model, with the tags it shows the reader. */
type CatalogColumn = NonNullable<LineageNode["columns"]>[number];

/** How many rows a preview shows before "Show all". */
const ROWS_SHOWN = 10;

/** Why a model that is a view can lack a preview and a profile. */
export const VIEW_UNSAMPLED =
  "This model is a view. Where a cloud warehouse builds the project, only stored tables have a preview and a profile.";

export function ModelPreview({
  name,
  columns,
  materialization,
}: {
  name: string;
  columns?: readonly CatalogColumn[];
  materialization?: string | null;
}) {
  const preview = useQuery({
    queryKey: ["catalog", "model-preview", name],
    queryFn: ({ signal }) =>
      read(
        api.GET("/api/v1/catalog/models/{name}/preview", {
          params: { path: { name } },
          signal,
        }),
      ),
    retry: retryModelMaterial,
    retryDelay: 1000,
  });
  return (
    <PreviewRows
      preview={preview}
      subject="model"
      catalog={columns}
      view={materialization === "view"}
    />
  );
}

export function RawTablePreview({ name }: { name: string }) {
  const preview = useQuery({
    queryKey: ["catalog", "raw-table-preview", name],
    queryFn: ({ signal }) =>
      read(
        api.GET("/api/v1/catalog/raw-tables/{name}/preview", {
          params: { path: { name } },
          signal,
        }),
      ),
    retry: retryModelMaterial,
    retryDelay: 1000,
  });
  return <PreviewRows preview={preview} subject="raw table" />;
}

/** A column left out for every reader because the lineage check flags it. */
export type WithheldField = NonNullable<
  operations["get_model_preview"]["responses"][200]["content"]["application/json"]["withheld_fields"]
>[number];

/**
 * Says which columns a preview or profile leaves out for every reader, in
 * plain words: the column, the tag its upstream column carries and where it
 * comes from, with the command that fixes it as code. Nothing when none is.
 */
export function WithheldNote({
  fields,
  ...sentence
}: {
  fields?: readonly WithheldField[] | null;
} & (
  | { what: string; lead?: undefined }
  | {
      what?: undefined;
      /** The first sentence in place of "This <what> leaves out ...". */
      lead: (columns: number) => string;
    }
)) {
  if (!fields?.length) return null;
  const columns = [...new Set(fields.map((field) => field.field))];
  return (
    <div
      role="note"
      className="mt-2 grid gap-1 rounded-md border border-border p-3 text-ui"
      data-withheld-fields={columns.join(" ")}
    >
      <p className="text-ink">
        {sentence.lead !== undefined
          ? sentence.lead(columns.length)
          : columns.length === 1
            ? `This ${sentence.what} leaves out 1 column for everyone.`
            : `This ${sentence.what} leaves out ${String(columns.length)} columns for everyone.`}
      </p>
      <ul className="m-0 grid list-none gap-2 p-0 text-meta text-ink-secondary">
        {fields.map((field) => (
          <li key={`${field.field}:${field.tag}`} className="wrap-anywhere">
            <span className="font-medium text-ink">{field.field}</span> is
            derived from {lockOrigin(field.origin)}, which carries {field.tag},
            without declaring it.
            <LockFix lock={field} />
          </li>
        ))}
      </ul>
    </div>
  );
}

function PreviewRows({
  preview,
  subject,
  catalog,
  view = false,
}: {
  preview: UseQueryResult<
    operations["get_model_preview"]["responses"][200]["content"]["application/json"]
  >;
  subject: "model" | "raw table";
  catalog?: readonly CatalogColumn[];
  view?: boolean;
}) {
  const [gone, setGone] = useState<readonly number[]>([]);
  const away = gone.length;
  const [every, setEvery] = useState(false);
  const [all, setAll] = useState(false);
  const cards = usePhone() || every;
  if (preview.isPending) return <Loading what={subject + " preview"} />;
  if (preview.isError) {
    if (preview.error instanceof ApiError) {
      if (preview.error.status === 404)
        return (
          <EmptyState title="Preview unavailable">
            No data preview has been published for this {subject}.
            {view && ` ${VIEW_UNSAMPLED}`}
          </EmptyState>
        );
      if (preview.error.status === 403)
        return <RefusalState error={preview.error} />;
    }
    return (
      <ErrorState error={preview.error} retry={() => void preview.refetch()} />
    );
  }
  const { columns, rows, captured_at, masked_fields, withheld_fields } =
    preview.data;
  // The masks this reader gets, by column, for the cells' look and title.
  const masks = Map.groupBy(masked_fields ?? [], (entry) => entry.field);
  // Every column's tags as the catalog lists them for this reader, so a
  // reader who may unmask a tag sees it too; a column the catalog lists
  // none for takes its tags from the masks.
  const listed = new Map(
    (catalog ?? []).map((column) => [column.name, column.policy_tags ?? []]),
  );
  const tagsOf = (name: string): PolicyTagNote[] => {
    const tags = listed.get(name);
    if (tags?.length) return [...tags];
    return (masks.get(name) ?? []).map(({ tag, mask }) => ({
      name: tag,
      description: null,
      masked: true,
      mask,
    }));
  };
  const shown = all ? rows : rows.slice(0, ROWS_SHOWN);
  return (
    <section
      aria-label={
        subject === "model" ? "Model data preview" : "Raw table data preview"
      }
      className="min-w-0"
    >
      <p className="page-note">
        {rows.length} {rows.length === 1 ? "row" : "rows"}
        {listed.size > columns.length &&
          ` · ${String(columns.length)} of ${String(listed.size)} columns`}{" "}
        · Captured{" "}
        <time dateTime={captured_at}>{utcDateTime(captured_at)}</time>
      </p>
      <WithheldNote fields={withheld_fields} what="preview" />
      {rows.length === 0 && (
        <p>This {subject} had no rows when the preview was captured.</p>
      )}
      {columns.length > 0 && (
        <div className="mt-2">
          {(away > 0 || every) && (
            <button
              type="button"
              className="mb-button mb-3"
              aria-pressed={every}
              onClick={() => {
                setEvery(!every);
              }}
            >
              {every
                ? "Show as a table"
                : `Show ${String(away)} more ${away === 1 ? "column" : "columns"}`}
            </button>
          )}
          <DataTable
            key={String(every)}
            label="Preview rows"
            matrix
            give={columns
              .map((_, index) => index)
              .slice(1)
              .reverse()}
            keep={every}
            onAway={setGone}
            head={[
              // A card needs a title, and no column is sure to name its row.
              ...(cards ? ["Row"] : []),
              ...columns.map((name) => ({
                label: name,
                className: "whitespace-nowrap",
                heading: (
                  <>
                    {name}
                    <PolicyTags tags={tagsOf(name)} className="ml-1" />
                  </>
                ),
                // A phone card shows the chips beside each value, without hover,
                // on their own line under the name. The heading already
                // announces them, so they stay out of the tab order.
                card: (
                  <>
                    {name}
                    {tagsOf(name).length > 0 && (
                      <div className="data-card-tags">
                        <PolicyTags tags={tagsOf(name)} focusable={false} />
                      </div>
                    )}
                  </>
                ),
              })),
            ]}
          >
            {shown.map((row, i) => (
              <DataRow
                key={i}
                cells={[
                  ...(cards ? [`Row ${String(i + 1)}`] : []),
                  ...row.map((value, j) => {
                    const masked = masks.get(columns[j] ?? "");
                    return (
                      <div
                        key={columns[j]}
                        className={
                          cards ? "wrap-anywhere" : "max-w-80 truncate"
                        }
                        title={
                          cards || value === null || masked
                            ? undefined
                            : String(value)
                        }
                      >
                        {value === null ? (
                          <span className="text-ink-muted italic">NULL</span>
                        ) : masked ? (
                          <span
                            className={MASKED_VALUE}
                            title={maskedValueTitle(masked)}
                            data-masked-value={masked
                              .map((entry) => entry.tag)
                              .join(" ")}
                          >
                            {String(value)}
                          </span>
                        ) : (
                          String(value)
                        )}
                      </div>
                    );
                  }),
                ]}
              />
            ))}
          </DataTable>
          {rows.length > shown.length && (
            <button
              type="button"
              className="mb-button mt-3"
              onClick={() => {
                setAll(true);
              }}
            >
              Show all {rows.length} rows
            </button>
          )}
        </div>
      )}
    </section>
  );
}
