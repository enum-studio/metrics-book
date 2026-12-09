// Ported from Power BI Metrics Book's admin/access/parts and admin/layout.
import type { UseQueryResult } from "@tanstack/react-query";
import { Search } from "lucide-react";
import { useState, type ReactNode } from "react";
import { ApiError } from "../api/client";
import { demoLimitWait, ErrorState, Loading } from "../shell/states";
import { dateTime } from "./ops/format";

export const BUTTON = "mb-button";
export const PRIMARY = "mb-button primary";
export const INPUT = "field w-full";
export const stamp = (iso: string | null) =>
  iso === null ? "Never" : dateTime(iso);
export function Page({
  title,
  note,
  children,
}: {
  title: string;
  note?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-5">
      <header className="grid min-w-0 gap-1">
        <h1 className="page-title">{title}</h1>
        {note !== undefined && (
          <p className="max-w-(--measure) text-ink-secondary">{note}</p>
        )}
      </header>
      {children}
    </div>
  );
}

export function AdminSearch({
  label,
  placeholder,
  value,
  onChange,
}: {
  label: string;
  placeholder: string;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <label className="field flex h-9 w-full max-w-(--measure) items-center gap-2 px-3 focus-within:border-accent">
      <Search size={16} strokeWidth={1.5} aria-hidden="true" />
      <input
        type="search"
        aria-label={label}
        placeholder={placeholder}
        value={value}
        className="min-w-0 flex-1 bg-transparent text-ink outline-none placeholder:text-ink-muted"
        onChange={(event) => {
          onChange(event.target.value);
        }}
      />
    </label>
  );
}

export function Result<T>({
  query,
  what,
  children,
}: {
  query: UseQueryResult<T>;
  what: string;
  children: (data: T) => ReactNode;
}) {
  if (query.isPending) return <Loading what={what} />;
  if (query.isError) return <ErrorState error={query.error} />;
  return children(query.data);
}

/** A refused change as the api said it: its sentence, its code, and what would pass. */
export function Refused({
  error,
  suggestion,
}: {
  error: Error | null;
  suggestion?: ReactNode;
}) {
  if (error === null) return null;
  const demoWait = demoLimitWait(error);
  if (demoWait !== null)
    return (
      <div role="alert" className="flex max-w-(--measure) flex-col gap-1">
        <p className="text-worse">The demo is temporarily busy.</p>
        <p className="text-ink-secondary">{demoWait}</p>
      </div>
    );
  const detail = error instanceof ApiError ? error.detail : undefined;
  const advice = suggestion ?? detail?.suggestion;
  return (
    <div role="alert" className="flex max-w-(--measure) flex-col gap-1">
      <p className="text-worse">
        {error.message}
        {error instanceof ApiError && (
          <>
            {" "}
            <code className="text-ink-secondary">{error.kind}</code>
          </>
        )}
      </p>
      {advice != null && <p className="text-ink-secondary">{advice}</p>}
    </div>
  );
}

export function ConfirmButton({
  label,
  name,
  question,
  confirm,
  disabled = false,
  onConfirm,
}: {
  label: string;
  /** What a screen reader says when the short visible label needs its row to make sense. */
  name?: string;
  question: string;
  confirm: string;
  disabled?: boolean;
  onConfirm: () => void;
}) {
  const [asking, setAsking] = useState(false);
  if (!asking)
    return (
      <button
        type="button"
        className={BUTTON}
        disabled={disabled}
        aria-label={name}
        onClick={() => {
          setAsking(true);
        }}
      >
        {label}
      </button>
    );
  return (
    <span className="flex flex-col items-start gap-2">
      <span className="max-w-(--measure) text-ink">{question}</span>
      <span className="flex flex-wrap gap-2">
        <button
          type="button"
          className={BUTTON}
          disabled={disabled}
          onClick={() => {
            setAsking(false);
            onConfirm();
          }}
        >
          {confirm}
        </button>
        <button
          type="button"
          className={BUTTON}
          onClick={() => {
            setAsking(false);
          }}
        >
          Cancel
        </button>
      </span>
    </span>
  );
}
