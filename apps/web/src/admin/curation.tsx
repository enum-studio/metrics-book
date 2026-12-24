import { AlertEditors } from "./alert-editors";
import { alertEditorsQuery } from "./alert-editor-data";
import { editorNames } from "../settings/team-alert-data";
import {
  skipToken,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { getRouteApi, Link, useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import {
  changeCuration,
  readTeam,
  teamsQuery,
  type CurationChange,
  type TeamHome,
} from "../api/curation";
import { ApiError } from "../api/client";
import { shellQuery } from "../pages/data";
import { reportsQuery } from "../reports/data";
import { DataRow, DataTable } from "../shell/data-table";
import { Breadcrumbs, Select } from "../shell/page";
import {
  EmptyState,
  ErrorState,
  isRefusal,
  Loading,
  RequestFailure,
} from "../shell/states";
import { sentence } from "../shell/text";
import { findArea, findMetric } from "../catalog/home/page";
import { treeQuery } from "../api/catalog";
import { fieldOf } from "./access";
import { Page, Refused } from "./ui";

type Item = Extract<CurationChange, { kind: "replace" }>["items"][number];
type Target = Extract<Item, { kind: string }>;
type Draft =
  | { key: string; label: string; value: { id: string }; target: Target | null }
  | { key: string; value: Target };
const draftOf = (home: TeamHome): Draft[] =>
  home.items.map((item) => ({
    key: item.id,
    label: item.label,
    value: { id: item.id },
    target:
      "kind" in item
        ? { kind: item.kind, target_name: item.target_name }
        : null,
  }));
const KINDS = ["area", "metric", "report", "page"] as const;

function Editor({ initial }: { initial: TeamHome }) {
  const client = useQueryClient();
  const catalog = useQuery(treeQuery);
  const reports = useQuery(reportsQuery);
  const [home, setHome] = useState(initial);
  const [heading, setHeading] = useState(initial.heading ?? "");
  const [items, setItems] = useState(() => draftOf(initial));
  const [kind, setKind] = useState<(typeof KINDS)[number]>("metric");
  const load = (next: TeamHome) => {
    setHome(next);
    setHeading(next.heading ?? "");
    setItems(draftOf(next));
  };
  const change = useMutation({
    mutationFn: changeCuration,
    onSuccess: async (result) => {
      load(result.diff.after);
      // The team switcher goes by the heading.
      void client.invalidateQueries({ queryKey: shellQuery.queryKey });
      await client.invalidateQueries({ queryKey: ["curation"] });
    },
  });
  const staleError =
    change.error instanceof ApiError &&
    change.error.kind === "access.stale_revision"
      ? change.error
      : null;
  const resetChange = () => {
    if (staleError === null) change.reset();
  };
  const reload = useMutation({
    mutationFn: () => readTeam(home.role),
    onSuccess: (result) => {
      const next = result.sections[0];
      if (next === undefined) throw new Error("The team snapshot is missing.");
      const retained = new Set(next.items.map((item) => item.id));
      setItems((current) =>
        current.flatMap((item) => {
          if (!("label" in item) || retained.has(item.value.id)) return [item];
          return item.target === null
            ? []
            : [{ key: item.key, value: item.target }];
        }),
      );
      setHome(next);
      change.reset();
    },
  });
  const busy = change.isPending || reload.isPending;
  const move = (index: number, offset: number) => {
    setItems((now) => {
      const next = [...now];
      const item = next.splice(index, 1);
      next.splice(index + offset, 0, ...item);
      return next;
    });
  };
  const emptyHome = home.item_count === 0 && home.heading === null;
  const error = catalog.error ?? reports.error;
  if (error !== null)
    return (
      <section
        aria-label={`Edit ${sentence(home.role)}`}
        className="flex flex-col gap-3"
      >
        <h2 className="section-title">Home page could not load</h2>
        <p className="max-w-(--measure) text-ink-secondary">
          {sentence(home.role)}&apos;s home page needs the metric, area and
          report names to show its items, and reading them failed. This is
          separate from the alert editors below.
        </p>
        <p role="alert" className="max-w-(--measure) text-worse">
          {error instanceof ApiError
            ? `${error.message} (${error.kind})`
            : "The names could not be read."}
        </p>
      </section>
    );
  if (!catalog.isSuccess || !reports.isSuccess)
    return <Loading what="item labels" />;
  const labelOf = ({ kind, target_name: target }: Target) => {
    let label: string | undefined;
    if (kind === "area") label = findArea(catalog.data, target)?.label;
    else if (kind === "metric") {
      const metric = findMetric(catalog.data, target);
      if (metric !== undefined) label = metric.label ?? sentence(metric.name);
    } else if (kind === "page") return target;
    else label = reports.data.find((report) => report.path === target)?.label;
    return label ?? `${target} (not found)`;
  };
  return (
    <section
      aria-label={`Edit ${sentence(home.role)}`}
      className="flex flex-col gap-3"
    >
      <h2 className="section-title" title={home.role}>
        Home page
      </h2>
      <p className="page-note">
        Revision {home.revision}. Changes apply at once and go to the audit log.
      </p>
      <fieldset disabled={busy} className="flex min-w-0 flex-col gap-3">
        <label className="flex max-w-(--measure) flex-col gap-1">
          Heading
          <input
            className="field"
            value={heading}
            onChange={(event) => {
              setHeading(event.target.value);
              resetChange();
            }}
          />
        </label>
        {items.length > 0 ? (
          <DataTable
            label="Home items"
            head={[
              { label: "Item", className: "align-middle" },
              { label: "Order", className: "align-middle" },
              "",
            ]}
          >
            {items.map((item, index) => (
              <DataRow
                key={item.key}
                cells={[
                  "label" in item ? item.label : labelOf(item.value),
                  index + 1,
                ]}
                actions={
                  <span className="flex flex-wrap gap-2">
                    {([-1, 1] as const).map((offset) => (
                      <button
                        key={offset}
                        className="mb-button"
                        type="button"
                        aria-label={`Move item ${String(index + 1)} ${offset < 0 ? "up" : "down"}`}
                        disabled={
                          index + offset < 0 || index + offset >= items.length
                        }
                        onClick={() => {
                          move(index, offset);
                          resetChange();
                        }}
                      >
                        {offset < 0 ? "Up" : "Down"}
                      </button>
                    ))}
                    <button
                      className="mb-button"
                      type="button"
                      aria-label={`Remove item ${String(index + 1)}`}
                      onClick={() => {
                        setItems(items.filter((each) => each.key !== item.key));
                        resetChange();
                      }}
                    >
                      Remove
                    </button>
                  </span>
                }
              />
            ))}
          </DataTable>
        ) : (
          <EmptyState title="No items yet">
            Add a page, metric, area or report to lead with.
          </EmptyState>
        )}
        <form
          className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-end"
          onSubmit={(event) => {
            event.preventDefault();
            const data = new FormData(event.currentTarget);
            const target = fieldOf(data, "target");
            setItems([
              ...items,
              {
                key: crypto.randomUUID(),
                value: { kind, target_name: target },
              },
            ]);
            event.currentTarget.reset();
            resetChange();
          }}
        >
          <label className="flex flex-col gap-1">
            Item kind
            <Select
              value={kind}
              onChange={(event) => {
                const selected = KINDS.find(
                  (option) => option === event.currentTarget.value,
                );
                if (selected !== undefined) setKind(selected);
              }}
            >
              {KINDS.map((each) => (
                <option key={each} value={each}>
                  {sentence(each)}
                </option>
              ))}
            </Select>
          </label>
          <label className="flex min-w-0 flex-1 flex-col gap-1">
            Target
            <input className="field" required name="target" />
          </label>
          <button className="mb-button primary" type="submit">
            Add item
          </button>
        </form>
        <p className="text-meta text-ink-muted">
          Use an exact area path, dataset.metric name, page path or report path.
          Remove an unavailable slot to replace it. Up to 50 items.
        </p>
        <span className="flex flex-wrap gap-2">
          <button
            className="mb-button"
            type="button"
            disabled={
              staleError !== null ||
              (emptyHome && heading === "" && items.length === 0)
            }
            onClick={() => {
              reload.reset();
              change.mutate({
                kind: "replace",
                role: home.role,
                revision: home.revision,
                heading: heading === "" ? null : heading,
                items: items.map((item) => item.value),
              });
            }}
          >
            Save
          </button>
          <button
            className="mb-button"
            type="button"
            disabled={staleError !== null || emptyHome}
            onClick={() => {
              reload.reset();
              change.mutate({
                kind: "clear",
                role: home.role,
                revision: home.revision,
              });
            }}
          >
            Clear home
          </button>
          <button
            className="mb-button"
            type="button"
            onClick={() => {
              resetChange();
              reload.reset();
              reload.mutate();
            }}
          >
            Reload team
          </button>
        </span>
      </fieldset>
      {change.isSuccess && (
        <p role="status">
          {change.variables.kind === "clear" ? "Cleared" : "Saved"}. Revision{" "}
          {home.revision}.
        </p>
      )}
      <Refused
        error={change.error}
        suggestion={
          staleError === null
            ? undefined
            : "Reload before saving. Your edit is kept."
        }
      />
      <Refused error={reload.error} />
    </section>
  );
}

/** A home saved for a role that is no team: what it holds, and Clear. */
function Leftover({ home }: { home: TeamHome }) {
  const client = useQueryClient();
  const navigate = useNavigate();
  const clear = useMutation({
    mutationFn: () =>
      changeCuration({
        kind: "clear",
        role: home.role,
        revision: home.revision,
      }),
    onSuccess: () => navigate({ to: "/admin/curation" }),
    onSettled: () => client.invalidateQueries({ queryKey: ["curation"] }),
  });
  return (
    <section
      aria-label={`Clear ${sentence(home.role)}`}
      className="flex flex-col items-start gap-3"
    >
      <h2 className="section-title" title={home.role}>
        Home page
      </h2>
      <p className="max-w-(--measure) text-ink-secondary">
        {sentence(home.role)} is an access role, not a team. People who hold it
        see this until you clear it.
      </p>
      {home.items.length > 0 && (
        <ul aria-label="Home items">
          {home.items.map((item) => (
            <li key={item.id}>{item.label}</li>
          ))}
        </ul>
      )}
      <button
        className="mb-button"
        type="button"
        disabled={clear.isPending}
        onClick={() => {
          clear.mutate();
        }}
      >
        Clear home
      </button>
      <Refused error={clear.error} />
    </section>
  );
}

const nameOf = (home: TeamHome) => home.heading ?? sentence(home.role);

export default function Curation() {
  const { team } = getRouteApi(
    "/shell/notree/administration/admin/curation",
  ).useSearch();
  const teams = useQuery(teamsQuery);
  const editors = useQuery(alertEditorsQuery);
  const detail = useQuery({
    queryKey: ["curation", "team", team],
    queryFn: team === undefined ? skipToken : () => readTeam(team),
    enabled: team !== undefined,
  });
  // A role that is no team and has no home may still have alert editors.
  const noHome =
    detail.error instanceof ApiError &&
    detail.error.kind === "curation.unknown_team";
  const editorsOnly =
    noHome && editors.data?.teams.some((each) => each.role === team) === true;
  const error =
    teams.error ??
    (noHome && !editors.isSuccess ? editors.error : null) ??
    (editorsOnly || (noHome && editors.isPending) ? null : detail.error);
  const selected = detail.data?.sections[0];
  const title =
    team === undefined
      ? "Teams"
      : selected === undefined
        ? sentence(team)
        : nameOf(selected);
  const table = (label: string, homes: TeamHome[]) => (
    <DataTable
      label={label}
      head={[
        "Team",
        "Items",
        "Alert editors",
        { label: "Team alerts", className: "text-right" },
      ]}
    >
      {homes.map((home) => {
        const editorSet = editors.data?.teams.find(
          (each) => each.role === home.role,
        );
        // Say "Not available" only once the editors read has failed, not while loading.
        const missing = editors.isError ? "Not available" : "";
        return (
          <DataRow
            key={home.role}
            cells={[
              <Link
                key="role"
                title={home.role}
                to="/admin/curation"
                search={{ team: home.role }}
                className="link"
              >
                {nameOf(home)}
              </Link>,
              home.item_count,
              editorSet ? (
                editorSet.editors.length ? (
                  editorNames(editorSet.editors)
                ) : (
                  <span className="text-meta text-ink-muted">None yet</span>
                )
              ) : (
                missing
              ),
              editorSet ? (
                <Link className="link" to="/settings/alerts">
                  {editorSet.team_alert_count}
                </Link>
              ) : (
                missing
              ),
            ]}
          />
        );
      })}
    </DataTable>
  );
  const body = () => {
    if (isRefusal(error)) return <Refused error={error} />;
    if (error !== null) return <ErrorState error={error} />;
    if (!teams.isSuccess) return <Loading what="team homes" />;
    if (team !== undefined && editorsOnly) return <AlertEditors role={team} />;
    if (team !== undefined)
      return detail.isPending || selected === undefined ? (
        <Loading what="the team" />
      ) : (
        <>
          {selected.declared ? (
            <Editor key={team} initial={selected} />
          ) : (
            <Leftover home={selected} />
          )}
          {(selected.declared ||
            editors.data?.teams.some((each) => each.role === team)) && (
            <AlertEditors role={team} />
          )}
        </>
      );
    const declared = teams.data.filter((home) => home.declared);
    // What was saved for a role that is no team, until an admin removes it.
    const homes = teams.data.filter((home) => !home.declared);
    const left = [
      ...homes,
      ...(editors.data?.teams ?? [])
        .filter(
          (each) =>
            !each.declared && !homes.some((home) => home.role === each.role),
        )
        .map(({ role }): TeamHome => ({
          role,
          heading: null,
          revision: "0",
          items: [],
          item_count: 0,
          declared: false,
        })),
    ];
    return (
      <>
        {declared.length > 0 ? (
          table("Teams", declared)
        ) : (
          <EmptyState title="No teams yet">
            Teams are declared with the project's pages, on a group of them, as
            a change in git.
          </EmptyState>
        )}
        {editors.isPending && <Loading what="alert editors" />}
        <RequestFailure error={editors.error} />
        {left.length > 0 && (
          <section className="flex flex-col gap-3" aria-label="Not a team">
            <h2 className="section-title">Not a team</h2>
            {table("Not a team", left)}
          </section>
        )}
      </>
    );
  };
  return (
    <Page
      title={title}
      note={
        team === undefined
          ? "Choose what each team sees first. Curation grants no access."
          : "What this team sees first, and who makes its alerts. Curation grants no access."
      }
    >
      <Breadcrumbs
        trail={[
          { label: "Access", link: { to: "/admin/access" } },
          { label: "Teams", link: { to: "/admin/curation" } },
          ...(team === undefined
            ? []
            : [
                {
                  label: title,
                  link: { to: "/admin/curation" as const, search: { team } },
                },
              ]),
        ]}
      />
      {body()}
    </Page>
  );
}
