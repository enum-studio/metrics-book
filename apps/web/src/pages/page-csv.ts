import type { QueryClient } from "@tanstack/react-query";
import { api, read } from "../api/client";
import {
  partKey,
  readLines,
  type QueryAnswer,
  type PageReadKey,
  type PageReadSnapshot,
  type PartSource,
} from "./page-read";

type InlineCsv = {
  key: PageReadKey;
  block: string;
  part: string;
  requestId: string;
};
export type PageCsv = string | InlineCsv;

const resultCsv = (id: string) =>
  `/api/v1/query-results/${encodeURIComponent(id)}.csv`;

export function pageCsv(
  answer: QueryAnswer,
  source: PartSource | undefined,
  part: string,
): PageCsv {
  if (answer.result_id !== null) return resultCsv(answer.result_id);
  if (!source) throw new Error("Missing page for CSV download.");
  return {
    key: source.read.key,
    block: source.block,
    part,
    requestId: answer.request_id,
  };
}

// A query without a sort can return matching rows in a different order.
const matchingRows = (answer: QueryAnswer) =>
  answer.result.records.map((row) => JSON.stringify(row)).sort();

/** A download materializes only its block, and still uses the governed CSV endpoint. */
export async function materializePageCsv(
  client: QueryClient,
  csv: InlineCsv,
  signal: AbortSignal,
) {
  const snapshot = client.getQueryData<PageReadSnapshot>(csv.key);
  const original = snapshot?.parts.get(partKey(csv.block, csv.part));
  const changed = () =>
    new Error("The figures have changed. Refresh the page before downloading.");
  if (
    original?.status !== "answer" ||
    original.answer.request_id !== csv.requestId
  )
    throw changed();
  const [, , path, filters, parameter] = csv.key;
  const body = await read(
    api.POST("/api/v1/pages/{path}/read", {
      params: { path: { path } },
      signal,
      parseAs: "stream",
      body: {
        filters: { ...filters },
        ...(parameter !== null && { parameter }),
        blocks: [csv.block],
      },
    }),
  );
  if (!body) throw new Error("The download could not be prepared.");
  const download: { done: boolean; target?: string } = { done: false };
  await readLines(body, signal, (line) => {
    if (line.kind === "stop") throw line.error;
    if (line.kind === "done") {
      download.done = true;
      return;
    }
    if (
      (line.kind !== "answer" && line.kind !== "refused") ||
      line.block !== csv.block ||
      line.part !== csv.part
    )
      return;
    if (line.kind === "refused") throw line.error;
    const saved = line.answer;
    // The durable result must contain the figures the reader saw, including masking.
    if (
      !saved.result_id ||
      saved.next_cursor !== null ||
      saved.total_rows !== original.answer.total_rows ||
      JSON.stringify([
        saved.result.fields,
        saved.columns,
        saved.masked_fields,
      ]) !==
        JSON.stringify([
          original.answer.result.fields,
          original.answer.columns,
          original.answer.masked_fields,
        ]) ||
      JSON.stringify(matchingRows(saved)) !==
        JSON.stringify(matchingRows(original.answer))
    )
      throw changed();
    download.target = resultCsv(saved.result_id);
  });
  signal.throwIfAborted();
  if (!download.done || !download.target)
    throw new Error("The download could not be prepared.");
  return download.target;
}
