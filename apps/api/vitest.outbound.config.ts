// The outbound-call scan alone: it reads source files, so it needs none of the
// services vitest.config.ts starts. mb check's outbound_calls check runs it.
export default {
  test: { include: ["src/http/outbound-calls_security_test.ts"] },
};
