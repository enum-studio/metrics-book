import { useQuery } from "@tanstack/react-query";
import { dateTime } from "../../../admin/ops/format";
import type { SignedInPageViewer } from "../../viewer";
import { useCsvLines } from "../block-csv";
import { BlockEmpty, BlockFailure } from "../state";
import {
  historyQuery,
  recordsQuery,
  recordText,
  type Action,
  type RecordEntry,
} from "./data";
import { BlockSkeleton } from "../skeleton";

/** Who wrote it, as questions name their askers: the api names nobody to some readers. */
const authorName = (record: RecordEntry) => record.author_name ?? "Someone";

function History({
  type,
  id,
  expanded,
  viewer,
}: {
  type: string;
  id: string;
  expanded: boolean;
  viewer: SignedInPageViewer;
}) {
  const history = useQuery(historyQuery(type, id, viewer));
  if (history.error) return <BlockFailure error={history.error} />;
  if (!history.data)
    return <BlockSkeleton what="record history" shape="list" rows={2} />;
  return (
    <details open={expanded || undefined}>
      <summary>History</summary>
      <ol className="space-y-2 border-l border-border pl-3">
        {[...history.data.records]
          .sort((left, right) => right.version - left.version)
          .map((version) => (
            <li key={version.version}>
              <p className="break-words whitespace-pre-wrap">
                {recordText(version.fields)}{" "}
                {version.hidden && <strong>Hidden</strong>}
              </p>
              <small>
                {authorName(version)} ·{" "}
                <time dateTime={version.updated_at}>
                  {dateTime(version.updated_at)}
                </time>{" "}
                · Version {version.version}
              </small>
            </li>
          ))}
      </ol>
    </details>
  );
}
export function RecordList({
  type,
  entityKey,
  history = false,
  expanded = false,
  actions = [],
  change,
  viewer,
}: {
  type: string;
  entityKey: string;
  history?: boolean;
  expanded?: boolean;
  actions?: readonly Action[];
  change?: (action: Action, record: RecordEntry, hide: boolean) => void;
  viewer: SignedInPageViewer;
}) {
  const records = useQuery(recordsQuery(type, [entityKey], viewer));
  const found = records.data?.records ?? [];
  const fields = [
    ...new Set(found.flatMap((record) => Object.keys(record.fields))),
  ];
  useCsvLines(
    [...fields, "by", "updated_at"],
    found.length === 0
      ? null
      : [...found]
          .sort((left, right) =>
            right.updated_at.localeCompare(left.updated_at),
          )
          .map((record) => [
            ...fields.map((field) => record.fields[field]),
            authorName(record),
            record.updated_at,
          ]),
  );
  if (records.error) return <BlockFailure error={records.error} />;
  if (!records.data) return <BlockSkeleton what="records" shape="list" />;
  if (!records.data.records.length)
    return <BlockEmpty>No records yet.</BlockEmpty>;
  return (
    <div className="space-y-4">
      {[...records.data.records]
        .sort((left, right) => right.updated_at.localeCompare(left.updated_at))
        .map((record) => (
          <article
            data-record
            key={record.id}
            className="space-y-2 border-b border-border pb-4"
          >
            <p className="break-words whitespace-pre-wrap">
              {recordText(record.fields)}
            </p>
            <div className="text-meta text-ink-secondary">
              {authorName(record)} ·{" "}
              <time dateTime={record.updated_at}>
                {dateTime(record.updated_at)}
              </time>
            </div>
            {history && (
              <History
                type={type}
                id={record.id}
                expanded={expanded}
                viewer={viewer}
              />
            )}
            {change && actions.length > 0 && (
              <div className="flex flex-wrap gap-2">
                {actions.map((action) => (
                  <span key={action.name} className="flex flex-wrap gap-2">
                    <button
                      className="mb-button"
                      onClick={() => {
                        change(action, record, false);
                      }}
                    >
                      Edit{actions.length > 1 ? ` · ${action.label}` : ""}
                    </button>
                    <button
                      className="mb-button"
                      onClick={() => {
                        change(action, record, true);
                      }}
                    >
                      Hide{actions.length > 1 ? ` · ${action.label}` : ""}
                    </button>
                  </span>
                ))}
              </div>
            )}
          </article>
        ))}
    </div>
  );
}
