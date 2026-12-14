import { useNavigate } from "@tanstack/react-router";
import { Search } from "lucide-react";
import { useEffect, useState } from "react";

/** Whether every word typed is somewhere in the row's texts, in any order. */
export function matches(
  q: string | undefined,
  texts: readonly (string | null | undefined)[],
) {
  const text = texts.filter(Boolean).join("\n").toLowerCase();
  return (q ?? "")
    .toLowerCase()
    .split(/\s+/u)
    .every((word) => text.includes(word));
}

/**
 * The field that narrows a catalog list in place. The URL holds what was
 * typed (`q`), so a link opens the same rows; the rest of the address stays.
 */
export function ListFilter({
  to,
  q = "",
  label,
}: {
  to: "/catalog/metrics" | "/catalog/terms";
  q: string | undefined;
  label: string;
}) {
  const navigate = useNavigate();
  const [value, setValue] = useState(q);
  const [held, setHeld] = useState(q);
  // Back, forward or a link changed the address: the field follows it.
  if (held !== q) {
    setHeld(q);
    if (value.trim() !== q) setValue(q);
  }
  useEffect(() => {
    const next = value.trim();
    if (next === q) return;
    const timer = setTimeout(() => {
      void navigate({
        to,
        search: (previous) => ({
          ...previous,
          q: next === "" ? undefined : next,
        }),
        replace: true,
      });
    }, 150);
    return () => {
      clearTimeout(timer);
    };
  }, [value, q, to, navigate]);
  return (
    <label className="relative flex w-full max-w-sm items-center">
      <Search
        size={15}
        strokeWidth={1.75}
        aria-hidden="true"
        className="pointer-events-none absolute left-3 text-ink-muted"
      />
      <span className="sr-only">{label}</span>
      <input
        className="field w-full pl-9"
        type="search"
        placeholder={label}
        autoComplete="off"
        value={value}
        onChange={(event) => {
          setValue(event.target.value);
        }}
      />
    </label>
  );
}
