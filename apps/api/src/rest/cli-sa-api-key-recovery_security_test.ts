import {
  recoveryTests,
  RECOVERY_MODES,
  stackPerFile,
} from "../../test/cli/sa-api-keys.js";

stackPerFile();
recoveryTests(RECOVERY_MODES.slice(7));
