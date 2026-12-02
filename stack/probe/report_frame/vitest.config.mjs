// Paths are from apps/api, where this runs.
export default {
  test: {
    include: ["../../stack/probe/report_frame/probe.ts"],
    testTimeout: 600_000,
    setupFiles: ["test/log-sink.ts"],
    globalSetup: ["test/global-setup.ts"],
  },
};
