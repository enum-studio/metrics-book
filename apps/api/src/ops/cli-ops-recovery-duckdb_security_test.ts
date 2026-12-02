import { recoveryTests } from "../../test/cli/ops-jobs.js";

recoveryTests("duckdb", true, ["rollback"]);
