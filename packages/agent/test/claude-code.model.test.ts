import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { query, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { HarnessConfig } from "@ofsc/shared";
import type { HarnessContext, HarnessTurn } from "../src/harness/harness.js";
import { createClaudeCode, type QueryFn } from "../src/harness/claude-code.js";

const MODEL_URL = process.env.OFS_TEST_MODEL_URL;
const MODEL = process.env.OFS_TEST_MODEL ?? "Qwen3.8-Flash-Next-oQ6e-mtp";
const TIMEOUT = 120_000;

describe.skipIf(!MODEL_URL)("claude code harness against a real model", () => {
  let cwd: string;
  let configDir: string;
  beforeEach(() => {
    cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ofs-model-cwd-")));
    configDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ofs-model-cfg-")));
  });
  afterEach(() => {
    fs.rmSync(cwd, { recursive: true, force: true });
    fs.rmSync(configDir, { recursive: true, force: true });
  });

  function ctx(pluginDir: string | null = null): HarnessContext {
    const config: HarnessConfig = {
      type: "claude-code", model: MODEL, promptAppend: "You are a terse test worker.", tools: null,
      contextTokens: null, autoCompactPercent: null, mcpServers: {},
    };
    return {
      config, cwd, configDir, pluginDir,
      baseEnv: { PATH: process.env.PATH ?? "", HOME: cwd },
      modelBaseUrl: MODEL_URL!, modelApiKey: process.env.OFS_TEST_MODEL_API_KEY ?? "local", redact: (text) => text,
    };
  }
  const turn = (over: Partial<HarnessTurn>): HarnessTurn => ({
    prompt: "", sessionId: null, schema: null, maxTurns: 20, signal: new AbortController().signal, ...over,
  });

  test("a turn writes a file with a tool and reports a session id", async () => {
    const r = await createClaudeCode(ctx()).runTurn(
      turn({ prompt: "Use the Write tool to create a file named hello.txt containing exactly the word pelican. Then say done." }),
      () => {});
    expect(r).toMatchObject({ ok: true });
    expect(r.ok && r.sessionId).toBeTruthy();
    expect(fs.readFileSync(path.join(cwd, "hello.txt"), "utf8")).toContain("pelican");
  }, TIMEOUT);

  test("a second turn resumes the session and recalls a word from the first without tools", async () => {
    const h = createClaudeCode(ctx());
    const first = await h.runTurn(turn({ prompt: "Remember the secret word: marmalade. Reply with just OK." }), () => {});
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const events: string[] = [];
    const second = await h.runTurn(
      turn({ prompt: "What was the secret word? Do not use any tools. Reply with just the word.", sessionId: first.sessionId }),
      (e) => events.push(e.kind));
    expect(second).toMatchObject({ ok: true });
    expect(second.ok && second.text.toLowerCase()).toContain("marmalade");
    expect(events).not.toContain("tool");
  }, TIMEOUT);

  test("a constrained turn returns one of three declared targets", async () => {
    const targets = ["alpha", "beta", "gamma"];
    const r = await createClaudeCode(ctx()).runTurn(turn({
      prompt: "Pick the target named beta.",
      schema: { type: "object", properties: { target: { type: "string", enum: targets } }, required: ["target"], additionalProperties: false },
    }), () => {});
    expect(r).toMatchObject({ ok: true });
    expect(targets).toContain((r.ok && (r.structured as { target: string }).target) as string);
  }, TIMEOUT);

  test("with a plugin folder, the init message lists factory:<name>", async () => {
    const pluginDir = path.join(cwd, "..", path.basename(cwd) + "-plugin");
    fs.mkdirSync(path.join(pluginDir, ".claude-plugin"), { recursive: true });
    fs.mkdirSync(path.join(pluginDir, "skills", "greet"), { recursive: true });
    fs.writeFileSync(path.join(pluginDir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "factory", version: "0.0.0" }));
    fs.writeFileSync(path.join(pluginDir, "skills", "greet", "SKILL.md"),
      "---\nname: greet\ndescription: Greets someone\n---\nSay hello.\n");
    let initMessage: Record<string, unknown> | null = null;
    const spy: QueryFn = (params) => (async function* () {
      for await (const m of query(params)) {
        if (m.type === "system" && m.subtype === "init") initMessage = m as unknown as Record<string, unknown>;
        yield m as SDKMessage;
      }
    })();
    try {
      const r = await createClaudeCode(ctx(pluginDir), spy).runTurn(turn({ prompt: "Reply with just OK.", maxTurns: 3 }), () => {});
      expect(r.ok).toBe(true);
      const skills = ((initMessage as { skills?: unknown } | null)?.skills ?? []) as unknown[];
      const names = skills.map((s) => (typeof s === "string" ? s : String((s as { name?: unknown }).name)));
      console.log("init skills:", JSON.stringify(names));
      expect(names).toContain("factory:greet");
    } finally {
      fs.rmSync(pluginDir, { recursive: true, force: true });
    }
  }, TIMEOUT);
});
