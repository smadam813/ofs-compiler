import { expect, test } from "vitest";
import {
  parseAgentMessage, parseControlMessage,
  type AgentMessage, type ControlMessage,
} from "@ofsc/shared";

const controlSamples: ControlMessage[] = [
  {
    type: "init", protocol: 1, runId: 7, worker: "builder",
    repositories: [{ owner: "o", name: "r", codeForge: "github" }],
    setupCommands: ["npm ci"],
    secretNames: ["GITHUB_TOKEN", "OFS_RUN_TOKEN"],
    skills: [{ name: "s", files: [{ path: "SKILL.md", base64: "aGk=" }] }],
    harness: {
      type: "claude-code", model: "m", promptAppend: "", tools: null,
      contextTokens: 1000, autoCompactPercent: 40,
      mcpServers: { a: { command: "x", args: ["1"], env: { K: "v" } }, b: { url: "http://h", headers: { H: "v" } } },
    },
  },
  { type: "turn", turnId: "t1", prompt: "p", sessionId: null, schema: { type: "object" }, maxTurns: 5 },
  { type: "turn", turnId: "t2", prompt: "p", sessionId: "s", schema: null, maxTurns: 5 },
  { type: "cancel", turnId: "t1" },
];

const agentSamples: AgentMessage[] = [
  { type: "hello", protocol: 1 },
  { type: "ready" },
  { type: "setup_failed", step: "clone", message: "boom" },
  { type: "event", turnId: "t", event: { kind: "tool", text: "ls" } },
  { type: "result", turnId: "t", ok: true, sessionId: "s", text: "done", structured: { a: 1 } },
  { type: "result", turnId: "t", ok: true, sessionId: "s", text: "done", structured: null },
  { type: "result", turnId: "t", ok: false, sessionId: null, kind: "max_turns", message: "too many" },
];

test("each message of both directions survives JSON round-trip through its parser", () => {
  for (const m of controlSamples) expect(parseControlMessage(JSON.stringify(m))).toEqual(m);
  for (const m of agentSamples) expect(parseAgentMessage(JSON.stringify(m))).toEqual(m);
});

test.each([
  "", "not json", "[]", "null", '{"type":"nope"}', '{"type":"turn"}',
  '{"type":"turn","turnId":1,"prompt":"p","sessionId":null,"schema":null,"maxTurns":5}',
  '{"type":"result","turnId":"t","ok":true}', '{"type":"hello","protocol":2}',
])("parsers return null for %s", (raw) => {
  expect(parseControlMessage(raw)).toBeNull();
  expect(parseAgentMessage(raw)).toBeNull();
});

test("a control message is not accepted by the agent-message parser, and the reverse", () => {
  for (const m of controlSamples) expect(parseAgentMessage(JSON.stringify(m))).toBeNull();
  for (const m of agentSamples) expect(parseControlMessage(JSON.stringify(m))).toBeNull();
});

test("fields of the wrong type are rejected", () => {
  const init = JSON.stringify({ ...controlSamples[0], runId: "7" });
  expect(parseControlMessage(init)).toBeNull();
  const badRepo = JSON.stringify({ ...controlSamples[0], repositories: [{ owner: "o" }] });
  expect(parseControlMessage(badRepo)).toBeNull();
  const badHarness = JSON.stringify({ ...controlSamples[0], harness: { type: "x" } });
  expect(parseControlMessage(badHarness)).toBeNull();
  expect(parseControlMessage(JSON.stringify({ ...controlSamples[0], protocol: 2 }))).toBeNull();
  expect(parseControlMessage(JSON.stringify({ ...controlSamples[0], secretNames: [1] }))).toBeNull();
  const { secretNames: _, ...withoutNames } = controlSamples[0] as Record<string, unknown>;
  expect(parseControlMessage(JSON.stringify(withoutNames))).toBeNull();
  expect(parseAgentMessage('{"type":"setup_failed","step":"nope","message":"m"}')).toBeNull();
  expect(parseAgentMessage('{"type":"event","turnId":"t","event":{"kind":"x","text":"t"}}')).toBeNull();
  expect(parseAgentMessage('{"type":"result","turnId":"t","ok":false,"sessionId":null,"kind":"weird","message":"m"}')).toBeNull();
});
