import { Select } from "../../shell/page";
import {
  queryOptions,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { ChevronDown } from "lucide-react";
import { type ReactNode, useState } from "react";
import { peopleQuery } from "../../admin/data";
import { INPUT } from "../../admin/ui";
import { api, read } from "../../api/client";
import type { components } from "../../api/schema";
import { ConfirmButton, Refused, Result } from "../../admin/ui";
import { meQuery } from "../../shell/theme";
import { sentence } from "../../shell/text";
import { isTemplateLibraryId } from "./identity";
import { isUnlisted } from "./unlisted";

type OwnersRead = components["schemas"]["MetricOwnerRead"];
/** The owners answer; the budget block is read by the Budget tab alone, so other readers may hold it without. */
export type Owners = Omit<OwnersRead, "budget"> &
  Partial<Pick<OwnersRead, "budget">>;
export const ownersQuery = (name: string) =>
  queryOptions({
    queryKey: ["metric-owners", name],
    queryFn: (): Promise<Owners> =>
      read(
        api.GET("/api/v1/metrics/{name}/owners", {
          params: { path: { name } },
        }),
      ),
  });
export const followsQuery = queryOptions({
  queryKey: ["follows"],
  queryFn: () => read(api.GET("/api/v1/me/follows")),
});
export function useFollow() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({
      metric,
      following,
    }: {
      metric: string;
      following: boolean;
    }) =>
      read(
        following
          ? api.PUT("/api/v1/me/follows/{metric}", {
              params: { path: { metric } },
            })
          : api.DELETE("/api/v1/me/follows/{metric}", {
              params: { path: { metric } },
            }),
      ),
    onSuccess: async () => {
      await Promise.all([
        client.invalidateQueries({ queryKey: ["metric-owners"] }),
        client.invalidateQueries(followsQuery),
      ]);
    },
  });
}
export function OwnerLine({
  owners,
  followers = true,
}: {
  owners: Owners;
  /** False leaves the follower count out, as in the side column. */
  followers?: boolean;
}) {
  const person = owners.owner;
  return (
    <span>
      {owners.owner_team !== null && (
        <span title={owners.owner_team}>{sentence(owners.owner_team)}</span>
      )}
      {person !== null && (
        <>
          {owners.owner_team !== null && " · "}
          <span title={person.email}>
            {person.name ?? person.email ?? "Someone"}
            {person.title && `, ${person.title}`}
          </span>
          {followers &&
            owners.follower_count > 0 &&
            ` · ${String(owners.follower_count)} ${owners.follower_count === 1 ? "follower" : "followers"}`}
        </>
      )}
    </span>
  );
}
export function FollowButton({
  following,
  pending,
  onChange,
  error,
}: {
  following: boolean;
  pending: boolean;
  onChange: () => void;
  error: Error | null;
}) {
  return (
    <>
      <button
        type="button"
        className="mb-button"
        aria-pressed={following}
        disabled={pending}
        onClick={onChange}
      >
        {following ? "Following" : "Follow"}
      </button>
      <Refused error={error} />
    </>
  );
}
/** The line under a metric's name: what it is, who owns it, and what a reader can do with it. */
function OwnershipRow({
  facts,
  actions,
  children,
}: {
  facts?: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="mt-2 flex flex-wrap items-center justify-between gap-x-6 gap-y-3 break-words">
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-ink-secondary">
        {facts}
        {children !== undefined && children !== null && (
          <span className="min-w-0">{children}</span>
        )}
      </div>
      {actions !== undefined && actions !== null && actions !== false && (
        <div className="flex max-w-full min-w-0 flex-wrap items-center gap-2">
          {actions}
        </div>
      )}
    </div>
  );
}

export function MetricOwnership({
  name,
  team,
  sampleOwner,
  facts,
  actions,
  alert,
}: {
  name: string;
  team?: string;
  sampleOwner?: string;
  /** The metric's own facts, shown first on the line. */
  facts?: ReactNode;
  /** Buttons beside Follow. */
  actions?: ReactNode;
  /** The way to set up an alert, which a hidden metric has none of. */
  alert?: ReactNode;
}) {
  const library = isTemplateLibraryId(name);
  const me = useQuery({ ...meQuery, enabled: !library });
  const declaredTeam =
    team === undefined ? null : <span title={team}>{sentence(team)}</span>;
  if (library)
    return (
      <OwnershipRow facts={facts} actions={actions}>
        {declaredTeam}
      </OwnershipRow>
    );
  return (
    <Result query={me} what="your account">
      {(person) =>
        person.kind === "anonymous" ? (
          <OwnershipRow
            facts={facts}
            actions={
              <>
                {actions}
                {alert}
              </>
            }
          >
            {sampleOwner ? (
              <span>
                <span className="text-ink-muted">Business owner</span> ·{" "}
                {sampleOwner} <span className="text-meta">(example)</span>
              </span>
            ) : (
              declaredTeam
            )}
          </OwnershipRow>
        ) : (
          <SignedInOwnership
            key={name}
            name={name}
            directory={person.may_admin}
            team={declaredTeam}
            facts={facts}
            actions={actions}
            alert={alert}
          />
        )
      }
    </Result>
  );
}
function SignedInOwnership({
  name,
  directory,
  team,
  facts,
  actions,
  alert,
}: {
  name: string;
  directory: boolean;
  team: ReactNode;
  facts?: ReactNode;
  actions?: ReactNode;
  alert?: ReactNode;
}) {
  const owners = useQuery(ownersQuery(name));
  const follow = useFollow();
  if (isUnlisted(owners.error))
    return (
      <OwnershipRow facts={facts} actions={actions}>
        {team}
      </OwnershipRow>
    );
  return (
    <Result query={owners} what="metric ownership">
      {(data) => (
        <>
          <OwnershipRow
            facts={facts}
            actions={
              <>
                <FollowButton
                  following={data.following}
                  pending={follow.isPending}
                  error={follow.error}
                  onChange={() => {
                    follow.mutate({ metric: name, following: !data.following });
                  }}
                />
                {actions}
                {alert}
              </>
            }
          >
            <span>
              {/* "Assign an owner" below already says it when the reader may act. */}
              {(data.owner !== null || !data.can_assign) && (
                <>
                  <span className="text-ink-muted">Business owner</span> ·{" "}
                </>
              )}
              {data.owner === null && !data.can_assign && "Unassigned"}
              {data.owner === null &&
                !data.can_assign &&
                data.owner_team !== null &&
                " · "}
              <OwnerLine owners={data} />
              {data.owner === null &&
                data.follower_count > 0 &&
                `${data.can_assign && data.owner_team === null ? "" : " · "}${String(data.follower_count)} ${data.follower_count === 1 ? "follower" : "followers"}`}
            </span>
          </OwnershipRow>
          {/* Without the owner's address there is nothing to change it from. */}
          {data.can_assign &&
            (data.owner === null || data.owner.email !== undefined) && (
              <details className="group mt-2">
                <summary className="link inline-flex list-none items-center gap-1 text-meta font-medium [&::-webkit-details-marker]:hidden">
                  {data.owner === null ? "Assign an owner" : "Change the owner"}
                  <ChevronDown
                    size={13}
                    strokeWidth={2}
                    aria-hidden="true"
                    className="group-open:rotate-180"
                  />
                </summary>
                <div className="mt-2">
                  <AssignOwner
                    key={data.owner?.email ?? "unassigned"}
                    name={name}
                    owners={data}
                    directory={directory}
                  />
                </div>
              </details>
            )}
        </>
      )}
    </Result>
  );
}

function AssignOwner({
  name,
  owners,
  directory,
}: {
  name: string;
  owners: Owners;
  directory: boolean;
}) {
  const people = useQuery({ ...peopleQuery, enabled: directory });
  const client = useQueryClient();
  const [email, setEmail] = useState(owners.owner?.email ?? "");
  const change = useMutation({
    mutationFn: () =>
      read(
        email === ""
          ? api.DELETE("/api/v1/metrics/{name}/owner", {
              params: { path: { name } },
            })
          : api.PUT("/api/v1/metrics/{name}/owner", {
              params: { path: { name } },
              body: { email },
            }),
      ),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ["metric-owners"] });
    },
  });
  return (
    <div className="flex flex-wrap items-end gap-2">
      <label className="flex flex-col gap-1">
        <span className="look-label text-label text-ink-secondary">
          Assign business owner
        </span>
        {directory ? (
          <Select
            className="w-full"
            value={email}
            disabled={people.isPending || change.isPending}
            onChange={(event) => {
              setEmail(event.target.value);
            }}
          >
            <option value="">No owner</option>
            {owners.owner?.email !== undefined &&
              !people.data?.people.some(
                (person) => person.email === owners.owner?.email,
              ) && (
                <option value={owners.owner.email}>
                  {owners.owner.name ?? owners.owner.email}
                </option>
              )}
            {people.data?.people.map((person) => (
              <option key={person.email} value={person.email}>
                {person.email}
                {person.title ? `, ${person.title}` : ""}
              </option>
            ))}
          </Select>
        ) : (
          <input
            className={INPUT}
            type="email"
            value={email}
            placeholder="name@example.com"
            disabled={change.isPending}
            onChange={(event) => {
              setEmail(event.target.value);
            }}
          />
        )}
      </label>
      <ConfirmButton
        key={email}
        label="Save business owner"
        question={
          email === ""
            ? "Remove the business owner from this metric?"
            : `Assign ${email} as this metric's business owner?`
        }
        confirm="Confirm business owner"
        disabled={change.isPending || email === (owners.owner?.email ?? "")}
        onConfirm={() => {
          change.mutate();
        }}
      />
      {directory && <Refused error={people.error} />}
      <Refused error={change.error} />
      {directory && people.data && !people.data.complete && (
        <p className="text-meta text-ink-secondary">
          Only the first {people.data.people.length} people are shown.
        </p>
      )}
    </div>
  );
}
