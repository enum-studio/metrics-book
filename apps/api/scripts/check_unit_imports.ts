// The unit project's files must load without a database. Vitest's config asks
// this too, but only when tests run, which a commit does not.
import UNIT from "../test/unit-files.json" with { type: "json" };
import { assertUnitImports } from "../test/unit-project.js";

assertUnitImports(UNIT);
