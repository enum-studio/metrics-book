import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Database } from "lucide-react";
import { useId, useState, type SubmitEvent } from "react";
import resourceMetadata from "../../../../stack/runner/src/metrics_book_runner/warehouses/resource_metadata.json";
import { ConfirmButton, Page, Refused } from "../admin/ui";
import { api, ApiError, read } from "../api/client";
import type { paths } from "../api/schema";
import { ErrorState, Loading, RefusalState } from "../shell/states";
import "./warehouse-resources.css";
import { resourcesQuery } from "./warehouse-data";

type ResourceRoute = paths["/api/v1/settings/warehouse-resources"];
type Resources =
  ResourceRoute["get"]["responses"][200]["content"]["application/json"];
type Policy =
  ResourceRoute["put"]["requestBody"]["content"]["application/json"];

type Field = {
  key: keyof Policy;
  label: string;
  unit: string;
  min: number;
  max: number;
  description?: string;
};

const { limits } = resourceMetadata;

function localProfileFields(name: string, timeoutMax: number | null): Field[] {
  return [
    {
      key: "profile_memory_mib",
      label: "Working memory",
      unit: "MiB",
      ...limits.profile_memory_mib,
      description: `Memory available to the ${name} engine during a profile.`,
    },
    {
      key: "profile_threads",
      label: "Threads",
      unit: "threads",
      ...limits.profile_threads,
    },
    {
      key: "profile_timeout_seconds",
      label: "Query timeout",
      unit: "seconds",
      min: limits.profile_timeout_seconds.min,
      max: timeoutMax ?? limits.profile_timeout_seconds.max,
    },
  ];
}

const WARNING_FIELD: Field = {
  key: "soft_percent",
  label: "Warning threshold",
  unit: "%",
  description: "Alerts require a configured monitoring receiver.",
  ...limits.soft_percent,
};

const BUDGETS: Record<
  Exclude<Resources["unit"], "none">,
  {
    unit: string;
    profileField: Field;
    usageDescription: (name: string) => string;
  }
> = {
  bytes: {
    unit: "GB",
    profileField: {
      key: "profile_max_bytes",
      label: "Maximum data per profile",
      unit: "GB",
      min: 0,
      max: resourceMetadata.maximum_units,
    },
    usageDescription: (name) =>
      `Usage includes bytes reserved for supported on-demand queries and billed bytes reported for monitored jobs. Use ${name} project quotas to cover other clients.`,
  },
  warehouse_seconds: {
    unit: "seconds",
    profileField: {
      key: "profile_timeout_seconds",
      label: "Profile statement timeout",
      unit: "seconds",
      ...limits.profile_timeout_seconds,
    },
    usageDescription: (name) =>
      `Usage combines reserved statement seconds and measured seconds for monitored jobs. Use a ${name} resource monitor for credit quotas on the warehouse.`,
  },
};

function budgetFields(unit: string): Field[] {
  return [
    {
      key: "overall_daily_limit",
      label: "Daily warehouse limit",
      unit,
      min: 0,
      max: resourceMetadata.maximum_units,
    },
    {
      key: "profile_daily_limit",
      label: "Daily profiling limit",
      unit,
      min: 0,
      max: resourceMetadata.maximum_units,
      description: "Part of the daily warehouse limit.",
    },
    WARNING_FIELD,
  ];
}

// GB are decimal here, like the warehouse billing units. Keep every byte when
// editing a policy saved via the API, even at the integer range boundary.
function inputValue(amount: number, unit: string): string {
  if (unit !== "GB") return String(amount);
  const digits = String(amount).padStart(10, "0");
  const fraction = digits.slice(-9).replace(/0+$/u, "");
  return fraction ? `${digits.slice(0, -9)}.${fraction}` : digits.slice(0, -9);
}

function parseValue(value: string, field: Field): number | undefined {
  const isGb = field.unit === "GB";
  if (!(isGb ? /^\d+(?:\.\d{1,9})?$/u : /^\d+$/u).test(value)) {
    return undefined;
  }
  const [whole = "", fraction = ""] = value.split(".");
  const amount = Number(isGb ? whole + fraction.padEnd(9, "0") : whole);
  return Number.isSafeInteger(amount) &&
    amount >= field.min &&
    amount <= field.max
    ? amount
    : undefined;
}

function displayValue(amount: number, unit: string): string {
  const label =
    amount === 1 && (unit === "threads" || unit === "seconds")
      ? unit.slice(0, -1)
      : unit;
  return `${unit === "GB" ? inputValue(amount, unit) : amount.toLocaleString()} ${label}`;
}

function ResourceField({
  field,
  value,
  onChange,
}: {
  field: Field;
  value: number;
  onChange?: (value: string) => void;
}) {
  const id = useId();
  return (
    <div
      className={
        onChange ? "resource-field resource-field-editable" : "resource-field"
      }
    >
      <div>
        {onChange ? (
          <label className="resource-field-label" htmlFor={id}>
            {field.label}
          </label>
        ) : (
          <p className="resource-field-label">{field.label}</p>
        )}
        {field.description && (
          <p className="resource-help" id={id + "-help"}>
            {field.description}
          </p>
        )}
      </div>
      {onChange ? (
        <div className="resource-input">
          <input
            id={id}
            className="field w-full"
            aria-describedby={
              id + "-unit" + (field.description ? " " + id + "-help" : "")
            }
            type="text"
            inputMode={field.unit === "GB" ? "decimal" : "numeric"}
            defaultValue={inputValue(value, field.unit)}
            onChange={(event) => {
              onChange(event.target.value);
            }}
          />
          <span id={id + "-unit"}>{field.unit}</span>
        </div>
      ) : (
        <span className="resource-readout">
          {displayValue(value, field.unit)}
        </span>
      )}
    </div>
  );
}

function BudgetUsage({
  label,
  used,
  limit,
  unit,
  softPercent,
}: {
  label: string;
  used: number;
  limit: number;
  unit: string;
  softPercent: number;
}) {
  const warning =
    limit > 0 && BigInt(used) * 100n >= BigInt(limit) * BigInt(softPercent);
  return (
    <div className="resource-usage">
      <p>
        <span>{label}</span>
        <span className="resource-readout">
          {displayValue(used, unit)} allocated / {displayValue(limit, unit)}
        </span>
      </p>
      {limit > 0 && (
        <progress
          aria-label={label}
          className={warning ? "resource-warning" : undefined}
          max={limit}
          value={Math.min(used, limit)}
        />
      )}
      {warning && (
        <span className="resource-threshold text-worse">
          Warning threshold reached
        </span>
      )}
    </div>
  );
}

export function WarehouseResourceForm({
  resources,
  onSave,
  onReset,
  saving = false,
}: {
  resources: Resources;
  onSave?: (policy: Policy) => void;
  onReset?: () => void;
  saving?: boolean;
}) {
  const [changes, setChanges] = useState<Partial<Record<keyof Policy, string>>>(
    {},
  );
  const [error, setError] = useState<string>();
  const { warehouse, unit, policy, usage, configured } = resources;
  const metadata = resourceMetadata.warehouses[warehouse];
  const budget = unit === "none" ? undefined : BUDGETS[unit];
  const profileFields = budget
    ? [budget.profileField]
    : localProfileFields(metadata.name, metadata.profile_timeout_max_seconds);
  const dailyFields = budget ? budgetFields(budget.unit) : [];
  const fields = [...profileFields, ...dailyFields];
  const changed =
    (budget !== undefined && !configured) ||
    fields.some((field) => {
      const value = changes[field.key];
      return (
        value !== undefined &&
        inputValue(policy[field.key], field.unit) !== value
      );
    });

  function submit(event: SubmitEvent) {
    event.preventDefault();
    if (!onSave || !changed || saving) return;
    const next = { ...policy };
    for (const field of fields) {
      const raw = changes[field.key];
      if (raw === undefined) continue;
      const value = parseValue(raw, field);
      if (value === undefined) {
        setError(
          `${field.label} must be between ${inputValue(field.min, field.unit)} and ${inputValue(field.max, field.unit)} ${field.unit}.`,
        );
        return;
      }
      next[field.key] = value;
    }
    if (budget && next.profile_daily_limit > next.overall_daily_limit) {
      setError("The profiling limit must fit within the warehouse limit.");
      return;
    }
    setError(undefined);
    onSave(next);
  }

  function renderField(field: Field) {
    return (
      <ResourceField
        key={field.key}
        field={field}
        value={policy[field.key]}
        onChange={
          onSave
            ? (value) => {
                setError(undefined);
                setChanges((previous) => ({ ...previous, [field.key]: value }));
              }
            : undefined
        }
      />
    );
  }

  return (
    <form className="resource-settings" onSubmit={submit}>
      <div className="resource-warehouse">
        <Database size={20} aria-hidden="true" />
        <div>
          <p className="resource-help">Active warehouse</p>
          <p className="section-title">{metadata.name}</p>
        </div>
      </div>
      {!metadata.policy_supported ? (
        <p className="resource-help">
          Resource controls are unavailable for {metadata.name}.
        </p>
      ) : (
        <fieldset disabled={saving} className="resource-settings">
          <legend className="sr-only">Warehouse resource policy</legend>
          {budget && (
            <section
              className="resource-section"
              aria-labelledby="daily-budget"
            >
              <header>
                <h2 className="section-title" id="daily-budget">
                  Daily budgets
                </h2>
                <p className="resource-help">
                  Budgets reset at midnight UTC. A saved limit of zero blocks
                  work covered by that budget.
                </p>
                <p className="resource-help">
                  {budget.usageDescription(metadata.name)}
                </p>
              </header>
              <p className="resource-note">
                {configured
                  ? "dbt and dlt jobs can run while usage is below the limit and monitoring is available. Metrics Book stops the job and requests warehouse cancellation at the hard limit. Usage can rise while the warehouse reports and cancels work."
                  : "Enabling a budget monitors new dbt and dlt jobs and stops them at the hard limit. Usage can rise while the warehouse reports and cancels work."}
              </p>
              <p className="resource-help">
                Interactive queries, publication and rollback pause while a
                cloud budget is enabled.
              </p>
              {configured && (
                <div className="resource-usage-list">
                  <BudgetUsage
                    label="Warehouse today"
                    used={usage.overall}
                    limit={policy.overall_daily_limit}
                    unit={budget.unit}
                    softPercent={policy.soft_percent}
                  />
                  <BudgetUsage
                    label="Profiling today"
                    used={usage.profiling}
                    limit={policy.profile_daily_limit}
                    unit={budget.unit}
                    softPercent={policy.soft_percent}
                  />
                </div>
              )}
              <div className="resource-fields">
                {dailyFields.map(renderField)}
              </div>
            </section>
          )}
          <section
            className="resource-section"
            aria-labelledby="profiling-budget"
          >
            <header>
              <h2 className="section-title" id="profiling-budget">
                Profiling
              </h2>
              <p className="resource-help">
                {budget
                  ? "Cloud profiling is unavailable. Save limits for when profiling becomes available."
                  : "Limits apply to each profiler run. The profiler uses no temporary disk space."}
              </p>
            </header>
            <div className="resource-fields">
              {profileFields.map(renderField)}
            </div>
          </section>
          {error && (
            <p className="text-worse" role="alert">
              {error}
            </p>
          )}
          {onSave && (
            <div className="resource-actions">
              <button
                type="submit"
                className="mb-button primary"
                disabled={saving || !changed}
              >
                {saving
                  ? "Working…"
                  : budget && !configured
                    ? "Enable budgets"
                    : "Save limits"}
              </button>
              {configured && onReset && (
                <ConfirmButton
                  label="Use project defaults"
                  question={
                    budget
                      ? "Remove these daily limits and return to the project defaults? Today’s usage will still count if you set limits again."
                      : "Return these profiler settings to the project defaults?"
                  }
                  confirm="Restore defaults"
                  onConfirm={onReset}
                />
              )}
            </div>
          )}
        </fieldset>
      )}
    </form>
  );
}

const DEMO_RESOURCES: Resources = {
  revision: "0",
  warehouse: "duckdb",
  unit: "none",
  configured: false,
  usage: { overall: 0, profiling: 0 },
  policy: {
    ...resourceMetadata.defaults,
    profile_timeout_seconds:
      resourceMetadata.warehouses.duckdb.profile_timeout_default_seconds,
  },
};

export function DemoWarehouseResources() {
  return <WarehouseResourceForm resources={DEMO_RESOURCES} />;
}

export default function WarehouseResources() {
  const queryClient = useQueryClient();
  const resources = useQuery(resourcesQuery);
  const update = useMutation({
    mutationFn: ({
      policy,
      revision,
    }: {
      policy: Policy | null;
      revision: string;
    }) => {
      const params = { query: { expected_revision: revision } };
      return policy === null
        ? read(api.DELETE("/api/v1/settings/warehouse-resources", { params }))
        : read(
            api.PUT("/api/v1/settings/warehouse-resources", {
              params,
              body: policy,
            }),
          );
    },
    onSuccess: (data) => {
      queryClient.setQueryData(resourcesQuery.queryKey, data);
    },
  });

  return (
    <Page
      title="Warehouse"
      note="Control what Metrics Book can use for profiling and other warehouse work."
    >
      {resources.isPending ? (
        <Loading what="warehouse resources" />
      ) : resources.error ? (
        resources.error instanceof ApiError &&
        resources.error.status === 403 ? (
          <RefusalState error={resources.error} />
        ) : (
          <ErrorState error={resources.error} />
        )
      ) : (
        <WarehouseResourceForm
          key={resources.data.revision}
          resources={resources.data}
          saving={update.isPending}
          onSave={(policy) => {
            update.mutate({ policy, revision: resources.data.revision });
          }}
          onReset={() => {
            update.mutate({ policy: null, revision: resources.data.revision });
          }}
        />
      )}
      <Refused error={update.error} />
      {update.error instanceof ApiError && update.error.status === 409 && (
        <button
          type="button"
          className="btn"
          onClick={() => {
            void resources.refetch().then((result) => {
              if (result.isSuccess) update.reset();
            });
          }}
        >
          Reload limits
        </button>
      )}
      {update.isSuccess && (
        <p role="status">
          {update.variables.policy === null
            ? "Project defaults restored."
            : "Warehouse limits saved."}
        </p>
      )}
    </Page>
  );
}
