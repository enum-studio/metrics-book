import { classNames } from "./layout/classes";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
} from "react";
import { queryOptions, useQuery } from "@tanstack/react-query";
import { api, read } from "../api/client";
import { Refused } from "../admin/ui";
import { BLOCKS } from "./blocks";
import { PageContent } from "./content";
import type { Page } from "./data";
import { placedSections } from "./export-formats";
import type { FilterSearch, PageFilters } from "./filters";
import { Presenting } from "./preview-context";
import type { Theme } from "../shell/theme";

/** Present's steps: a section each, or a block each on a phone, each block keeping its place in the page's file. */
export function presentationSteps(page: Page, phone: boolean) {
  const sections = placedSections(page, "present");
  return phone
    ? sections.flatMap((section) =>
        section.blocks.map((block) => ({ ...section, blocks: [block] })),
      )
    : sections;
}

export const presentQuery = (page: Page, filters: FilterSearch, theme: Theme) =>
  queryOptions({
    queryKey: ["pages", "present", page.path, page.parameter, filters, theme],
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
    queryFn: async () => {
      const receipt: unknown = await read(
        api.POST("/api/v1/pages/{path}/export", {
          params: { path: { path: page.path } },
          body: {
            format: "present",
            filters: { ...filters },
            theme,
            ...(page.parameter === null
              ? {}
              : { parameter: page.parameter.value }),
          },
        }),
      );
      if (
        typeof receipt !== "object" ||
        receipt === null ||
        !("format" in receipt) ||
        receipt.format !== "present" ||
        !("page" in receipt) ||
        typeof receipt.page !== "string"
      )
        throw new Error(
          "The presentation returned an invalid authorization receipt.",
        );
      return { format: "present" as const, page: receipt.page };
    },
  });

/** No block mounts until the export decision and audit have succeeded. */
export function Present({
  exportFilters,
  ...props
}: ComponentProps<typeof Presentation> & { exportFilters: FilterSearch }) {
  const authorization = useQuery(
    presentQuery(props.page, exportFilters, props.theme),
  );
  useEffect(() => {
    if (authorization.data !== undefined) return;
    const keys = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        props.leave();
      }
    };
    const fullscreen = () => {
      if (document.fullscreenElement === null) props.leave();
    };
    document.addEventListener("keydown", keys);
    document.addEventListener("fullscreenchange", fullscreen);
    return () => {
      document.removeEventListener("keydown", keys);
      document.removeEventListener("fullscreenchange", fullscreen);
    };
  }, [authorization.data, props.leave]);
  if (authorization.data === undefined)
    return (
      <div className="fixed inset-0 z-50 flex flex-col gap-4 overflow-auto bg-surface p-6 text-ink">
        {authorization.error === null ? (
          <p role="status">Opening presentation…</p>
        ) : (
          <Refused error={authorization.error} />
        )}
        <button
          type="button"
          className="mb-button self-start"
          onClick={props.leave}
        >
          Leave presentation
        </button>
      </div>
    );
  return <Presentation {...props} />;
}

function Presentation({
  page,
  filters,
  theme,
  step,
  changeStep,
  leave,
}: {
  page: Page;
  filters: PageFilters;
  theme: Theme;
  step: unknown;
  changeStep: (step: number) => void;
  leave: () => void;
}) {
  const frame = useRef<HTMLDivElement>(null);
  const [phone, setPhone] = useState(
    () => window.matchMedia("(max-width: 639px)").matches,
  );
  const steps = presentationSteps(page, phone);
  const number = typeof step === "string" ? Number(step) : 1;
  const current = Math.max(
    1,
    Math.min(
      Number.isSafeInteger(number) ? number : 1,
      Math.max(steps.length, 1),
    ),
  );
  useEffect(() => {
    const media = window.matchMedia("(max-width: 639px)");
    const update = () => {
      setPhone(media.matches);
    };
    if (Reflect.has(media, "addEventListener"))
      media.addEventListener("change", update);
    return () => {
      if (Reflect.has(media, "removeEventListener"))
        media.removeEventListener("change", update);
    };
  }, []);
  useEffect(() => {
    frame.current?.focus();
  }, []);
  useEffect(() => {
    if (step !== String(current)) changeStep(current);
  }, [step, current, changeStep]);
  useEffect(() => {
    const keys = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        leave();
        return;
      }
      if (
        event.target instanceof HTMLElement &&
        event.target.closest("input, textarea, select, [contenteditable=true]")
      )
        return;
      if (event.key === "ArrowRight" && current < steps.length) {
        event.preventDefault();
        changeStep(current + 1);
      }
      if (event.key === "ArrowLeft" && current > 1) {
        event.preventDefault();
        changeStep(current - 1);
      }
    };
    const fullscreen = () => {
      if (document.fullscreenElement === null) leave();
    };
    document.addEventListener("keydown", keys);
    document.addEventListener("fullscreenchange", fullscreen);
    return () => {
      document.removeEventListener("keydown", keys);
      document.removeEventListener("fullscreenchange", fullscreen);
    };
  }, [current, steps.length, changeStep, leave]);
  const section = steps[current - 1];
  // The step's blocks keep their place in the page, which names them in the
  // page's one read, so stepping draws from the same read.
  const only = useMemo(
    () =>
      new Set(
        section?.blocks.map(
          ({ index }) => `${String(section.index)}.${String(index)}`,
        ),
      ),
    [section],
  );
  return (
    <div
      ref={frame}
      tabIndex={-1}
      data-present
      data-mb-page=""
      className={[
        "fixed inset-0 z-50 flex flex-col overflow-auto bg-surface p-6 text-ink",
        classNames(page.class),
      ]
        .filter(Boolean)
        .join(" ")}
    >
      <div className="min-h-0 flex-1 overflow-auto">
        <Presenting value={true}>
          <PageContent
            page={page}
            only={only}
            blocks={BLOCKS}
            filters={filters}
            theme={theme}
          />
        </Presenting>
      </div>
      <nav
        data-mb-sealed=""
        aria-label="Presentation controls"
        className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-border pt-3"
      >
        <button type="button" className="mb-button" onClick={leave}>
          Leave presentation
        </button>
        <span aria-live="polite">
          {steps.length
            ? `Step ${String(current)} of ${String(steps.length)}`
            : "No blocks to present"}
        </span>
        <div className="flex gap-2">
          <button
            type="button"
            className="mb-button"
            disabled={current <= 1}
            onClick={() => {
              changeStep(current - 1);
            }}
          >
            Previous
          </button>
          <button
            type="button"
            className="mb-button"
            disabled={current >= steps.length}
            onClick={() => {
              changeStep(current + 1);
            }}
          >
            Next
          </button>
        </div>
      </nav>
    </div>
  );
}
