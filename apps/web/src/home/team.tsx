import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { KindLink, SectionOnly } from "../shell/ui";
import {
  ChartLine,
  Compass,
  FileText,
  LayoutDashboard,
  type LucideIcon,
  Target,
} from "lucide-react";
import type { ReactNode } from "react";
import { ApiError } from "../api/client";
import { ownHomeQuery, type CurationSlot } from "../api/curation";
import { isAppEntry } from "../apps/contract";
import { appIcon, pageIcon, useTeamChoice } from "../pages/rail";
import { EmptyState, ErrorState, Loading } from "../shell/states";
import { sentence } from "../shell/text";
import { counted } from "../catalog/metrics";
import { CARD, HomeSection } from "./parts";

type Curated = Exclude<CurationSlot, { unavailable: true }>;

/** The kind's icon on a team card, the same family the sidebar uses. */
function Icon({ icon: Glyph }: { icon: LucideIcon }) {
  return (
    <span className="grid size-7 shrink-0 place-items-center rounded-nav-item bg-sunken text-ink-secondary">
      <Glyph size={16} strokeWidth={1.75} aria-hidden="true" />
    </span>
  );
}

function CardText({ title, meta }: { title: string; meta?: string }) {
  return (
    <span className="flex min-w-0 flex-1 flex-col">
      <span className="truncate font-medium" title={title}>
        {title}
      </span>
      {meta !== undefined && (
        <span className="truncate text-meta text-ink-muted">{meta}</span>
      )}
    </span>
  );
}

/** A curated item as one card, linked to where the curation points. */
function CuratedCard({ item }: { item: Curated }) {
  if (item.kind === "area")
    return (
      <SectionOnly section="catalog">
        <Link
          to="/catalog"
          search={{ area: item.target_name }}
          className={CARD}
          data-team-item="area"
        >
          <Icon icon={Compass} />
          <CardText
            title={item.label}
            meta={
              item.metric_count === undefined
                ? "Area"
                : `Area · ${counted(item.metric_count, "metric")}`
            }
          />
        </Link>
      </SectionOnly>
    );
  if (item.kind === "metric") {
    const dot = item.target_name.indexOf(".");
    const dataset = item.target_name.slice(0, dot);
    const metric = item.target_name.slice(dot + 1);
    return (
      <KindLink
        kind="metric"
        values={{ dataset, name: metric }}
        className={CARD}
        render={(content) => (
          <Link
            to="/catalog/metrics/$dataset/$metric"
            params={{ dataset, metric }}
            className={CARD}
            data-team-item="metric"
          >
            {content}
          </Link>
        )}
      >
        <Icon icon={ChartLine} />
        <CardText title={item.label} meta="Metric" />
      </KindLink>
    );
  }
  return (
    <KindLink
      kind={item.kind}
      values={{ path: item.target_name }}
      className={CARD}
      render={(content) => (
        <Link
          to={item.kind === "page" ? "/pages/$" : "/reports/$"}
          params={{ _splat: item.target_name }}
          className={CARD}
          data-team-item={item.kind}
        >
          {content}
        </Link>
      )}
    >
      <Icon icon={item.kind === "page" ? LayoutDashboard : FileText} />
      <CardText
        title={item.label}
        meta={item.kind === "page" ? undefined : "Report"}
      />
    </KindLink>
  );
}

function Cards({ children }: { children: ReactNode }) {
  return (
    <ul className="grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(min(100%,13rem),1fr))]">
      {children}
    </ul>
  );
}

/**
 * Your team: the curated home of the person's role (H1a: its pages only),
 * or, where nobody curated one, the project's pages for the team the sidebar
 * shows. The demo's visitor reads the second, since it has no role home.
 * A team's metrics that lead the home as numbers are not repeated as cards.
 */
export function TeamSection({
  led,
}: {
  /** The team whose numbers lead the home now, and which they are. */
  led?: { role: string; targets: ReadonlySet<string> };
}) {
  const { shell, me, groups, curated, choices, selected } = useTeamChoice();
  const person = me?.kind === "person";
  const home = useQuery({ ...ownHomeQuery, enabled: person });
  if (person && home.error !== null)
    return (
      <HomeSection id="team" title="Your team">
        <ErrorState error={home.error} />
      </HomeSection>
    );
  if (person && home.isPending) return <Loading what="your team's pages" />;

  const chosen = curated.filter((team) => team.role === selected);
  // A curated home whose items the person may not see falls back to the pages.
  const teams = (chosen.length > 0 ? chosen : curated).flatMap((team) => {
    const items = team.items.filter(
      (item): item is Curated =>
        !("unavailable" in item) &&
        !(
          led?.role === team.role &&
          item.kind === "metric" &&
          led.targets.has(item.target_name)
        ),
    );
    return items.length === 0 ? [] : [{ ...team, items }];
  });
  if (teams.length > 0)
    return (
      <>
        {teams.map((team) => (
          <HomeSection
            key={team.role}
            id={`team-${team.role}`}
            title={`${team.declared ? "Your team · " : ""}${team.heading ?? sentence(team.role)}`}
            aside="Curated by your admins"
          >
            <Cards>
              {team.items.map((item) => (
                <li key={item.id} className="flex min-w-0">
                  <CuratedCard item={item} />
                </li>
              ))}
            </Cards>
          </HomeSection>
        ))}
      </>
    );

  // The project's pages need the shell; a curated home does not.
  if (shell.error !== null) {
    // While an admin views as someone the api refuses the shell, which is not
    // on its read list for a view-as, so there are no pages to show.
    if (
      shell.error instanceof ApiError &&
      shell.error.kind === "access.impersonation_read_only"
    )
      return null;
    return (
      <HomeSection id="team" title="Your team">
        <ErrorState error={shell.error} />
      </HomeSection>
    );
  }
  if (shell.isPending) return <Loading what="your team's pages" />;

  // The Metrics Book's guides have their own place in the sidebar.
  const shown = groups.filter(
    (group) =>
      group.book !== true &&
      (selected === "" ||
        group.teams === undefined ||
        group.teams.includes(selected)),
  );
  const team = choices.get(selected);
  if (shown.length === 0)
    return (
      <HomeSection
        id="team"
        title={team === undefined ? "Pages" : `Your team · ${team}`}
      >
        <EmptyState
          title="No pages yet"
          action={
            <SectionOnly section="catalog">
              <Link to="/catalog" className="mb-button max-lg:min-h-(--tap)">
                Browse the catalog
              </Link>
            </SectionOnly>
          }
        >
          {team === undefined
            ? "This project has no data apps or guides yet. Its metrics are in the catalog."
            : "This team has no data apps or guides yet. Its metrics are in the catalog."}
        </EmptyState>
      </HomeSection>
    );
  return (
    <HomeSection
      id="team"
      title={team === undefined ? "Pages" : `Your team · ${team}`}
    >
      <div className="flex flex-col gap-5">
        {shown.map((group) => (
          <section key={group.name} aria-label={group.name}>
            {shown.length > 1 && (
              <h3 className="mb-2 text-meta font-medium text-ink-secondary">
                {group.name}
              </h3>
            )}
            <Cards>
              {group.pages.map((page) => (
                <li
                  key={
                    isAppEntry(page)
                      ? `app:${page.app}/${page.screen ?? ""}`
                      : page.path
                  }
                  className="flex min-w-0"
                >
                  {isAppEntry(page) ? (
                    <Link
                      to="/apps/$app/$"
                      params={{ app: page.app, _splat: page.path.slice(1) }}
                      className={CARD}
                      data-team-item="app"
                    >
                      <Icon icon={appIcon(page)} />
                      <CardText
                        title={page.label}
                        meta={page.paused === undefined ? undefined : "Paused"}
                      />
                    </Link>
                  ) : page.app === "goals" ? (
                    <Link to="/goals" className={CARD} data-team-item="goals">
                      <Icon icon={Target} />
                      <CardText title="Goals" meta="Targets and budgets" />
                    </Link>
                  ) : (
                    <Link
                      to="/pages/$"
                      params={{ _splat: page.path }}
                      className={CARD}
                      data-team-item="page"
                    >
                      <Icon icon={pageIcon(page)} />
                      <CardText
                        title={page.title}
                        meta={
                          page.kind === "guide"
                            ? page.reading_minutes === undefined
                              ? "Guide"
                              : `Guide · ${String(page.reading_minutes)} min read`
                            : undefined
                        }
                      />
                    </Link>
                  )}
                </li>
              ))}
            </Cards>
          </section>
        ))}
      </div>
    </HomeSection>
  );
}
