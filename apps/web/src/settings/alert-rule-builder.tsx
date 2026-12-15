import { sentence } from "../shell/text";
import {
  editorNames,
  type AlertTeam,
  type VisibleTeamAlert,
  type TeamInput,
} from "./team-alert-data";
import { AlertMetricInput } from "./alert-metric-input";
import {
  AlertRecipients,
  DEMO_RECIPIENTS,
  type AlertRecipientContext,
} from "./alert-recipients";
import { Bell, Download } from "lucide-react";
import { useId, useState, type SubmitEvent } from "react";
import { Select } from "../shell/page";
import {
  ALERT_METRIC,
  alertRuleStarter,
  type AlertRuleStarter,
} from "./alert-rule-starters";
import type { PersonalAlertInput } from "./personal-alert-data";
import "./alert-rule-builder.css";

const CHANGE_SIGNS = { increase: "+", decrease: "-", either: "±" };
const NAME = /^[a-z][a-z0-9_]*$/;
const DIMENSION = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/;
const PERCENT = /^\d+(?:\.\d+)?$/;
const DECIMAL = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;

/** The "Who gets it" value for the reviewed project file; no role is spelled this way. */
const PROJECT = "@project";

const DEFAULT_DRAFT = {
  name: "",
  metric: "",
  condition: "decrease",
  threshold: "10",
  /** The far bound of a range: at most for above, at least for below. */
  limit: "",
  comparison: "prior_period",
  grain: "week",
  severity: "warning",
  by: "",
  records: "",
};

function names(value: string) {
  return value.trim() ? value.split(",").map((part) => part.trim()) : [];
}

function validNames(values: string[], pattern: RegExp) {
  return (
    values.every((value) => pattern.test(value)) &&
    new Set(values).size === values.length
  );
}

const CHANNEL_LABELS = {
  inbox: "Inbox",
  email: "Email",
  slack: "Slack",
} as const;
type Channel = keyof typeof CHANNEL_LABELS;
type Condition = PersonalAlertInput["when"] | { outside: "expected" };
type Draft = typeof DEFAULT_DRAFT;

function condition(draft: Draft): Condition | null {
  const threshold = draft.threshold.trim();
  if (draft.condition === "outside") return { outside: "expected" };
  if (Object.hasOwn(CHANGE_SIGNS, draft.condition)) {
    if (!PERCENT.test(threshold) || !Number.isFinite(Number(threshold)))
      return null;
    const sign = CHANGE_SIGNS[draft.condition as keyof typeof CHANGE_SIGNS];
    return {
      change: `${sign}${threshold}%`,
      against:
        draft.comparison === "prior_year" ? "prior_year" : "prior_period",
    };
  }
  if (!DECIMAL.test(threshold) || !Number.isFinite(Number(threshold)))
    return null;
  const limit = draft.limit.trim();
  if (limit && (!DECIMAL.test(limit) || !Number.isFinite(Number(limit))))
    return null;
  if (draft.condition === "above") {
    if (limit && Number(limit) <= Number(threshold)) return null;
    return limit
      ? { above: Number(threshold), at_most: Number(limit) }
      : { above: Number(threshold) };
  }
  if (limit && Number(limit) >= Number(threshold)) return null;
  return limit
    ? { below: Number(threshold), at_least: Number(limit) }
    : { below: Number(threshold) };
}

/** A far bound on the wrong side of the threshold: the range would be empty. */
function limitWrongSide({ condition, threshold, limit }: Draft) {
  if (!DECIMAL.test(threshold.trim()) || !DECIMAL.test(limit.trim()))
    return false;
  return condition === "above"
    ? Number(limit) <= Number(threshold)
    : Number(limit) >= Number(threshold);
}

function yaml(draft: Draft, trigger: Condition | null, notify: string[]) {
  const metric = draft.metric.trim();
  const by = names(draft.by);
  const records = draft.records.trim();
  if (
    !NAME.test(draft.name.trim()) ||
    !ALERT_METRIC.test(metric) ||
    !trigger ||
    !notify.length ||
    !validNames(by, DIMENSION) ||
    (records && !NAME.test(records))
  )
    return null;

  const when =
    "change" in trigger
      ? `  change: "${trigger.change}"\n  against: ${trigger.against}`
      : "outside" in trigger
        ? "  outside: expected"
        : "above" in trigger
          ? `  above: ${draft.threshold.trim()}${draft.limit.trim() ? `\n  at_most: ${draft.limit.trim()}` : ""}`
          : `  below: ${draft.threshold.trim()}${draft.limit.trim() ? `\n  at_least: ${draft.limit.trim()}` : ""}`;
  return [
    `metric: ${JSON.stringify(metric)}`,
    "when:",
    when,
    ...(by.length
      ? [`by: [${by.map((value) => JSON.stringify(value)).join(", ")}]`]
      : []),
    `grain: ${draft.grain}`,
    `severity: ${draft.severity}`,
    `notify: [${notify.map((value) => JSON.stringify(value)).join(", ")}]`,
    ...(records
      ? [
          "follow_up:",
          `  records: ${JSON.stringify(records)}`,
          "  assign: owner",
        ]
      : []),
    "",
  ].join("\n");
}

export function AlertRuleBuilder({
  demo,
  metric,
  starter,
  delivery,
  recipients,
  savePersonal,
  saving = false,
  teams = [],
  saveTeam,
  initial,
  onCancel,
}: {
  demo: boolean;
  metric?: string;
  starter?: AlertRuleStarter;
  delivery?: { available: string[]; defaults: string[] };
  recipients?: AlertRecipientContext;
  savePersonal?: (input: PersonalAlertInput) => void;
  saving?: boolean;
  teams?: AlertTeam[];
  saveTeam?: (team: string, input: TeamInput) => void;
  initial?: VisibleTeamAlert;
  onCancel?: () => void;
}) {
  const template = alertRuleStarter(starter);
  const [who, setWho] = useState(
    initial?.team ?? (starter === "outside_expected_range" ? PROJECT : ""),
  );
  const shared = who === PROJECT;
  const scope = shared ? "" : who;
  const team = teams.find((each) => each.role === scope);
  const editable = teams.filter((each) => each.can_edit && each.declared);
  const [label, setLabel] = useState(
    initial?.label ?? (demo ? (template?.title ?? "Weekly sales drop") : ""),
  );
  const [notify, setNotify] = useState(["owner"]);
  const [selectedChannels, setChannels] = useState<Channel[] | null>(null);
  const group = useId();
  const available = (Object.keys(CHANNEL_LABELS) as Channel[]).filter(
    (channel) => delivery?.available.includes(channel),
  );
  const [draft, setDraft] = useState(() => ({
    ...DEFAULT_DRAFT,
    ...template?.draft,
    name: demo
      ? metric
        ? `example_${starter ?? "metric_drop"}`
        : (template?.demo.name ?? "net_sales_down")
      : "",
    ...(initial
      ? {
          grain: initial.grain,
          severity: initial.severity,
          condition:
            "change" in initial.when
              ? initial.when.change.startsWith("-")
                ? "decrease"
                : initial.when.change.startsWith("+")
                  ? "increase"
                  : "either"
              : "above" in initial.when
                ? "above"
                : "outside" in initial.when
                  ? "outside"
                  : "below",
          threshold:
            "change" in initial.when
              ? initial.when.change.replace(/^[+\-±]/u, "").replace(/%$/u, "")
              : String(
                  "above" in initial.when
                    ? initial.when.above
                    : "below" in initial.when
                      ? initial.when.below
                      : "",
                ),
          limit: String(
            ("at_most" in initial.when ? initial.when.at_most : undefined) ??
              ("at_least" in initial.when
                ? initial.when.at_least
                : undefined) ??
              "",
          ),
          comparison:
            "change" in initial.when ? initial.when.against : "prior_period",
        }
      : {}),
    metric:
      initial?.metric ??
      metric ??
      (demo
        ? (template?.demo.metric ?? "ecommerce_sales.total_net_sales_excl_vat")
        : ""),
  }));
  const conditionName =
    !shared && !scope && draft.condition === "outside"
      ? "decrease"
      : draft.condition;
  const effectiveDraft =
    conditionName === draft.condition
      ? draft
      : {
          ...draft,
          condition: conditionName,
          threshold: draft.threshold || "10",
        };
  const trigger = condition(effectiveDraft);
  const definition = shared ? yaml(draft, trigger, notify) : null;
  const personalCondition = trigger && !("outside" in trigger) ? trigger : null;
  const personMetric = draft.metric.trim();
  const canCreate = Boolean(
    label.trim() &&
    personMetric.length <= 200 &&
    ALERT_METRIC.test(personMetric) &&
    personMetric.includes(".") &&
    (scope ? trigger : personalCondition) &&
    trigger &&
    (!("change" in trigger) || trigger.change.length <= 64) &&
    (savePersonal || saveTeam),
  );
  const filename = `${draft.name.trim()}.yml`;
  const comparison = Object.hasOwn(CHANGE_SIGNS, conditionName);
  function edit(field: keyof typeof DEFAULT_DRAFT, value: string) {
    setDraft((previous) => ({ ...previous, [field]: value }));
  }

  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (demo || saving) return;
    if (!shared) {
      if (canCreate && scope && saveTeam && trigger) {
        saveTeam(scope, {
          label: label.trim(),
          metric: personMetric,
          when: trigger,
          grain: draft.grain as TeamInput["grain"],
          severity: draft.severity as TeamInput["severity"],
        });
      } else if (canCreate && personalCondition && savePersonal) {
        const saveInput: PersonalAlertInput = {
          label: label.trim(),
          metric: personMetric,
          when: personalCondition,
          grain: draft.grain as PersonalAlertInput["grain"],
          severity: draft.severity as PersonalAlertInput["severity"],
          ...(selectedChannels !== null && { channels: selectedChannels }),
        };
        savePersonal(saveInput);
      }
      return;
    }
    if (!definition) return;
    const url = URL.createObjectURL(
      new Blob([definition], { type: "application/yaml" }),
    );
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    link.click();
    window.setTimeout(() => {
      URL.revokeObjectURL(url);
    }, 1_000);
  }

  return (
    <section
      className="panel alert-rule-builder"
      id={initial ? `edit-alert-${initial.id}` : "draft-alert"}
      aria-label={
        demo
          ? "Example alert setup"
          : initial
            ? `Edit ${initial.label}`
            : "Set up an alert"
      }
    >
      <header>
        <h2 className="section-title">
          {demo
            ? "Example alert setup"
            : initial
              ? `Edit ${initial.label}`
              : "Set up an alert"}
        </h2>
        <p className="text-ink-secondary">
          {template?.description ??
            "Choose what to watch and when to send an alert."}
        </p>
      </header>
      <p className="alert-rule-mode-note text-ink-secondary">
        {shared
          ? "Shared rules activate after your project change is reviewed and deployed."
          : scope
            ? "Team alerts reach every member through their delivery settings."
            : "Personal alerts are active as soon as you create them. Only you receive them."}
      </p>
      <form onSubmit={submit}>
        <fieldset
          disabled={saving || Boolean(initial)}
          className="mb-4 grid gap-2"
        >
          <legend className="font-semibold">Who gets it</legend>
          {[
            { role: "", label: "Only me", note: "" },
            ...editable.map((each) => ({
              role: each.role,
              label: `The ${sentence(each.role)} team`,
              note: `${String(each.member_count)} people get it · changed by ${editorNames(each.editors)}`,
            })),
            {
              role: PROJECT,
              label: "Everyone the project names (a reviewed file)",
              note: "",
            },
          ]
            .filter((each) => !initial || each.role === who)
            .map((each) => (
              <label key={each.role} className="grid gap-0.5">
                <span>
                  <input
                    type="radio"
                    name={`${group}-scope`}
                    value={each.role}
                    checked={who === each.role}
                    onChange={() => {
                      setWho(each.role);
                    }}
                  />{" "}
                  {each.label}
                </span>
                {each.note && (
                  <>
                    {" "}
                    <span className="text-ink-secondary">{each.note}</span>
                  </>
                )}
              </label>
            ))}
          <p className="text-ink-secondary">
            {team
              ? `All ${String(team.member_count)} people in ${sentence(team.role)} see it and get it. Each can mute it for themselves. ${editorNames(team.editors)} can change it, and every change shows in its history.`
              : shared
                ? "The project names who gets it in the file."
                : "Only you get this."}
            {!initial &&
              !editable.length &&
              !shared &&
              " You can make team alerts for teams where you are an alert editor."}
          </p>
        </fieldset>
        <fieldset className="alert-rule-fields" disabled={demo || saving}>
          <legend className="sr-only">Alert definition</legend>
          {shared ? (
            <label>
              Rule ID
              <input
                className="field"
                name="name"
                autoComplete="off"
                placeholder="weekly_sales_drop"
                value={draft.name}
                onChange={(event) => {
                  edit("name", event.target.value);
                }}
              />
            </label>
          ) : (
            <label>
              Alert name
              <input
                className="field"
                name="label"
                autoComplete="off"
                placeholder="Weekly sales drop"
                maxLength={120}
                value={label}
                onChange={(event) => {
                  setLabel(event.target.value);
                }}
              />
            </label>
          )}
          <fieldset disabled={Boolean(initial)} className="min-w-0">
            <AlertMetricInput
              demo={demo || Boolean(initial)}
              value={draft.metric}
              onChange={(value) => {
                edit("metric", value);
              }}
            />
          </fieldset>
          <label>
            Trigger when the metric
            <Select
              name="condition"
              value={conditionName}
              onChange={(event) => {
                // A far bound belongs to one side, so it does not carry over.
                setDraft((previous) => ({
                  ...previous,
                  condition: event.target.value,
                  limit: "",
                }));
              }}
            >
              <option value="decrease">Decreases by at least</option>
              <option value="increase">Increases by at least</option>
              <option value="either">Changes by at least</option>
              <option value="above">Is above</option>
              <option value="below">Is below</option>
              {(shared || scope) && (
                <option value="outside">Is outside its expected range</option>
              )}
            </Select>
          </label>
          {conditionName !== "outside" && (
            <label>
              {comparison ? "Change (%)" : "Threshold (metric units)"}
              <input
                className="field"
                name="threshold"
                inputMode="decimal"
                value={effectiveDraft.threshold}
                onChange={(event) => {
                  edit("threshold", event.target.value);
                }}
              />
            </label>
          )}
          {(conditionName === "above" || conditionName === "below") && (
            <label>
              {conditionName === "above"
                ? "And at most (optional)"
                : "And at least (optional)"}
              <input
                className="field"
                name="limit"
                inputMode="decimal"
                value={draft.limit}
                onChange={(event) => {
                  edit("limit", event.target.value);
                }}
              />
              {limitWrongSide(draft) && (
                <span className="text-worse" role="alert">
                  {conditionName === "above"
                    ? `Use a number above ${draft.threshold.trim()}.`
                    : `Use a number below ${draft.threshold.trim()}.`}
                </span>
              )}
            </label>
          )}
          {comparison && (
            <label>
              Compare with
              <Select
                name="comparison"
                value={draft.comparison}
                onChange={(event) => {
                  edit("comparison", event.target.value);
                }}
              >
                <option value="prior_period">Prior period</option>
                <option value="prior_year">Same period last year</option>
              </Select>
            </label>
          )}
          {conditionName === "outside" && (
            <p className="alert-rule-wide text-ink-secondary">
              Define the metric’s expected range in{" "}
              <code>semantic/metric_values.yml</code>.
            </p>
          )}
          <label>
            Period
            <Select
              name="grain"
              value={draft.grain}
              onChange={(event) => {
                edit("grain", event.target.value);
              }}
            >
              <option value="day">Day</option>
              <option value="week">Week</option>
              <option value="month">Month</option>
            </Select>
          </label>
          <label>
            Severity
            <Select
              name="severity"
              value={draft.severity}
              onChange={(event) => {
                edit("severity", event.target.value);
              }}
            >
              <option value="info">Info</option>
              <option value="warning">Warning</option>
              <option value="critical">Critical</option>
            </Select>
          </label>
          {!shared && !scope && (
            <fieldset className="alert-rule-wide alert-rule-delivery">
              <legend className="font-semibold">Deliver to me</legend>
              <div className="alert-rule-delivery-options">
                <label>
                  <input
                    type="radio"
                    name={`${group}-delivery`}
                    checked={selectedChannels === null}
                    onChange={() => {
                      setChannels(null);
                    }}
                  />{" "}
                  Use notification defaults
                </label>
                <label>
                  <input
                    type="radio"
                    name={`${group}-delivery`}
                    checked={selectedChannels !== null}
                    onChange={() => {
                      setChannels(
                        available.filter((channel) =>
                          delivery?.defaults.includes(channel),
                        ),
                      );
                    }}
                  />{" "}
                  Choose channels
                </label>
              </div>
              {selectedChannels !== null && (
                <>
                  <div className="alert-rule-delivery-options">
                    {available.map((channel) => (
                      <label key={channel}>
                        <input
                          type="checkbox"
                          checked={selectedChannels.includes(channel)}
                          onChange={(event) => {
                            setChannels(
                              event.target.checked
                                ? [...selectedChannels, channel]
                                : selectedChannels.filter(
                                    (each) => each !== channel,
                                  ),
                            );
                          }}
                        />
                        {CHANNEL_LABELS[channel]}
                      </label>
                    ))}
                  </div>
                  {selectedChannels.length === 0 && (
                    <p className="text-ink-secondary">
                      This alert will be muted.
                    </p>
                  )}
                </>
              )}
            </fieldset>
          )}
          {shared && !demo && (
            <details className="alert-rule-wide alert-rule-advanced">
              <summary>Grouping and follow-up</summary>
              <div className="alert-rule-fields">
                <label>
                  Group by (optional)
                  <input
                    className="field"
                    name="by"
                    autoComplete="off"
                    placeholder="orders.country, products.category"
                    value={draft.by}
                    onChange={(event) => {
                      edit("by", event.target.value);
                    }}
                  />
                  <span className="text-ink-secondary">
                    Use model.dimension names from the metric’s dataset.
                  </span>
                </label>
                <label>
                  Follow-up record type (optional)
                  <input
                    className="field"
                    name="records"
                    autoComplete="off"
                    placeholder="alert_follow_up"
                    value={draft.records}
                    onChange={(event) => {
                      edit("records", event.target.value);
                    }}
                  />
                  <span className="text-ink-secondary">
                    Assigns a follow-up to the metric owner.
                  </span>
                </label>
              </div>
            </details>
          )}
        </fieldset>
        {shared && (
          <AlertRecipients
            context={demo ? DEMO_RECIPIENTS : recipients}
            selected={notify}
            onChange={setNotify}
          />
        )}
        {shared ? (
          <div className="alert-rule-output">
            {definition ? (
              <>
                <code className="alert-rule-filename">alerts/{filename}</code>
                <pre>
                  <code>{definition}</code>
                </pre>
              </>
            ) : (
              <p className="text-ink-secondary">
                Enter a rule ID using lowercase letters, numbers, and
                underscores, a valid metric and trigger, and at least one
                recipient.
              </p>
            )}
            <div className="alert-rule-actions">
              {onCancel && (
                <button
                  type="button"
                  className="mb-button"
                  disabled={saving}
                  onClick={onCancel}
                >
                  Cancel
                </button>
              )}
              <button
                type="submit"
                className="mb-button primary"
                disabled={demo || !definition}
              >
                <Download size={16} aria-hidden="true" /> Download YAML
              </button>
              <p className="text-ink-secondary">
                Save the file in your project’s <code>alerts/</code> folder and
                run <code>mb check</code>. The rule takes effect after the
                reviewed project change is deployed.
              </p>
            </div>
          </div>
        ) : (
          <div className="alert-rule-output">
            {initial && (
              <p className="text-ink-secondary">
                {sentence(initial.team)} sees this change in the alert's
                history.
              </p>
            )}
            <div className="alert-rule-actions">
              {onCancel && (
                <button
                  type="button"
                  className="mb-button"
                  disabled={saving}
                  onClick={onCancel}
                >
                  Cancel
                </button>
              )}
              <button
                type="submit"
                className="mb-button primary"
                disabled={demo || !canCreate || saving}
              >
                <Bell size={16} aria-hidden="true" />
                {saving
                  ? "Saving…"
                  : initial
                    ? "Save changes"
                    : scope
                      ? "Create alert"
                      : "Create personal alert"}
              </button>
            </div>
          </div>
        )}
      </form>
    </section>
  );
}
