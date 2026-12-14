import type { SemanticEngine } from "../src/semantic/engine.js";

type Run = SemanticEngine["queryRows"];

/**
 * An engine whose every streamed run goes through `each`: a run of AQL
 * (queryRows) and a run of SQL anfra compiled (runCompiled) alike, so a test
 * that counts, delays or fails anfra's runs misses neither. `run` is the real
 * one; a test that changes the AQL must leave runCompiled out instead, as the
 * SQL was compiled for the AQL that was asked.
 */
export function eachRun(
  engine: SemanticEngine,
  each: (run: Run, ...args: Parameters<Run>) => ReturnType<Run>,
): SemanticEngine {
  const runCompiled = engine.runCompiled?.bind(engine);
  const queryRows = engine.queryRows.bind(engine);
  return {
    ...engine,
    queryRows: (...args) => each(queryRows, ...args),
    ...(runCompiled && {
      runCompiled: (principal, input, onBatch) =>
        each(
          (as, request, deliver) =>
            runCompiled(
              as,
              { ...request, run: input.run, rowScoped: input.rowScoped },
              deliver,
            ),
          principal,
          input,
          onBatch,
        ),
    }),
  };
}
