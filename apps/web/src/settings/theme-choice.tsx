import { Moon, Sun } from "lucide-react";
import type { Theme } from "../shell/theme";

export function ThemeChoice({
  modes,
  dark,
  disabled,
  className,
  onChange,
}: {
  modes: readonly Theme[];
  dark: boolean;
  disabled: boolean;
  className?: string;
  onChange: (theme: Theme) => void;
}) {
  if (modes.length === 1) return null;
  const other = dark ? "light" : "dark";
  const Icon = dark ? Sun : Moon;
  return (
    <button
      type="button"
      disabled={disabled}
      aria-label={`Switch to ${other} mode`}
      title={`Switch to ${other} mode`}
      className={className}
      onClick={() => {
        onChange(other);
      }}
    >
      <Icon size={16} strokeWidth={1.5} aria-hidden="true" />
    </button>
  );
}
