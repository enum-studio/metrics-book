// Prints the cost comparison: `pnpm --filter @metrics-book/docs costs`.
import {
  type CaseResult,
  cloudBuilds,
  queryVolume,
  readOn,
  runaway,
  results,
  usdPerEur,
} from "../src/lib/costs.ts";

function print(title: string, r: CaseResult): void {
  console.log(title);
  for (const o of r.options) {
    const times = (o.monthly_usd / r.cheapest_vm_usd).toFixed(1);
    console.log(
      `  ${o.name.padEnd(28)} $${o.monthly_usd.toFixed(0).padStart(6)}  ${times}x`,
    );
  }
  console.log("");
}

console.log(
  `Prices read on ${readOn}; EUR converted at ${String(usdPerEur)} USD.\n`,
);
for (const r of results) print(r.case.name, r);
console.log("The same data, more questions:\n");
for (const r of queryVolume)
  print(`${r.case.queries_per_day.toLocaleString("en-US")} queries a day`, r);
console.log("Built in BigQuery, asked on a server:\n");
for (const b of cloudBuilds)
  console.log(
    `  ${b.case.queries_per_day.toLocaleString("en-US").padStart(6)} queries a day  $${b.monthly_usd.toFixed(0)} (BigQuery $${b.bigquery_usd.toFixed(0)}), all on BigQuery $${b.all_on_bigquery_usd.toFixed(0)}`,
  );
console.log("");
console.log(
  `A month with an agent stuck in a loop, a full read every ${String(runaway.seconds_between_queries)} s:\n`,
);
print(runaway.stuck.case.name, runaway.stuck);
