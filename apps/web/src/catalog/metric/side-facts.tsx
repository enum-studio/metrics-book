import { Link } from "@tanstack/react-router";
import { KindLink, useSectionOn } from "../../shell/ui";
import { calendarDate } from "../../shell/dates";
import { sentence } from "../../shell/text";
import type { Metric } from "./queries";

/** The budget owner as the API names it: a team as a sentence. */
export function BudgetOwner({ value }: { value: string | null | undefined }) {
  if (value === null || value === undefined || value.trim() === "")
    return <span className="text-ink-muted">Not set</span>;
  return <span title={value}>{sentence(value)}</span>;
}

/** "N of M passing", the failing count set apart when above 0, and the last run date. */
export function TestsFact({ trust }: { trust: NonNullable<Metric["trust"]> }) {
  const { passing, failing, total, last_run_at } = trust.tests;
  if (total === 0)
    return <span className="text-ink-muted">No test results yet</span>;
  return (
    <>
      <span>
        {passing} of {total} passing
      </span>
      {failing > 0 && (
        <span className="ml-2 font-medium text-worse">{failing} failing</span>
      )}
      <span className="block text-meta text-ink-secondary">
        {last_run_at === null
          ? "Not run yet"
          : `Last run ${calendarDate(last_run_at)}`}
      </span>
    </>
  );
}

/** The guides and the area page that explain a metric, each linked; a line when neither does. */
export function ExplainedIn({
  explained,
}: {
  explained: Metric["explained_in"];
}) {
  const bookOn = useSectionOn("book");
  const guides = explained?.guides ?? [];
  const area = explained?.area ?? null;
  if (guides.length === 0 && area === null)
    return <span className="text-ink-muted">Not in a guide yet</span>;
  return (
    <ul className="space-y-1">
      {guides.map((guide) => (
        <li key={guide.path}>
          <KindLink
            kind="page"
            values={{ path: guide.path }}
            className="link break-words"
            render={(content) => (
              <Link
                to="/pages/$"
                params={{ _splat: guide.path }}
                className="link break-words"
              >
                {content}
              </Link>
            )}
          >
            {guide.title}
          </KindLink>
        </li>
      ))}
      {area && (
        <li>
          {bookOn ? (
            <Link
              to="/book/areas/$area"
              params={{ area: area.name }}
              className="link break-words"
            >
              {area.label}
            </Link>
          ) : (
            <span className="break-words">{area.label}</span>
          )}{" "}
          <span className="text-meta text-ink-muted">Area</span>
        </li>
      )}
    </ul>
  );
}
