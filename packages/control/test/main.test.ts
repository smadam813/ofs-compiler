import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import type { ResolvedFactory } from "@ofsc/shared";
import { ConfigError } from "../src/config.js";
import { start } from "../src/main.js";
import type { Started } from "../src/main.js";
import { MemorySandboxDriver } from "../src/sandbox/driver.js";
import { MemoryStore } from "../src/store/memory.js";
import { by, factoryOf, FakePullRequests, leaf, pull } from "./fakes.js";
import { scope } from "./walker-env.js";

const dirs: string[] = [];
const started: Started[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const s of started.splice(0)) await s.stop();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const target = {
  target: "compose", project: "ofs-test", network: "ofs-test", controlUrl: "ws://control:7879", runnerImages: { r: "img" },
};

function emit(factory: ResolvedFactory = factoryOf(null), files: Record<string, unknown> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "ofs-main-"));
  dirs.push(dir);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "factory.resolved.json"), JSON.stringify(factory));
  writeFileSync(join(dir, "compose.target.json"), JSON.stringify(target));
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), JSON.stringify(body));
  return dir;
}

const envFor = (dir: string, extra: Record<string, string> = {}): Record<string, string> => ({
  OFS_FACTORY_DIR: dir, OFS_DATABASE_URL: "postgres://unused", OFS_MODEL_BASE_URL: "http://model.invalid",
  OFS_MODEL_API_KEY: "k", OFS_API_PORT: "0", OFS_AGENT_PORT: "0", ...extra,
});

const begin = async (env: Record<string, string>, store = new MemoryStore(), pullRequests?: FakePullRequests): Promise<Started> => {
  const s = await start(env, { store, driver: new MemorySandboxDriver(), pullRequests });
  started.push(s);
  return s;
};

const reachable = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const c = connect(port, "127.0.0.1");
    c.once("connect", () => { c.destroy(); resolve(true); });
    c.once("error", () => resolve(false));
  });

const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });

test("start listens on both ports and /healthz answers", async () => {
  const s = await begin(envFor(emit()));
  expect(s.apiPort).toBeGreaterThan(0);
  expect(s.agentPort).toBeGreaterThan(0);
  const res = await fetch(`http://127.0.0.1:${s.apiPort}/healthz`);
  expect(res.status).toBe(200);
  expect(await reachable(s.agentPort)).toBe(true);
});

test("a declared secret with no value stops start-up with a ConfigError naming it, and nothing listens", async () => {
  const factory = factoryOf(null);
  factory.workers["foreman"]!.secrets = ["MY_SECRET"];
  const [api, agent] = [await freePort(), await freePort()];
  const env = envFor(emit(factory), { OFS_API_PORT: String(api), OFS_AGENT_PORT: String(agent) });
  const err = await start(env, { store: new MemoryStore(), driver: new MemorySandboxDriver() }).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(ConfigError);
  expect((err as ConfigError).missing).toEqual(["MY_SECRET"]);
  expect(await reachable(api)).toBe(false);
  expect(await reachable(agent)).toBe(false);
});

test("a task left running in the store is interrupted after start", async () => {
  const store = new MemoryStore();
  const t = await store.createTask("left over");
  await store.updateTask(t.id, { status: "running" });
  await begin(envFor(emit()), store);
  expect((await store.getTask(t.id))!.status).toBe("interrupted");
});

test("stop closes both servers, and a second stop is harmless", async () => {
  const s = await start(envFor(emit()), { store: new MemoryStore(), driver: new MemorySandboxDriver() });
  await s.stop();
  await s.stop();
  expect(await reachable(s.apiPort)).toBe(false);
  expect(await reachable(s.agentPort)).toBe(false);
});

test("a missing factory.resolved.json is an error naming the file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ofs-main-"));
  dirs.push(dir);
  await expect(start(envFor(dir), { store: new MemoryStore() })).rejects.toThrow(/factory\.resolved\.json/);
});

/** A factory that answers comments on the pull requests of o/n. */
function answering(enabled = true): ResolvedFactory {
  const f = factoryOf(scope("foreman", "a", [leaf("a", "foreman", "end"), leaf("fix", "foreman", "end")]));
  f.repositories = [{ owner: "o", name: "n", codeForge: "github", deferred: false }];
  f.automations["fb"] = {
    name: "fb", enabled, stage: "fix", prompt: "Answer it.", overrides: [],
    triggers: [{ provider: "github", event: "pull_request_commented", filter: { labels: ["factory"], authors: ["me"] } }],
  };
  return f;
}
const TOKEN = "ghp_not_a_real_token";
const commented = () => new FakePullRequests([pull({ comments: [by("me", 1)] })]);

test("a comment on a pull request becomes a task without a command, and stop ends the polling", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "setTimeout", "clearTimeout"] });
  try {
    const store = new MemoryStore();
    const source = commented();
    const s = await begin(envFor(emit(answering()), { GITHUB_TOKEN: TOKEN, OFS_GITHUB_POLL_SECONDS: "20" }), store, source);
    await vi.waitFor(async () => expect(await store.listTasks()).toMatchObject([{ stage: "fix", source: { automation: "fb", pullRequest: 7, items: ["comment-1"] } }]));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(source.reads).toHaveLength(2);
    await s.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(source.reads).toHaveLength(2);
  } finally {
    vi.useRealTimers();
  }
});

test("without an enabled feedback automation no pull request is read", async () => {
  const source = commented();
  await begin(envFor(emit(answering(false)), { GITHUB_TOKEN: TOKEN }), new MemoryStore(), source);
  await new Promise((r) => setTimeout(r, 20));
  expect(source.reads).toEqual([]);
});

test("a check that fails is logged without the token", async () => {
  const lines: string[] = [];
  vi.spyOn(process.stderr, "write").mockImplementation((s) => { lines.push(String(s)); return true; });
  const source = commented();
  source.failing.set("o/n", new Error(`refused ${TOKEN}`));
  await begin(envFor(emit(answering()), { GITHUB_TOKEN: TOKEN }), new MemoryStore(), source);
  await vi.waitFor(() => expect(lines).toEqual(["feedback: fb, o/n: refused ***\n"]));
});
