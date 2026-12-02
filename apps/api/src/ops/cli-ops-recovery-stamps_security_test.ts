import { recoveryTests } from "../../test/cli/ops-jobs.js";

recoveryTests("duckdb", false, ["publish", "null_stamp", "stamp_ahead"]);
