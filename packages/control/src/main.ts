#!/usr/bin/env node
import { realpathSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { FACTORY_DIR, feedbackAutomations, gitHubApi, redactor } from "@ofsc/shared";
import { createApi } from "./api.js";
import { AgentHub } from "./agents/hub.js";
import { buildInit } from "./agents/init.js";
import { ConfigError, loadConfig } from "./config.js";
import { Engine } from "./engine/engine.js";
import { GitHubPullRequests } from "./feedback/github-source.js";
import { FeedbackPoller } from "./feedback/poller.js";
import type { PullRequestSource } from "./feedback/source.js";
import { loadEmitted } from "./model.js";
import { RunService } from "./runs.js";
import { DockerSandboxDriver } from "./sandbox/docker.js";
import type { SandboxDriver } from "./sandbox/driver.js";
import { EnvSecretProvider } from "./secrets.js";
import { ObservedStore } from "./store/observed.js";
import { PgStore } from "./store/pg.js";
import type { Store } from "./store/store.js";

export interface Started { apiPort: number; agentPort: number; engine: Engine; stop(): Promise<void> }
export interface StartOverrides { store?: Store; driver?: SandboxDriver; pullRequests?: PullRequestSource }

/** Loads the emitted files and configuration, migrates the store, recovers tasks, listens, and looks for pull request feedback if an automation asks for it. Throws ConfigError before listening. */
export async function start(env: Record<string, string | undefined>, overrides: StartOverrides = {}): Promise<Started> {
  const { model, target } = loadEmitted(env["OFS_FACTORY_DIR"] || FACTORY_DIR);
  const config = loadConfig(env, model.factory);

  const closers: (() => Promise<void>)[] = [];
  const closeAll = async (): Promise<void> => {
    // Most recently opened first: poller, API, hub, store.
    for (const close of closers.splice(0).reverse()) await close().catch(() => {});
  };

  try {
    let inner = overrides.store;
    if (!inner) {
      const pg = await PgStore.connect(config.databaseUrl);
      closers.push(() => pg.close());
      await pg.migrate();
      inner = pg;
    }
    const store = new ObservedStore(inner);
    if (overrides.store) closers.push(() => store.close());

    const driver = overrides.driver ?? new DockerSandboxDriver(target);
    // init is called only once an agent connects, after runs is built.
    const hub = new AgentHub({ store, init: (run) => buildInit(model, config.factoryDir, run, runs.secretNames(run)) });
    const runs = new RunService({
      store, driver, channel: hub, secrets: new EnvSecretProvider(env), model, target, limits: config.limits,
    });
    const engine = new Engine({ store, runs, model, limits: config.limits });
    await engine.recover();

    const agentPort = await hub.listen(config.agentPort);
    closers.push(() => hub.close());

    const api = createApi(engine, store);
    await new Promise<void>((resolve, reject) => {
      api.once("error", reject);
      api.listen(config.apiPort, "127.0.0.1", () => resolve());
    });
    closers.push(() => new Promise<void>((resolve) => {
      api.closeAllConnections();
      api.close(() => resolve());
    }));
    const apiPort = (api.address() as AddressInfo).port;

    const automations = feedbackAutomations(model.factory);
    if (automations.length > 0) {
      const token = env["GITHUB_TOKEN"] ?? "";
      const redact = redactor({ GITHUB_TOKEN: token }, ["GITHUB_TOKEN"]);
      const poller = new FeedbackPoller({
        engine, store, source: overrides.pullRequests ?? new GitHubPullRequests(gitHubApi(token)),
        automations, factory: model.factory.name, maxRounds: config.maxFeedbackRounds,
        log: (line) => { process.stderr.write(`feedback: ${redact(line)}\n`); },
      });
      closers.push(() => poller.stop());
      poller.start(config.githubPollMs);
    }

    let stopping: Promise<void> | null = null;
    const stop = (): Promise<void> => (stopping ??= closeAll());
    return { apiPort, agentPort, engine, stop };
  } catch (e) {
    await closeAll();
    throw e;
  }
}

function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

async function run(): Promise<void> {
  let started: Started;
  try {
    started = await start(process.env);
  } catch (e) {
    if (e instanceof ConfigError) {
      process.stderr.write(`Missing values in .env:\n${e.missing.map((n) => `${n}\n`).join("")}`);
      if (e.invalid.length) process.stderr.write(`Values in .env that cannot be used:\n${e.invalid.map((n) => `${n}\n`).join("")}`);
    } else {
      process.stderr.write(`${e instanceof Error ? e.message : "Start-up failed."}\n`);
    }
    process.exit(1);
  }
  process.stdout.write(`ofs-control listening: api on 127.0.0.1:${started.apiPort}, agents on port ${started.agentPort}\n`);
  const shutdown = (): void => { void started.stop().then(() => process.exit(0)); };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}

if (isEntryPoint()) await run();
