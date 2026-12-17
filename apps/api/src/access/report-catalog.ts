import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { NAME } from "./catalog.js";
import { LABEL_NAME } from "./labels.js";

/** Used both at the image boundary and before looking up a request path. */
export const validReportPath = (path: string): boolean =>
  path.endsWith(".html") &&
  path.isWellFormed() &&
  !path.includes("..") &&
  !/[\\\p{Cc}]/u.test(path) &&
  path.split("/").every((part) => part !== "" && part !== ".");

/** A declared action, with what the host needs to ask a person about it. */
export const reportAction = z.strictObject({
  name: z.string().regex(NAME),
  label: z.string(),
  confirm: z.boolean(),
});

const report = z
  .strictObject({
    path: z.string().refine(validReportPath),
    label: z.string(),
    description: z.string(),
    icon: z
      .string()
      .regex(/^[a-z0-9-]+$/)
      .nullable(),
    tags: z.array(z.string()).readonly(),
    // Display only, its folders' labels merged in; never an access input.
    labels: z.array(z.string().regex(LABEL_NAME)).readonly().optional(),
    endorsed: z.boolean(),
    order: z.number().nullable().optional(),
    og_image: z.url({ protocol: /^https$/ }).nullable(),
    audience: z.array(z.string()).readonly(),
    owner: z.string(),
    template: z.string().nullable(),
    datasets: z.array(z.string().regex(NAME)).readonly(),
    metrics: z.array(z.string()).readonly(),
    // What the report's script may do through the host, from its _meta.yaml.
    actions: z.array(reportAction).readonly().optional(),
    // The record types its script may read on an entity's keys.
    records: z.array(z.string().regex(NAME)).readonly().optional(),
    link: z.string().optional(),
    links: z.array(z.string()).readonly().optional(),
    folder: z
      .object({ path: z.string(), label: z.string(), order: z.number() })
      .optional(),
  })
  .refine(
    (entry) =>
      entry.metrics.every((metric) => {
        const dot = metric.lastIndexOf(".");
        return (
          dot > 0 &&
          NAME.test(metric.slice(dot + 1)) &&
          entry.datasets.includes(metric.slice(0, dot))
        );
      }),
    "Every metric names one of the report's datasets",
  )
  .readonly();

export type Report = z.infer<typeof report>;
export type ReportCatalog = ReadonlyMap<string, Report>;

/** mb build owns this snapshot. A missing or malformed snapshot stops startup. */
export function loadReportCatalog(projectRoot: string): ReportCatalog {
  const path = join(projectRoot, "catalog/reports.json");
  try {
    const document: unknown = JSON.parse(readFileSync(path, "utf8"));
    const { reports } = z
      .strictObject({ reports: z.array(report) })
      .parse(document);
    const entries = new Map(reports.map((entry) => [entry.path, entry]));
    if (entries.size !== reports.length)
      throw new Error("a report path is listed twice");
    return entries;
  } catch (cause) {
    throw new Error(
      `${path} is missing or malformed: rebuild the api image with mb build`,
      { cause },
    );
  }
}
