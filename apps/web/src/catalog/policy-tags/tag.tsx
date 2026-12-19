import { useQuery } from "@tanstack/react-query";
import { getRouteApi, Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { ApiError } from "../../api/client";
import { DataRow, DataTable } from "../../shell/data-table";
import { Hint } from "../../shell/hint";
import {
  maskMeaning,
  maskResult,
  sentenceCase,
  TOTALS,
} from "../../shell/mask-words";
import {
  Breadcrumbs,
  catalogCrumb,
  DetailColumns,
  Section,
} from "../../shell/page";
import { ErrorState, Loading } from "../../shell/states";
import { sentence } from "../../shell/text";
import { meQuery } from "../../api/account";
import { CarrierLink, ParentLink } from "./carrier-link";
import {
  type Carrier,
  columnsByLayer,
  fieldsByDataset,
  policyTagPeopleQuery,
  policyTagQuery,
  type PolicyTag,
} from "./data";
import { Problems } from "./problems";
import {
  CUT,
  DECLASSIFIED_HINT,
  READERS_HINT,
  REPOSITORY_HINT,
  TOTALS_HINT,
} from "./words";

const TRAIL = [
  catalogCrumb,
  { label: "Policy tags", link: { to: "/catalog/policy-tags" } },
] as const;

export default function PolicyTagPage() {
  const { name } = getRouteApi(
    "/shell/tree/catalog/policy-tags/$name",
  ).useParams();
  const tag = useQuery(policyTagQuery(name));
  if (tag.error instanceof ApiError && tag.error.status === 404)
    return (
      <>
        <Breadcrumbs trail={TRAIL} />
        <h1 className="page-title">Policy tag not found</h1>
        <p className="page-note">
          The project declares no policy tag by this name.
        </p>
        <Link to="/catalog/policy-tags" className="mb-button mt-4">
          View all policy tags
        </Link>
      </>
    );
  if (tag.error) return <ErrorState error={tag.error} />;
  if (tag.isPending) return <Loading what="the policy tag" />;
  return <PolicyTagContent tag={tag.data} />;
}

/** Links side by side that wrap, as a table's columns or a model's fields. */
function Links({
  items,
  dataset,
}: {
  items: readonly Carrier[];
  dataset?: string;
}) {
  return (
    <ul className="flex flex-wrap gap-x-4 gap-y-1">
      {items.map((carrier) => (
        <li key={carrier.id ?? carrier.name}>
          <CarrierLink
            carrier={carrier}
            {...(dataset !== undefined && { dataset })}
          />
        </li>
      ))}
    </ul>
  );
}

function Fact({
  term,
  hint,
  children,
}: {
  term: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <div>
      <dt className="hinted min-h-6">
        {term}
        {hint !== undefined && <Hint about={term}>{hint}</Hint>}
      </dt>
      <dd>{children}</dd>
    </div>
  );
}

function Words({ title, items }: { title: string; items: readonly string[] }) {
  if (items.length === 0) return null;
  return (
    <div>
      <h3 className="font-medium text-ink">{title}</h3>
      <ul className="mt-1 list-disc space-y-1 ps-5">
        {items.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>
    </div>
  );
}

/** What carries the tag in one dataset or layer, a line per model or table. */
function Group({
  heading,
  children,
}: {
  heading: ReactNode;
  children: ReactNode;
}) {
  return (
    <section>
      <h3 className="text-meta font-medium text-ink">{heading}</h3>
      <ul className="mt-1 divide-y divide-border border-t border-border">
        {children}
      </ul>
    </section>
  );
}

function Place({ name, children }: { name: ReactNode; children: ReactNode }) {
  return (
    <li className="grid gap-x-6 gap-y-1 py-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
      <div className="min-w-0 font-medium break-words">{name}</div>
      {children}
    </li>
  );
}

/** The people and service accounts that see the real values, for an admin. */
function Readers({ name }: { name: string }) {
  const found = useQuery(policyTagPeopleQuery(name));
  if (found.isPending) return <Loading what="people" />;
  if (found.error) return <ErrorState error={found.error} />;
  const { people, service_accounts: accounts, truncated } = found.data;
  return (
    <>
      {people.length === 0 && accounts.length === 0 && (
        <p className="text-ink-muted">Nobody yet.</p>
      )}
      {people.length > 0 && (
        <ul className="space-y-1" aria-label="People">
          {people.map((person) => (
            <li key={person.id} className="[overflow-wrap:anywhere]">
              {person.email}
              {person.title !== null && (
                <span className="block text-meta text-ink-muted">
                  {person.title}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
      {accounts.length > 0 && (
        <ul className="mt-2 space-y-1" aria-label="Service accounts">
          {accounts.map((account) => (
            <li key={account.name} className="[overflow-wrap:anywhere]">
              {account.name}
              <span className="block text-meta text-ink-muted">
                Service account
              </span>
            </li>
          ))}
        </ul>
      )}
      {truncated && <p className="mt-2 text-meta text-ink-muted">{CUT}</p>}
      <Link to="/admin/access" className="link mt-2 inline-block">
        Open Access
      </Link>
    </>
  );
}

export function PolicyTagContent({ tag }: { tag: PolicyTag }) {
  const { data: me } = useQuery(meQuery);
  const datasets = fieldsByDataset(tag.carriers);
  const layers = columnsByLayer(tag.carriers);
  const admin = me?.may_admin === true;
  const main = (
    <>
      {tag.problems.length > 0 && (
        <Section title="Problems">
          <Problems problems={tag.problems} />
        </Section>
      )}
      {datasets.length > 0 && (
        <Section title="In datasets">
          <div className="space-y-5">
            {datasets.map(({ name, label, metrics, models }) => (
              <Group
                key={name}
                heading={
                  <Link
                    to="/catalog/datasets/$name"
                    params={{ name }}
                    className="hover:underline"
                  >
                    {label ?? sentence(name)}
                  </Link>
                }
              >
                {metrics.length > 0 && (
                  <Place name="Metrics">
                    <Links items={metrics} />
                  </Place>
                )}
                {models.map(({ parent, items }) => (
                  <Place
                    key={parent.id}
                    name={<ParentLink parent={parent} dataset={name} />}
                  >
                    <Links items={items} dataset={name} />
                  </Place>
                ))}
              </Group>
            ))}
          </div>
        </Section>
      )}
      {layers.length > 0 && (
        <Section title="In tables">
          <div className="space-y-5">
            {layers.map(({ layer, label, tables }) => (
              <Group key={layer} heading={label}>
                {tables.map(({ parent, items }) => (
                  <Place key={parent.id} name={<ParentLink parent={parent} />}>
                    <Links items={items} />
                  </Place>
                ))}
              </Group>
            ))}
          </div>
        </Section>
      )}
      {tag.carriers.length === 0 && (
        <p className="text-ink-muted">Nothing you can see carries this tag.</p>
      )}
      {tag.declassified.length > 0 && (
        <section aria-label="No longer carries it">
          <div className="hinted mb-2">
            <h2 className="section-title">No longer carries it</h2>
            <Hint about="No longer carries it">{DECLASSIFIED_HINT}</Hint>
          </div>
          <DataTable
            label="Columns that no longer carry the tag"
            head={["Column", "Table", "Why"]}
          >
            {tag.declassified.map((column) => (
              <DataRow
                key={column.id}
                cells={[
                  <CarrierLink key="column" carrier={column} />,
                  <ParentLink key="table" parent={column.parent} />,
                  column.reason,
                ]}
              />
            ))}
          </DataTable>
        </section>
      )}
      {(tag.applies_when !== null ||
        tag.examples.length > 0 ||
        tag.not_examples.length > 0) && (
        <Section title="When to use it">
          <div className="max-w-(--measure) space-y-4">
            {tag.applies_when !== null && <p>{tag.applies_when}</p>}
            <Words title="Examples" items={tag.examples} />
            <Words title="Not these" items={tag.not_examples} />
          </div>
        </Section>
      )}
      {tag.truncated && <p className="text-meta text-ink-muted">{CUT}</p>}
    </>
  );
  const side = (
    <dl className="facts">
      {tag.readers !== null && (
        <Fact term="Roles that see the real value" hint={READERS_HINT}>
          {tag.readers.roles.length === 0 ? (
            "None"
          ) : (
            <ul className="space-y-1">
              {tag.readers.roles.map((role) => (
                <li key={role} className="[overflow-wrap:anywhere]">
                  {role}
                </li>
              ))}
            </ul>
          )}
          {tag.readers.truncated && (
            <p className="text-meta text-ink-muted">{CUT}</p>
          )}
        </Fact>
      )}
      {admin && (
        <Fact term="People who see the real value">
          <Readers name={tag.name} />
        </Fact>
      )}
      {tag.owner !== null && (
        <Fact term="Owner">
          <span className="[overflow-wrap:anywhere]">{tag.owner}</span>
        </Fact>
      )}
    </dl>
  );
  return (
    <>
      <Breadcrumbs trail={TRAIL} />
      <div className="hinted">
        <h1 className="page-title [overflow-wrap:anywhere]">{tag.name}</h1>
        <Hint about="Policy tags">{REPOSITORY_HINT}</Hint>
      </div>
      {tag.description !== null && (
        <p className="page-note">{tag.description}</p>
      )}
      <dl className="facts mt-4 flex-row flex-wrap gap-x-10">
        <Fact term="You see">
          <strong className="font-medium text-ink">
            {tag.masked ? sentenceCase(maskResult(tag)) : "The real value"}
          </strong>
        </Fact>
        <Fact term="Without access" hint={maskMeaning(tag.mask)}>
          {sentenceCase(maskResult(tag))}
        </Fact>
        <Fact
          term="Totals without access"
          hint={`${TOTALS_HINT} ${TOTALS[tag.aggregates].meaning}`}
        >
          {TOTALS[tag.aggregates].label}
        </Fact>
      </dl>
      {tag.readers === null && tag.owner === null && !admin ? (
        <div className="block-stack mt-6 flex min-w-0 flex-col">{main}</div>
      ) : (
        <DetailColumns
          sideLabel="Who sees the real value"
          main={main}
          side={side}
        />
      )}
    </>
  );
}
