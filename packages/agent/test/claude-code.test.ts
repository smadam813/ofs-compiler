import { describe, expect, test } from "vitest";
import type { Options, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { HarnessConfig, TurnEvent } from "@ofsc/shared";
import { createHarness, type HarnessContext, type HarnessTurn } from "../src/harness/harness.js";
import {
  DEFAULT_TOOLS, claudeCodeEnv, claudeCodeOptions, createClaudeCode, toolsFor, type QueryFn,
} from "../src/harness/claude-code.js";
import { SetupFailure, redactor } from "../src/setup.js";

const config: HarnessConfig = {
  type: "claude-code", model: "m-1", promptAppend: "Be the foreman.", tools: null,
  contextTokens: 1000, autoCompactPercent: 40, mcpServers: {},
};
function ctx(over: Partial<HarnessContext> = {}, cfg: Partial<HarnessConfig> = {}): HarnessContext {
  return {
    config: { ...config, ...cfg }, cwd: "/ws", configDir: "/cfg", pluginDir: null,
    baseEnv: { FOO: "bar", PATH: "/bin" }, modelBaseUrl: "http://m:8000", modelApiKey: "k", redact: (text) => text, ...over,
  };
}
function turn(over: Partial<HarnessTurn> = {}): HarnessTurn {
  return { prompt: "hi", sessionId: null, schema: null, maxTurns: 7, signal: new AbortController().signal, ...over };
}
const msg = (m: unknown) => m as SDKMessage;
const init = (id = "s1") => msg({ type: "system", subtype: "init", session_id: id });
const ok = (extra: Record<string, unknown> = {}) =>
  msg({ type: "result", subtype: "success", result: "done", session_id: "s2", ...extra });

function scripted(messages: SDKMessage[], seen: Array<{ prompt: string; options?: Options }> = []): QueryFn {
  return (params) => {
    seen.push(params);
    return (async function* () { for (const m of messages) yield m; })();
  };
}
async function run(messages: SDKMessage[], t: HarnessTurn = turn(), c: HarnessContext = ctx()) {
  const events: TurnEvent[] = [];
  const result = await createClaudeCode(c, scripted(messages)).runTurn(t, (e) => events.push(e));
  return { result, events };
}
async function optionsOf(c: HarnessContext, t: HarnessTurn): Promise<Options> {
  const seen: Array<{ prompt: string; options?: Options }> = [];
  await createClaudeCode(c, scripted([init(), ok()], seen)).runTurn(t, () => {});
  return seen[0]!.options!;
}

describe("options", () => {
  test("carry model, cwd, tools, the appended prompt, empty settingSources, and permission prompts off", async () => {
    const o = await optionsOf(ctx(), turn());
    expect(o.model).toBe("m-1");
    expect(o.cwd).toBe("/ws");
    expect(o.tools).toEqual([...DEFAULT_TOOLS].filter((t) => t !== "Skill"));
    expect(o.systemPrompt).toEqual({ type: "preset", preset: "claude_code", append: "Be the foreman." });
    expect(o.settingSources).toEqual([]);
    expect(o.permissionMode).toBe("bypassPermissions");
    expect(o.allowDangerouslySkipPermissions).toBe(true);
    expect(o.maxTurns).toBe(7);
  });
  test("resume is set only when the turn has a session id", async () => {
    expect("resume" in (await optionsOf(ctx(), turn()))).toBe(false);
    expect((await optionsOf(ctx(), turn({ sessionId: "abc" }))).resume).toBe("abc");
  });
  test("outputFormat is set only when the turn has a schema", async () => {
    expect("outputFormat" in (await optionsOf(ctx(), turn()))).toBe(false);
    const schema = { type: "object" };
    expect((await optionsOf(ctx(), turn({ schema }))).outputFormat).toEqual({ type: "json_schema", schema });
  });
  test("plugins holds the plugin folder only when there are skills, and Skill is in tools only then", async () => {
    const without = await optionsOf(ctx(), turn());
    expect("plugins" in without).toBe(false);
    expect(without.tools).not.toContain("Skill");
    const withSkills = await optionsOf(ctx({ pluginDir: "/plug" }), turn());
    expect(withSkills.plugins).toEqual([{ type: "local", path: "/plug" }]);
    expect(withSkills.tools).toContain("Skill");
  });
  test("x-ofsc tools replace the default list", () => {
    expect(toolsFor({ ...config, tools: ["Read", "Grep"] }, true)).toEqual(["Read", "Grep"]);
    expect(toolsFor({ ...config, tools: ["Read", "Skill"] }, false)).toEqual(["Read"]);
    expect(toolsFor(config, true)).toEqual([...DEFAULT_TOOLS]);
  });
  test("a spec-shaped stdio MCP server and a url one are both passed in the SDK's shape", async () => {
    const o = await optionsOf(ctx({}, { mcpServers: {
      a: { command: "node", args: ["x.js"], env: { K: "v" } },
      b: { url: "http://h/mcp", headers: { Authorization: "t" } },
      c: {},
    } }), turn());
    expect(o.mcpServers).toEqual({
      a: { command: "node", args: ["x.js"], env: { K: "v" } },
      b: { type: "http", url: "http://h/mcp", headers: { Authorization: "t" } },
    });
  });
  test("the abort controller follows the turn's signal", async () => {
    const ac = new AbortController();
    const o = await optionsOf(ctx(), turn({ signal: ac.signal }));
    expect(o.abortController!.signal.aborted).toBe(false);
    ac.abort();
    expect(o.abortController!.signal.aborted).toBe(true);
  });
});

describe("env", () => {
  test("starts from the base env and adds every variable in the design's table", () => {
    const e = claudeCodeEnv(ctx());
    expect(e).toMatchObject({
      FOO: "bar", ANTHROPIC_BASE_URL: "http://m:8000", ANTHROPIC_API_KEY: "k", ANTHROPIC_MODEL: "m-1",
      ANTHROPIC_DEFAULT_OPUS_MODEL: "m-1", ANTHROPIC_DEFAULT_SONNET_MODEL: "m-1", ANTHROPIC_DEFAULT_HAIKU_MODEL: "m-1",
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: "1000", CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "40",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_TELEMETRY: "1",
      CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: "1", CLAUDE_CODE_DISABLE_BUNDLED_SKILLS: "1",
      CLAUDE_CONFIG_DIR: "/cfg",
    });
    expect(Object.values(e).every((v) => typeof v === "string")).toBe(true);
  });
  test.each([["http://m:8000/", "http://m:8000"], ["http://m:8000/v1", "http://m:8000"], ["http://m:8000/v1/", "http://m:8000"]])(
    "the model URL %s loses a trailing slash or /v1", (url, expected) => {
      expect(claudeCodeEnv(ctx({ modelBaseUrl: url })).ANTHROPIC_BASE_URL).toBe(expected);
    });
  test("context and compaction variables are absent when the config has null", () => {
    const e = claudeCodeEnv(ctx({}, { contextTokens: null, autoCompactPercent: null }));
    expect("CLAUDE_CODE_MAX_CONTEXT_TOKENS" in e).toBe(false);
    expect("CLAUDE_AUTOCOMPACT_PCT_OVERRIDE" in e).toBe(false);
  });
  test("options use the env", async () => {
    expect((await optionsOf(ctx(), turn())).env).toEqual(claudeCodeOptions(ctx(), turn()).env);
  });
});

describe("stream", () => {
  test("text, tool calls and compaction become events in order", async () => {
    const long = "x".repeat(900);
    const { result, events } = await run([
      init(),
      msg({ type: "assistant", message: { content: [
        { type: "text", text: "thinking" },
        { type: "tool_use", name: "Bash", input: { command: long } },
        { type: "weird" }, null, "str",
      ] } }),
      msg({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "auto", pre_tokens: 123 } }),
      ok(),
    ]);
    expect(result.ok).toBe(true);
    expect(events.map((e) => e.kind)).toEqual(["text", "tool", "compaction"]);
    expect(events[0]!.text).toBe("thinking");
    expect(events[1]!.text.startsWith("Bash ")).toBe(true);
    expect(events[1]!.text.length).toBeLessThanOrEqual(500);
    expect(events[2]!.text).toBe("auto, 123 tokens before");
  });
  test("event text is redacted before it is cut, so a secret crossing the cut leaves no part of itself", async () => {
    const secret = "ghp_0123456789abcdefghij";
    // "Bash " plus the JSON before the secret puts the secret across the 500-character cut.
    const command = "y".repeat(500 - "Bash {\"command\":\"".length - 10) + secret;
    const c = ctx({ redact: redactor({ GITHUB_TOKEN: secret }, ["GITHUB_TOKEN"]) });
    const { events } = await run([
      init(),
      msg({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command } }, { type: "text", text: `see ${secret}` }] } }),
      ok(),
    ], turn(), c);
    expect(`Bash ${JSON.stringify({ command })}`.slice(0, 500)).toContain(secret.slice(0, 10));
    expect(events[0]!.text).not.toContain(secret.slice(0, 6));
    expect(events[0]!.text.endsWith("***\"}")).toBe(true);
    expect(events[1]!.text).toBe("see ***");
  });
  test("a secret that JSON escapes is redacted in a tool event", async () => {
    const secret = 'pa"ss\\word\n1';
    const c = ctx({ redact: redactor({ S: secret }, ["S"]) });
    const { events } = await run([
      init(),
      msg({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command: `echo ${secret}`, list: [secret] } }] } }),
      ok(),
    ], turn(), c);
    expect(events[0]!.text).toBe('Bash {"command":"echo ***","list":["***"]}');
  });
  test("the final text and a failure's message are redacted, before the client cuts them", async () => {
    const secret = "ghp_0123456789abcdefghij";
    const c = ctx({ redact: redactor({ GITHUB_TOKEN: secret }, ["GITHUB_TOKEN"]) });
    const good = await run([init(), msg({ type: "result", subtype: "success", result: `it is ${secret}` })], turn(), c);
    expect(good.result).toMatchObject({ ok: true, text: "it is ***" });
    const failed = await run([init(), msg({ type: "result", subtype: "success", is_error: true, result: `bad ${secret}` })], turn(), c);
    expect(failed.result).toMatchObject({ ok: false, message: "bad ***" });
  });
  test("an assistant message with no content array is skipped", async () => {
    const { events, result } = await run([init(), msg({ type: "assistant", message: {} }), ok()]);
    expect(events).toEqual([]);
    expect(result.ok).toBe(true);
  });

  const schema = { type: "object" };
  test.each([
    ["success without a schema", [init(), ok()], null, { ok: true, sessionId: "s2", text: "done", structured: null }],
    ["success with a schema and an answer", [init(), ok({ structured_output: { a: 1 } })], schema,
      { ok: true, sessionId: "s2", text: "done", structured: { a: 1 } }],
    ["success with a schema and no answer", [init(), ok()], schema,
      { ok: false, sessionId: "s2", kind: "error", message: "no structured answer" }],
    ["success that carries an API error (is_error true)", [init(), ok({ is_error: true, result: "API Error: 500 model server down" })], null,
      { ok: false, sessionId: "s2", kind: "error", message: "API Error: 500 model server down" }],
    ["success that carries an API error, with a schema", [init(), ok({ is_error: true, result: "API Error: 401" })], schema,
      { ok: false, sessionId: "s2", kind: "error", message: "API Error: 401" }],
    ["success with is_error false", [init(), ok({ is_error: false })], null, { ok: true, sessionId: "s2", text: "done", structured: null }],
    ["error_max_turns", [init(), msg({ type: "result", subtype: "error_max_turns", errors: [], session_id: "s2" })], null,
      { ok: false, sessionId: "s2", kind: "max_turns" }],
    ["error_during_execution", [init(), msg({ type: "result", subtype: "error_during_execution", errors: ["a", "b"], session_id: "s2" })], null,
      { ok: false, sessionId: "s2", kind: "error", message: "a; b" }],
    ["error_max_structured_output_retries", [init(), msg({ type: "result", subtype: "error_max_structured_output_retries", errors: ["bad"], session_id: "s2" })], schema,
      { ok: false, sessionId: "s2", kind: "error", message: "bad" }],
    ["error_max_budget_usd", [init(), msg({ type: "result", subtype: "error_max_budget_usd", errors: [], session_id: "s2" })], null,
      { ok: false, sessionId: "s2", kind: "error" }],
    ["a stream that ends with no result", [init()], null,
      { ok: false, sessionId: "s1", kind: "error" }],
  ] as const)("%s", async (_name, messages, sch, expected) => {
    const { result } = await run([...messages], turn({ schema: sch as Record<string, unknown> | null }));
    expect(result).toMatchObject(expected);
  });

  test("an error result keeps the session id from the init message", async () => {
    const { result } = await run([init("from-init"), msg({ type: "result", subtype: "error_during_execution", errors: ["x"] })]);
    expect(result).toMatchObject({ ok: false, sessionId: "from-init", kind: "error" });
  });
  test("a thrown error after abort is cancelled, and before abort is error", async () => {
    const throwing: QueryFn = () => (async function* () { yield init(); throw new Error("boom"); })();
    const before = await createHarnessFrom(throwing).runTurn(turn(), () => {});
    expect(before).toMatchObject({ ok: false, kind: "error", sessionId: "s1", message: "boom" });
    const ac = new AbortController();
    ac.abort();
    const after = await createHarnessFrom(throwing).runTurn(turn({ signal: ac.signal }), () => {});
    expect(after).toMatchObject({ ok: false, kind: "cancelled" });
  });
  test("a queryFn that throws synchronously still resolves", async () => {
    const r = await createHarnessFrom(() => { throw new Error("sync"); }).runTurn(turn(), () => {});
    expect(r).toMatchObject({ ok: false, kind: "error", message: "sync" });
  });
});

function createHarnessFrom(q: QueryFn) { return createClaudeCode(ctx(), q); }

describe("createHarness", () => {
  test("refuses another harness type with a SetupFailure", () => {
    try {
      createHarness(ctx({}, { type: "codex" }));
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(SetupFailure);
      expect((e as SetupFailure).step).toBe("harness");
    }
  });
});

describe("a result without a session id", () => {
  test("success with no session id is a failed turn", async () => {
    const { result } = await run([msg({ type: "result", subtype: "success", result: "ok" })]);
    expect(result).toEqual({ ok: false, sessionId: null, kind: "error", message: "the harness reported success without a session id" });
  });
});
