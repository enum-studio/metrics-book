// The page around a report, after holistics/anfra-host-example's createHost:
// its Backend reaches data only through the api's POST /api/v1/query.
import { createHost } from "@holistics/anfra-sdk/host";
import { corePlugin, exportPlugin } from "@holistics/anfra-sdk/plugins";

async function query({ dataset, aql, input }, limit) {
  // A filter is sent, never dropped: dropped, a report shows the wrong numbers.
  const filter = input.filters.length > 0 && { input };
  const response = await fetch("/api/v1/query", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${window.apiKey}`,
    },
    body: JSON.stringify({ dataset, aql, limit, ...filter }),
  });
  if (!response.ok) throw new Error(`The api answered ${response.status}.`);
  return response.json();
}
const backend = {
  async submitQuery(request) {
    const answer = await query(request, request.pageSize);
    return { columns: answer.columns, values: answer.result.records };
  },
  async exportQuery(request) {
    const { result } = await query(request, 50_000);
    const rows = [result.fields, ...result.records];
    const csv = rows.map((row) => row.map(JSON.stringify).join(",")).join("\n");
    const url = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
    return { url, filename: "query.csv", rowCount: result.records.length };
  },
};
// The empty same-origin document a report mounts in. createHost runs in this
// page, under the page's policy; the srcdoc frame inherits the document's.
window.reportFrameBody = (src) =>
  new Promise((resolve, reject) => {
    const nested = document.createElement("iframe");
    Object.assign(nested, { src, name: "report-frame" });
    nested.addEventListener("load", () => {
      const body = nested.contentDocument?.body;
      return body ? resolve(body) : reject(new Error("refused to frame"));
    });
    document.body.append(nested);
  });
window.mountReport = async (mount) => {
  const { key, definition, allowOrigins, tokens, datasets, nested } = mount;
  window.apiKey = key;
  const plugins = [corePlugin(backend), exportPlugin(backend)];
  const host = createHost({ plugins, allowOrigins, theme: { tokens } });
  const container = nested
    ? await window.reportFrameBody(nested)
    : document.body;
  host.mount({ container, definition, datasets, user: {} });
};
