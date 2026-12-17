import { describe, expect, test } from "vitest";
import { loadConfig, ConfigError } from "../src/config.js";
import { EnvSecretProvider } from "../src/secrets.js";
import { factoryOf } from "./fakes.js";

const base = { OFS_DATABASE_URL: "postgres://u:SECRETPW@h/db", OFS_MODEL_BASE_URL: "http://m", OFS_MODEL_API_KEY: "k" };
const withRepo = () => ({ ...factoryOf(null), repositories: [{ owner: "o", name: "n", codeForge: "github", deferred: false }] });
const err = (fn: () => unknown): ConfigError => { try { fn(); } catch (e) { return e as ConfigError; } throw new Error("did not throw"); };

describe("loadConfig", () => {
  test("defaults match the limits table", () => {
    const c = loadConfig({ ...base, GITHUB_TOKEN: "t" }, withRepo());
    expect(c).toEqual({
      databaseUrl: base.OFS_DATABASE_URL, factoryDir: "/ofs", apiPort: 7878, agentPort: 7879,
      limits: { visitsPerStage: 5, visitsPerTask: 30, harnessTurns: 100, turnTimeoutMs: 30 * 60_000, readyTimeoutMs: 15 * 60_000 },
      maxFeedbackRounds: 3, githubPollMs: 60_000,
    });
  });
  test("ports and factory dir are overridden, and 0 is allowed for ports", () => {
    const c = loadConfig({ ...base, OFS_API_PORT: "0", OFS_AGENT_PORT: "9000", OFS_FACTORY_DIR: "/x" }, factoryOf(null));
    expect([c.apiPort, c.agentPort, c.factoryDir]).toEqual([0, 9000, "/x"]);
  });
  test("each limit variable overrides its default, and a value that is not a positive whole number is a ConfigError", () => {
    const c = loadConfig({ ...base, OFS_MAX_VISITS_PER_STAGE: "2", OFS_MAX_VISITS_PER_TASK: "3", OFS_MAX_HARNESS_TURNS: "4", OFS_TURN_TIMEOUT_MINUTES: "5", OFS_READY_TIMEOUT_MINUTES: "6" }, factoryOf(null));
    expect(c.limits).toEqual({ visitsPerStage: 2, visitsPerTask: 3, harnessTurns: 4, turnTimeoutMs: 300_000, readyTimeoutMs: 360_000 });
    for (const v of ["0", "-1", "1.5", "abc", ""]) {
      const e = err(() => loadConfig({ ...base, OFS_MAX_HARNESS_TURNS: v }, factoryOf(null)));
      expect(e).toBeInstanceOf(ConfigError);
      expect(e.message).toContain("OFS_MAX_HARNESS_TURNS");
    }
  });
  test("a timeout too long for a timer, a port above 65535 and a number too large to hold are ConfigErrors", () => {
    // Node runs a timer longer than 2^31-1 ms (about 35,791 minutes) after 1 ms.
    const ok = loadConfig({ ...base, OFS_TURN_TIMEOUT_MINUTES: "35791", OFS_READY_TIMEOUT_MINUTES: "35791", OFS_API_PORT: "65535" }, factoryOf(null));
    expect(ok.limits.turnTimeoutMs).toBeLessThanOrEqual(2 ** 31 - 1);
    for (const [name, value] of [
      ["OFS_TURN_TIMEOUT_MINUTES", "35792"], ["OFS_READY_TIMEOUT_MINUTES", "100000"],
      ["OFS_API_PORT", "65536"], ["OFS_AGENT_PORT", "70000"], ["OFS_MAX_HARNESS_TURNS", "9".repeat(400)],
    ] as const) {
      const e = err(() => loadConfig({ ...base, [name]: value }, factoryOf(null)));
      expect(e).toBeInstanceOf(ConfigError);
      expect(e.invalid).toEqual([name]);
    }
  });
  test("the feedback variables are overridden, and a value out of range is a ConfigError", () => {
    const c = loadConfig({ ...base, OFS_MAX_FEEDBACK_ROUNDS: "1", OFS_GITHUB_POLL_SECONDS: "15" }, factoryOf(null));
    expect([c.maxFeedbackRounds, c.githubPollMs]).toEqual([1, 15_000]);
    // The longest that a timer can wait, in whole seconds.
    expect(loadConfig({ ...base, OFS_GITHUB_POLL_SECONDS: "2147483" }, factoryOf(null)).githubPollMs).toBe(2_147_483_000);
    for (const [name, value] of [["OFS_MAX_FEEDBACK_ROUNDS", "0"], ["OFS_GITHUB_POLL_SECONDS", "14"], ["OFS_GITHUB_POLL_SECONDS", "2147484"]] as const) {
      const e = err(() => loadConfig({ ...base, [name]: value }, factoryOf(null)));
      expect(e).toBeInstanceOf(ConfigError);
      expect(e.invalid).toEqual([name]);
    }
  });
  test("a missing OFS_DATABASE_URL, OFS_MODEL_BASE_URL, OFS_MODEL_API_KEY or GITHUB_TOKEN is listed in ConfigError.missing", () => {
    const e = err(() => loadConfig({}, withRepo()));
    expect(e.missing).toEqual(["GITHUB_TOKEN", "OFS_DATABASE_URL", "OFS_MODEL_API_KEY", "OFS_MODEL_BASE_URL"]);
  });
  test("every factory secret with no value, or an empty one, is listed, sorted, in one error", () => {
    const f = factoryOf(null, ["w"]);
    f.workers["w"]!.secrets = ["ZED", "ALPHA"];
    f.workers["w"]!.harness.auth = { source: "secret", secretName: "MID" };
    f.workers["foreman"]!.secrets = ["ALPHA"];
    const e = err(() => loadConfig({ ...base, ZED: "" }, f));
    expect(e.missing).toEqual(["ALPHA", "MID", "ZED"]);
    expect(() => loadConfig({ ...base, ZED: "1", ALPHA: "1", MID: "1" }, f)).not.toThrow();
  });
  test("GITHUB_TOKEN is not required when the factory has no repositories", () => {
    expect(() => loadConfig(base, factoryOf(null))).not.toThrow();
  });
  test("the error message lists names and never a value", () => {
    const e = err(() => loadConfig({ OFS_DATABASE_URL: base.OFS_DATABASE_URL, OFS_MAX_VISITS_PER_TASK: "SECRETVAL" }, factoryOf(null)));
    expect(e.message).toContain("OFS_MODEL_API_KEY");
    expect(e.message).not.toContain("SECRETPW");
    expect(e.message).not.toContain("SECRETVAL");
  });
  test("EnvSecretProvider treats empty as absent", () => {
    const s = new EnvSecretProvider({ A: "1", B: "" });
    expect(s.get("A")).toBe("1");
    expect(s.get("B")).toBeUndefined();
    expect(s.get("C")).toBeUndefined();
  });
});
