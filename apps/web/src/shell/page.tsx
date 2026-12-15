import { useMutation } from "@tanstack/react-query";
import {
  Link,
  type LinkOptions,
  useLocation,
  useParams,
} from "@tanstack/react-router";
import { Check, ChevronDown, ChevronRight, Copy } from "lucide-react";
import {
  type ComponentProps,
  createElement,
  Fragment,
  type ReactNode,
  useEffect,
} from "react";
import { sectionOf } from "./section";
import { readable } from "./text";

export const catalogCrumb = {
  label: "Catalog",
  link: { to: "/catalog" },
} as const;

/**
 * Where this page sits. Links go up; `current` is only for a page with no title
 * of its own below the trail, the report, and is then the page's h1.
 */
export function Breadcrumbs({
  trail,
  current,
  className = "mb-3",
}: {
  trail: readonly { label: string; link: LinkOptions }[];
  current?: string;
  className?: string;
}) {
  const { node } = useParams({ strict: false });
  const section = useLocation({
    select: ({ pathname }) => sectionOf(pathname, node)?.label,
  });
  // Below 1024 px the top bar names the section, so a first crumb that says
  // the same steps aside. A trail of one crumb and no current page hides
  // there altogether: the top bar already says where the page is.
  const repeats = trail[0]?.label === section;
  const hideAll =
    section !== undefined && trail.length === 1 && current === undefined;
  return (
    <nav
      aria-label="Breadcrumb"
      className={`min-w-0 ${className} ${hideAll ? "max-lg:hidden" : ""}`}
    >
      <ol className="flex min-w-0 flex-wrap items-center gap-x-1 gap-y-0.5 text-ink-muted">
        {trail.map(({ label, link }, index) => (
          <li
            key={label}
            data-crumb-repeats-section={repeats && index === 0 ? "" : undefined}
            className={`flex min-w-0 items-center gap-1 ${repeats && index === 0 ? "max-lg:hidden" : ""}`}
          >
            {index > 0 && (
              <ChevronRight
                size={14}
                aria-hidden="true"
                className={repeats && index === 1 ? "max-lg:hidden" : ""}
              />
            )}
            {/* On touch the padding makes a 44 px target; the negative margin keeps the trail where it was. */}
            <Link
              {...link}
              className="truncate hover:text-ink hover:underline pointer-coarse:-my-3 pointer-coarse:py-3"
            >
              {label}
            </Link>
          </li>
        ))}
        {current !== undefined && (
          <li className="flex min-w-0 items-center gap-1">
            <ChevronRight
              size={14}
              aria-hidden="true"
              className={repeats && trail.length === 1 ? "max-lg:hidden" : ""}
            />
            <h1 className="truncate font-medium text-ink">{current}</h1>
          </li>
        )}
      </ol>
    </nav>
  );
}

export function Section({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  return (
    <section aria-label={title}>
      <h2 className="section-title mb-2">{title}</h2>
      {children}
    </section>
  );
}

/** Reading text beside a side column of facts, on every detail page. */
export function DetailColumns({
  main,
  side,
  sideLabel,
}: {
  main: ReactNode;
  side: ReactNode;
  sideLabel: string;
}) {
  return (
    <div className="mt-6 grid min-w-0 gap-8 lg:grid-cols-[minmax(0,1fr)_15rem] lg:gap-12">
      <div className="block-stack flex min-w-0 flex-col">{main}</div>
      <aside
        aria-label={sideLabel}
        className="min-w-0 space-y-6 border-t border-border pt-6 lg:border-t-0 lg:pt-0"
      >
        {side}
      </aside>
    </div>
  );
}

/** Whether the browser draws a select's own trigger and picker (base-select). */
const STYLED_SELECT =
  typeof CSS !== "undefined" &&
  typeof CSS.supports === "function" &&
  CSS.supports("appearance", "base-select") &&
  CSS.supports("selector(select::picker(select))");

/** A native control with a styled picker where the browser supports it. */
export function Select({
  className = "",
  triggerIcon,
  children,
  ...props
}: ComponentProps<"select"> & { triggerIcon?: ReactNode }) {
  return (
    <span className={`select-control ${className}`}>
      <select
        {...props}
        onPointerMoveCapture={(event) => {
          event.currentTarget.dataset.pickerInput = "pointer";
          props.onPointerMoveCapture?.(event);
        }}
        onPointerDownCapture={(event) => {
          event.currentTarget.dataset.pickerInput = "pointer";
          props.onPointerDownCapture?.(event);
        }}
        onKeyDownCapture={(event) => {
          event.currentTarget.dataset.pickerInput = "keyboard";
          props.onKeyDownCapture?.(event);
        }}
        className={
          triggerIcon ? "select-input select-input-icon" : "field select-input"
        }
      >
        {/* A styled trigger shows the chosen option in a box of its own, so a
            label too long for the field ends in an ellipsis before the
            chevron, as a native pop-up button does. */}
        {STYLED_SELECT && !triggerIcon && (
          <button type="button" className="select-value">
            {createElement("selectedcontent")}
          </button>
        )}
        {children}
      </select>
      {triggerIcon ? (
        <span className="select-trigger-icon" aria-hidden="true">
          {triggerIcon}
        </span>
      ) : (
        <ChevronDown size={16} aria-hidden="true" className="select-chevron" />
      )}
    </span>
  );
}

/** A command or an address to copy, the same on every screen. */
export function CopyValue({
  label,
  value,
  name = `Copy ${label}`,
  showLabel = true,
}: {
  label: string;
  value: string;
  /** What a screen reader says for the button, when `Copy <label>` reads badly. */
  name?: string;
  showLabel?: boolean;
}) {
  const copy = useMutation({
    mutationFn: () => navigator.clipboard.writeText(value),
  });
  useEffect(() => {
    if (!copy.isSuccess) return;
    const timer = setTimeout(copy.reset, 2000);
    return () => {
      clearTimeout(timer);
    };
  }, [copy.isSuccess]);
  const Icon = copy.isSuccess ? Check : Copy;
  return (
    <div className="min-w-0">
      {showLabel && <p className="mb-1 text-meta text-ink-muted">{label}</p>}
      <div className="flex items-start gap-2 rounded bg-sunken py-1 pr-1 pl-3">
        <code className="min-w-0 flex-1 py-1 [overflow-wrap:anywhere] whitespace-pre-wrap">
          {value}
        </code>
        {copy.isSuccess && (
          <span role="status" className="py-1 text-meta text-ink-muted">
            Copied
          </span>
        )}
        <button
          type="button"
          aria-label={name}
          title="Copy"
          className="icon-button"
          onClick={() => {
            copy.mutate();
          }}
        >
          <Icon size={14} strokeWidth={1.5} aria-hidden="true" />
        </button>
      </div>
      {copy.isError && (
        <p role="alert" className="mt-1 text-meta text-worse">
          Could not copy. Select the text and copy it yourself.
        </p>
      )}
    </div>
  );
}

/**
 * A name from a file, a table or a column. The browser may wrap it only after a
 * separator, so `fct_orders__lines.order_id` never breaks inside a word.
 */
/** A technical name in words, with the exact name on hover. */
export function ReadableName({
  value,
  className,
}: {
  value: string;
  className?: string;
}) {
  return (
    <span title={value} className={className}>
      {readable(value)}
    </span>
  );
}

export function TechnicalName({
  value,
  className = "",
}: {
  value: string;
  className?: string;
}) {
  return (
    <code className={`font-mono text-meta ${className}`}>
      <BreakableName value={value} />
    </code>
  );
}

/** The name alone, for a place that sets its own type. */
export function BreakableName({ value }: { value: string }) {
  return value.split(/(?<=[./]|_)/u).map((part, index) => (
    <Fragment key={index}>
      {part}
      <wbr />
    </Fragment>
  ));
}
