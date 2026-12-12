// dev_build.sh fixes the sample history's last day, so live dates can be empty.
// Its own module with no imports: check-ui.ts loads it under native Node, and
// records-sample.ts pulls in shared chart code that only a TypeScript loader resolves.
export const SAMPLE_DAY = "2026-10-24";
