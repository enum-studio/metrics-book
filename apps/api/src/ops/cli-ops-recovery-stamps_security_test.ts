import { recoveryTests } from "../../test/cli/ops-jobs.js";

recoveryTests(false, ["publish", "null_stamp", "stamp_ahead"]);
