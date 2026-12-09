import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { bookNavQuery, readingTime } from "../book/data";
import { ErrorState, Loading } from "../shell/states";
import { KindLink } from "../shell/ui";
import { shellQuery } from "../pages/data";
import { TreeLink, useGuideTree } from "./nav";
import { shownSections, useGuidesPlace } from "./place";
import "./guides.css";

type Row = {
  key: string;
  title: string;
  description: string;
  minutes?: number | null;
  /** A small mark before the title, such as "Start here". */
  mark?: string;
  link: (content: ReactNode, className: string) => ReactNode;
};

const ROW_LINK = "guides-row-link";

/** A guide page's link, as every page link in the app: in-app while pages are on. */
const pageLink = (path: string) => (content: ReactNode, className: string) => (
  <KindLink
    kind="page"
    values={{ path }}
    className={className}
    render={(inner) => (
      <Link to="/pages/$" params={{ _splat: path }} className={className}>
        {inner}
      </Link>
    )}
  >
    {content}
  </KindLink>
);

function Rows({ rows }: { rows: Row[] }) {
  return (
    <ul className="guides-rows">
      {rows.map((row) => (
        <li key={row.key} className="guides-row" data-guide-row={row.key}>
          {row.mark !== undefined && (
            <span className="guides-row-mark">{row.mark}</span>
          )}
          {row.link(<span>{row.title}</span>, ROW_LINK)}
          <p className="guides-row-description">{row.description}</p>
          {readingTime(row.minutes) !== null && (
            <p className="guides-row-meta">{readingTime(row.minutes)}</p>
          )}
        </li>
      ))}
    </ul>
  );
}

/**
 * Guides' front page, in the docs index's look: each section a heading with
 * its guides as rows of title and one-line description, in the shell's
 * order. The Metrics Book starts with its start guide and its Overview.
 */
export default function GuidesOverview() {
  const shell = useQuery(shellQuery);
  const { sections, book, selected } = useGuidesPlace();
  const { tree } = useGuideTree();
  // The first two guides of the first section the reader has, the overview
  // itself left out.
  const starts = (tree[0]?.rows ?? [])
    .filter((row) => row.address !== "/guides")
    .slice(0, 2);
  const jobs = shell.data?.guide_jobs ?? [];
  // The book's guides with their descriptions, read without values.
  const nav = useQuery({
    ...bookNavQuery(selected),
    enabled: book !== undefined,
  });
  if (shell.error !== null) return <ErrorState error={shell.error} />;
  if (shell.data === undefined || (book !== undefined && nav.isPending))
    return <Loading what="the guides" />;
  const [start, ...others] = nav.data?.guides ?? [];
  const bookRows: Row[] =
    book === undefined
      ? []
      : [
          ...(start === undefined
            ? []
            : [
                {
                  key: start.path,
                  title: start.title,
                  description: start.subtitle,
                  minutes: start.reading_minutes,
                  mark: "Start here",
                  link: pageLink(start.path),
                },
              ]),
          {
            key: "/book",
            title: "Overview",
            description:
              "The start guide, your team's areas and every guide to the business, with their numbers.",
            link: (content, className) => (
              <Link to="/book" className={className}>
                {content}
              </Link>
            ),
          },
          ...others.map((guide) => ({
            key: guide.path,
            title: guide.title,
            description: guide.subtitle,
            minutes: guide.reading_minutes,
            link: pageLink(guide.path),
          })),
        ];
  return (
    <div className="guides-overview">
      <header className="mb-(--density-gap)">
        <h1 className="page-title">Guides</h1>
        <p className="page-note">
          How to read and use every screen, and how the business fits together
          in the Metrics Book.
        </p>
        {starts.length > 0 && (
          <div className="guides-start" data-guides-start>
            {starts.map((row, index) => (
              <TreeLink
                key={row.address}
                row={row}
                className={index === 0 ? "mb-button primary" : "mb-button"}
              >
                {row.title}
              </TreeLink>
            ))}
          </div>
        )}
      </header>
      {shownSections(sections, book).map((section) => (
        <section
          key={section.key}
          aria-labelledby={`guides-${section.key}`}
          data-guides-section={section.key}
          className="guides-section"
        >
          <h2 id={`guides-${section.key}`} className="guides-heading">
            {section.title}
          </h2>
          <Rows
            rows={[
              ...(section.key === "book" ? bookRows : []),
              ...section.pages.map((page) => ({
                key: page.path,
                title: page.title,
                description: page.subtitle,
                minutes: page.reading_minutes,
                link: pageLink(page.path),
              })),
            ]}
          />
        </section>
      ))}
      {jobs.length > 0 && (
        <section
          aria-labelledby="guides-jobs"
          data-guides-jobs
          className="guides-section"
        >
          <h2 id="guides-jobs" className="guides-heading">
            Common jobs
          </h2>
          <ul className="guides-jobs">
            {jobs.map((job) => (
              <li key={`${job.path}#${job.anchor}:${job.title}`}>
                <KindLink
                  kind="page"
                  values={{ path: job.path }}
                  className="guides-job-link"
                  render={(content) => (
                    <Link
                      to="/pages/$"
                      params={{ _splat: job.path }}
                      hash={job.anchor}
                      className="guides-job-link"
                    >
                      {content}
                    </Link>
                  )}
                >
                  {job.title}
                </KindLink>
                <p className="guides-job-line">{job.line}</p>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
