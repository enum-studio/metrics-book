// The outbound-call scan alone: it reads source files, so it needs none of the
// services vitest.config.ts starts. mb check's outbound_calls check runs it.
// One test parses every source file: 2 s alone, over vitest's 5 s default on a
// host that runs the whole suite beside it.
export default {
  test: {
    include: ["src/http/outbound-calls_security_test.ts"],
    testTimeout: 60_000,
  },
};
