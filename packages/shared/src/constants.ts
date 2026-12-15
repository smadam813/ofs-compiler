export const SPEC_VERSION = "0.2.0";
export const RESOLVED_MODEL_VERSION = 1;
export const DEFAULT_HARNESS_TYPE = "claude-code";
export const DEFAULT_RUNNER_NAME = "ofsc-default";
export const DEFAULT_RUNNER = { name: "ofsc-default", os: "linux", image: "debian:bookworm", vcpus: 2, memoryGb: 4, setupCommands: [], computerUse: false } as const;
export const CONTROL_PORT = 7878;
export const CONTROL_CLI = "ofs-ctl"; // command the wrapper runs inside the control service
