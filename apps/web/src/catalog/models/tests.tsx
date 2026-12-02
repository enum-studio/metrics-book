import { useQuery } from "@tanstack/react-query";
import {
  modelTestsQuery,
  type ModelTest,
  type ModelTests,
  type TestCounts,
  type TestStatus,
} from "../../api/catalog";
import { ApiError } from "../../api/client";
import { utcDateTime } from "../../shell/dates";
import { DataGroup, DataRow, DataTable } from "../../shell/data-table";
import { EmptyState, ErrorState, Loading } from "../../shell/states";
import { WithheldNote, type WithheldField } from "./material";

const STATUS_LOOK: Record<
  TestStatus,
  { glyph: string; label: string; tone: string }
> = {
  pass: { glyph: "✓", label: "passing", tone: "text-better" },
  warn: { glyph: "!", label: "warning", tone: "text-warning" },
  fail: { glyph: "✗", label: "failing", tone: "text-worse" },
  error: { glyph: "✗", label: "erroring", tone: "text-worse" },
  skipped: { glyph: "-", label: "skipped", tone: "text-ink-muted" },
};
const statusWord = (status: TestStatus) => STATUS_LOOK[status].label;

const total = (counts: TestCounts) =>
  counts.pass + counts.warn + counts.fail + counts.error + counts.skipped;
const same = (a: TestCounts, b: TestCounts) =>
  (Object.keys(a) as TestStatus[]).every((key) => a[key] === b[key]);

/** The header's one line, or null when the model has no tests. */
export function testsBadgeText(data: ModelTests): string | null {
  if (data.tests.length === 0) return null;
  const latest = data.latest_build;
  if (latest === null && data.served_build === null)
    return "No test results yet";
  if (latest === null) return null;
  const { counts } = latest;
  const parts = [
    counts.pass > 0 && `${String(counts.pass)} passing`,
    counts.warn > 0 && `${String(counts.warn)} warn`,
    counts.fail > 0 && `${String(counts.fail)} failing`,
    counts.error > 0 && `${String(counts.error)} erroring`,
    counts.skipped > 0 && `${String(counts.skipped)} skipped`,
  ].filter((part) => part !== false);
  let text =
    parts.length > 0
      ? `${parts.join(" · ")} in the latest build`
      : "The latest build ran no tests of this model";
  const served = data.served_build;
  if (served !== null && !same(served.counts, counts))
    text += ` · ${servedText(served.counts)}`;
  return text;
}

/**
 * What the served build did: "passed" only when a test passed and none
 * failed, so a build that skipped everything never reads as passed.
 */
function servedText(counts: TestCounts): string {
  const failing = counts.fail + counts.error;
  if (failing > 0) return `served build: ${String(failing)} failing`;
  if (counts.pass > 0) return "served build passed";
  if (total(counts) === 0) return "served build ran no tests of this model";
  const parts = [
    counts.warn > 0 && `${String(counts.warn)} warn`,
    counts.skipped > 0 && `${String(counts.skipped)} skipped`,
  ].filter((part) => part !== false);
  return `served build: ${parts.join(", ")}`;
}

const shortRun = (id: string) => id.slice(0, 8);

/** Why failure counts and messages are not shown, or null when they are. */
export function detailsNote(data: ModelTests): string | null {
  switch (data.details_reason) {
    case null:
      return null;
    case "access":
      return "Failure counts and messages need query access to every dataset behind this model.";
    case "no_scope":
      return "Failure counts and messages are not shown for this model because its upstream datasets could not be determined.";
    case "anonymous":
      return "Failure counts and messages are not shown on the public demo.";
  }
}

type BuildLine = { text: string; reportUrl: string | null };

/** Each build the counts come from: its time in UTC and run, and where its run report is, when the caller may read it. */
function buildLines(data: ModelTests): BuildLine[] {
  const latest = data.latest_build;
  const served = data.served_build;
  const lines: BuildLine[] = [];
  if (latest)
    lines.push({
      text: `latest build ${utcDateTime(latest.finished_at)} ${shortRun(latest.run_id)}`,
      reportUrl: latest.report_url,
    });
  if (served)
    lines.push({
      text: `served build ${utcDateTime(served.published_at)} ${shortRun(served.run_id)}`,
      reportUrl: served.report_url,
    });
  return lines;
}

/** Which builds the counts come from: each with its time in UTC and run. */
export function testBuildsText(data: ModelTests): string | null {
  const parts = buildLines(data).map((line) => line.text);
  if (parts.length === 0) return null;
  const text = parts.join(" · ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** The builds on one line each, with a "Run report" link where the answer gives one. */
function BuildLines({ data }: { data: ModelTests }) {
  const lines = buildLines(data);
  if (lines.length === 0) return null;
  return (
    <ul aria-label="Test builds" className="m-0 list-none p-0">
      {lines.map((line) => (
        <li key={line.text}>
          {line.text.charAt(0).toUpperCase() + line.text.slice(1)}
          {line.reportUrl !== null && (
            <>
              {" · "}
              <a className="underline" href={line.reportUrl}>
                Run report
              </a>
            </>
          )}
        </li>
      ))}
    </ul>
  );
}

/** The test results of the model page header. Nothing when there are none or they are out of reach. */
export function ModelTestsBadge({ name }: { name: string }) {
  const tests = useQuery(modelTestsQuery(name));
  if (!tests.data) return null;
  const text = testsBadgeText(tests.data);
  if (text === null) return null;
  return (
    <div className="mt-1 text-meta text-ink-secondary">
      <p className="m-0" aria-label="Test results">
        {text}
      </p>
      <BuildLines data={tests.data} />
    </div>
  );
}

function StatusMark({
  status,
  at,
  withWord = false,
}: {
  status: TestStatus;
  at?: string;
  withWord?: boolean;
}) {
  const look = STATUS_LOOK[status];
  const label = at === undefined ? status : `${status}, ${utcDateTime(at)}`;
  return (
    <span
      className={`inline-flex items-center gap-1 whitespace-nowrap ${look.tone}`}
      {...(withWord ? {} : { role: "img", "aria-label": label, title: label })}
    >
      <span aria-hidden="true">{look.glyph}</span>
      {withWord && <span>{status}</span>}
    </span>
  );
}

/** Small status marks, oldest first so the newest sits on the right. */
function History({ test }: { test: ModelTest }) {
  if (test.history.length === 0) return null;
  return (
    <ul
      aria-label={`History of ${test.name}, newest on the right`}
      className="m-0 flex list-none gap-1 p-0 text-meta"
    >
      {[...test.history].reverse().map((entry) => (
        <li key={entry.run_id + entry.recorded_at}>
          <StatusMark status={entry.status} at={entry.recorded_at} />
        </li>
      ))}
    </ul>
  );
}

const argumentText = (value: unknown): string =>
  Array.isArray(value)
    ? value.map(argumentText).join(", ")
    : typeof value === "object" && value !== null
      ? JSON.stringify(value)
      : String(value);

/** The withheld field each test names, by test id. */
function withheldHits(data: ModelTests): Map<string, WithheldField> {
  const hits = new Map<string, WithheldField>();
  const fields = data.withheld_fields ?? [];
  if (fields.length === 0) return hits;
  for (const test of data.tests) {
    const words = [
      test.column,
      ...Object.values(test.arguments ?? {}).map(argumentText),
    ].flatMap((text) =>
      text === null ? [] : text.toLowerCase().split(/[^a-z0-9_$]+/u),
    );
    const hit = fields.find((field) =>
      words.includes(field.field.toLowerCase()),
    );
    if (hit) hits.set(test.id, hit);
  }
  return hits;
}

/**
 * Why a test's results are withheld, by test id: a column it reads is one the
 * lineage check flags, so its counts and messages are left out for everyone.
 */
export function withheldReasons(data: ModelTests): Map<string, string> {
  return new Map(
    [...withheldHits(data)].map(([id, hit]) => [
      id,
      `${hit.field} is derived from ${hit.origin}, which carries ${hit.tag}, without declaring it`,
    ]),
  );
}

/**
 * The withheld fields no test row names. The API leaves out a test's
 * arguments when they touch a flagged column, and its column when only the
 * effective column is set, so no row can claim these; a note above the table
 * says them instead.
 */
export function unclaimedWithheld(data: ModelTests): WithheldField[] {
  const claimed = new Set(withheldHits(data).values());
  return (data.withheld_fields ?? []).filter((field) => !claimed.has(field));
}

function TestRow({
  test,
  full,
  withheld,
}: {
  test: ModelTest;
  full: boolean;
  withheld?: string;
}) {
  const { latest, served } = test;
  const failures = latest?.failures ?? null;
  const shownArguments =
    full && test.target === null && test.arguments !== null
      ? Object.entries(test.arguments)
      : [];
  const hasDetail =
    full &&
    ((failures !== null && failures > 0) ||
      latest?.message != null ||
      shownArguments.length > 0);
  return (
    <DataRow
      cells={[
        <>
          <span className="font-medium">{test.name}</span>
          {test.namespace !== null && (
            <span className="text-ink-muted"> · {test.namespace}</span>
          )}
          {test.target !== null && (
            <div className="text-meta text-ink-secondary">
              → {test.target.model}.{test.target.column}
            </div>
          )}
          {withheld !== undefined && (
            <div
              className="text-meta text-ink-secondary"
              data-test-withheld={test.id}
            >
              Results withheld: {withheld}
            </div>
          )}
        </>,
        test.severity,
        // No latest result means the test did not run in the latest build,
        // whether or not its counts would be withheld.
        latest ? <StatusMark status={latest.status} withWord /> : "No result",
        served && (latest === null || served.status !== latest.status) ? (
          <StatusMark status={served.status} withWord />
        ) : (
          ""
        ),
        <History key="history" test={test} />,
        latest ? (
          <>
            <time dateTime={latest.recorded_at}>
              {utcDateTime(latest.recorded_at)}
            </time>{" "}
            <code title={latest.run_id} className="text-meta text-ink-muted">
              {shortRun(latest.run_id)}
            </code>
          </>
        ) : (
          ""
        ),
      ]}
      lead={2}
      detail={
        hasDetail ? (
          <div className="grid gap-1 text-ui">
            {failures !== null && failures > 0 && (
              <p>
                {failures.toLocaleString("en-GB")} failing{" "}
                {failures === 1 ? "row" : "rows"}
              </p>
            )}
            {latest?.message != null && (
              <p className="text-ink-secondary">{latest.message}</p>
            )}
            {shownArguments.length > 0 && (
              <ul className="m-0 list-none p-0 text-meta text-ink-secondary">
                {shownArguments.map(([key, value]) => (
                  <li key={key}>
                    {key}: {argumentText(value)}
                  </li>
                ))}
              </ul>
            )}
          </div>
        ) : undefined
      }
    />
  );
}

/** The tests of one model, a group per column, from the answer the badge and the chips share. */
export function ModelTestsTab({ name }: { name: string }) {
  const result = useQuery(modelTestsQuery(name));
  if (result.isPending) return <Loading what="model tests" />;
  if (result.isError) {
    if (result.error instanceof ApiError && result.error.status === 404)
      return (
        <EmptyState title="Tests unavailable">
          No test results are available for this model.
        </EmptyState>
      );
    return (
      <ErrorState error={result.error} retry={() => void result.refetch()} />
    );
  }
  const data = result.data;
  if (data.tests.length === 0)
    return (
      <EmptyState title="No tests">This model has no dbt tests.</EmptyState>
    );
  const groups = new Map<string, ModelTest[]>();
  for (const test of data.tests.filter((t) => t.column === null))
    groups.set("", [...(groups.get("") ?? []), test]);
  for (const test of data.tests.filter((t) => t.column !== null)) {
    const key = test.column ?? "";
    groups.set(key, [...(groups.get(key) ?? []), test]);
  }
  const full = data.details === "full";
  const withheld = withheldReasons(data);
  const text = testsBadgeText(data);
  const note = detailsNote(data);
  return (
    <section aria-label="Model tests" className="min-w-0">
      <h2 className="section-title">Tests ({data.tests.length})</h2>
      {text !== null && <p className="page-note">{text}</p>}
      <div className="page-note">
        <BuildLines data={data} />
      </div>
      {note !== null && <p className="page-note">{note}</p>}
      <WithheldNote
        fields={unclaimedWithheld(data)}
        lead={(columns) =>
          columns === 1
            ? "Results of tests that read 1 column are withheld for everyone."
            : `Results of tests that read ${String(columns)} columns are withheld for everyone.`
        }
      />
      <div className="mt-4">
        <DataTable
          label="Model tests"
          grouped
          head={["Test", "Severity", "Latest", "Served", "History", "Last run"]}
        >
          {[...groups].map(([column, tests]) => (
            <DataGroup key={column} label={column === "" ? "Model" : column}>
              {tests.map((test) => (
                <TestRow
                  key={test.id}
                  test={test}
                  full={full}
                  withheld={withheld.get(test.id)}
                />
              ))}
            </DataGroup>
          ))}
        </DataTable>
      </div>
    </section>
  );
}

/**
 * Chips such as `unique ✓` for the tests of one column, from the latest
 * build, as a small wrapping row under the column's name. Each chip is
 * neutral, ink on surface with the kbd chip's border, and only its glyph
 * takes the status colour: the palette rules hold ink and the better, worse
 * and warning roles at 4.5:1 on surface in both themes, while the badge
 * ground holds only badge-ink.
 */
export function ColumnTestChips({ tests }: { tests: readonly ModelTest[] }) {
  if (tests.length === 0) return null;
  return (
    <ul
      aria-label="Tests"
      className="m-0 mt-1 flex list-none flex-wrap gap-1 p-0 font-sans text-meta font-normal"
    >
      {tests.map((test) => {
        const status = test.latest?.status;
        const look = status === undefined ? undefined : STATUS_LOOK[status];
        return (
          <li
            key={test.id}
            className="inline-flex gap-1 rounded-chip border border-border bg-surface px-1.5 text-ink"
            aria-label={`${test.name}: ${status === undefined ? "no result" : statusWord(status)}`}
          >
            <span aria-hidden="true">
              {test.name}{" "}
              <span data-glyph className={look?.tone ?? "text-ink-muted"}>
                {look?.glyph ?? "-"}
              </span>
            </span>
          </li>
        );
      })}
    </ul>
  );
}
