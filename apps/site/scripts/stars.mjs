#!/usr/bin/env node
// Reads the GitHub star count of each open-source project the front page
// credits and writes them, with today's date, to src/data/stars.json. The page
// shows the counts as numbers with that date, so they change only when someone
// runs this. A visitor's browser never asks GitHub.
//
//   node apps/site/scripts/stars.mjs
//
// GITHUB_TOKEN, when set, raises GitHub's rate limit; the script never prints it.

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const file = fileURLToPath(new URL("../src/data/stars.json", import.meta.url));
const current = JSON.parse(readFileSync(file, "utf8"));
const headers = {
  Accept: "application/vnd.github+json",
  "User-Agent": "metricsbook-site",
};
if (process.env.GITHUB_TOKEN)
  headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;

const repos = {};
for (const repo of Object.keys(current.repos)) {
  // Only owner/name reaches the URL, so the token goes to that one API path.
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) || repo.includes(".."))
    throw new Error(`${repo} in src/data/stars.json is not owner/name.`);
  const response = await fetch(`https://api.github.com/repos/${repo}`, {
    headers,
  });
  if (!response.ok)
    throw new Error(`GitHub answered ${response.status} for ${repo}.`);
  const { full_name: name, stargazers_count: stars } = await response.json();
  if (name.toLowerCase() !== repo.toLowerCase())
    throw new Error(
      `${repo} has moved to ${name}; update src/data/stars.json and the page's link.`,
    );
  repos[repo] = stars;
}
const read = new Date().toISOString().slice(0, 10);
writeFileSync(file, `${JSON.stringify({ read, repos }, null, 2)}\n`);
console.log(JSON.stringify({ read, repos }));
