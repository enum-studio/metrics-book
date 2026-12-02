export default class FailureReporter {
  onInit(vitest) {
    for (const reporter of vitest.reporters)
      if (reporter.constructor.name === "JUnitReporter")
        reporter.options.includeConsoleOutput = false;
  }
  onTestCaseResult(test) {
    if (test.result().state === "failed")
      process.stdout.write(
        "\n" +
          JSON.stringify({
            file: test.module.relativeModuleId,
            line: test.location?.line ?? 0,
            what: test.fullName,
            code: "test_failed",
            traceback: test
              .result()
              .errors.map((error) => error.stack ?? error.message)
              .join("\n"),
            rule: "Tests must pass",
            suggestion: "Fix the failing test",
          }) +
          "\n",
      );
  }
  onTestRunEnd(_modules, errors) {
    for (const error of errors)
      process.stdout.write(
        "\n" +
          JSON.stringify({
            file: error.VITEST_TEST_PATH ?? error.stacks?.[0]?.file ?? "",
            line: error.stacks?.[0]?.line ?? 0,
            what: error.message,
            code: "unhandled_error",
            traceback: error.stack,
            rule: "Tests must pass",
            suggestion: "Fix the unhandled error",
          }) +
          "\n",
      );
  }
}
