import type { McpServer, RepoRef } from "./resolved-model.js";

export const AGENT_PROTOCOL = 1;
export const AGENT_PATH = "/agent";

// What one agent message may carry. The agent cuts to these before it sends; the control service enforces them on arrival.
/** The largest message the control service accepts from an agent; a larger one closes the connection (code 1009). */
export const AGENT_MESSAGE_MAX_BYTES = 1024 * 1024;
/** A result's text, or a failure's message, beyond this many characters is cut. */
export const RESULT_TEXT_LIMIT = 200_000;
/** A stream event's text is cut to this many characters. */
export const EVENT_TEXT_LIMIT = 4000;

export interface SkillFile { path: string; base64: string }   // path inside the skill folder, "/" separators
export interface SkillBundle { name: string; files: SkillFile[] }
export interface HarnessConfig {
  type: string; model: string; promptAppend: string;
  tools: string[] | null;                 // null means the default list
  contextTokens: number | null; autoCompactPercent: number | null;
  mcpServers: Record<string, McpServer>;
}
export interface InitMessage {
  type: "init"; protocol: 1; runId: number; worker: string;
  repositories: RepoRef[]; setupCommands: string[];
  /** Names of the sandbox's variables whose values are secrets; the agent keeps those values out of what it reports. */
  secretNames: string[];
  skills: SkillBundle[]; harness: HarnessConfig;
}
export interface TurnMessage {
  type: "turn"; turnId: string; prompt: string; sessionId: string | null;
  schema: Record<string, unknown> | null; maxTurns: number;
}
export interface CancelMessage { type: "cancel"; turnId: string }
export type ControlMessage = InitMessage | TurnMessage | CancelMessage;

export type SetupStep = "clone" | "setup" | "skills" | "harness";
export interface TurnEvent { kind: "text" | "tool" | "compaction" | "info"; text: string }
export type TurnFailureKind = "error" | "max_turns" | "cancelled";
export interface HelloMessage { type: "hello"; protocol: 1 }
export interface ReadyMessage { type: "ready" }
export interface SetupFailedMessage { type: "setup_failed"; step: SetupStep; message: string }
export interface EventMessage { type: "event"; turnId: string; event: TurnEvent }
export type ResultMessage =
  | { type: "result"; turnId: string; ok: true; sessionId: string; text: string; structured: unknown }   // structured is null when no schema was sent
  | { type: "result"; turnId: string; ok: false; sessionId: string | null; kind: TurnFailureKind; message: string };
export type AgentMessage = HelloMessage | ReadyMessage | SetupFailedMessage | EventMessage | ResultMessage;

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
const isStr = (v: unknown): v is string => typeof v === "string";
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isStrArray = (v: unknown): v is string[] => Array.isArray(v) && v.every(isStr);
const isOptStr = (v: unknown): boolean => v === undefined || isStr(v);
const isOptStrArray = (v: unknown): boolean => v === undefined || isStrArray(v);
function isStrRecord(v: unknown): boolean {
  return isObj(v) && Object.values(v).every(isStr);
}
function isNullOr(v: unknown, check: (x: unknown) => boolean): boolean {
  return v === null || check(v);
}

function isRepoRef(v: unknown): v is RepoRef {
  return isObj(v) && isStr(v.owner) && isStr(v.name) && isStr(v.codeForge);
}
function isMcpServer(v: unknown): v is McpServer {
  return isObj(v) && isOptStr(v.command) && isOptStrArray(v.args)
    && (v.env === undefined || isStrRecord(v.env))
    && isOptStr(v.url) && (v.headers === undefined || isStrRecord(v.headers));
}
function isSkillFile(v: unknown): v is SkillFile {
  return isObj(v) && isStr(v.path) && isStr(v.base64);
}
function isSkillBundle(v: unknown): v is SkillBundle {
  return isObj(v) && isStr(v.name) && Array.isArray(v.files) && v.files.every(isSkillFile);
}
function isHarnessConfig(v: unknown): v is HarnessConfig {
  return isObj(v) && isStr(v.type) && isStr(v.model) && isStr(v.promptAppend)
    && isNullOr(v.tools, isStrArray)
    && isNullOr(v.contextTokens, isNum) && isNullOr(v.autoCompactPercent, isNum)
    && isObj(v.mcpServers) && Object.values(v.mcpServers).every(isMcpServer);
}
function isTurnEvent(v: unknown): v is TurnEvent {
  return isObj(v) && (v.kind === "text" || v.kind === "tool" || v.kind === "compaction" || v.kind === "info") && isStr(v.text);
}

function parseJsonObject(raw: string): Obj | null {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return null; }
  return isObj(value) ? value : null;
}

export function parseControlMessage(raw: string): ControlMessage | null {
  const m = parseJsonObject(raw);
  if (!m) return null;
  switch (m.type) {
    case "init":
      return m.protocol === AGENT_PROTOCOL && isNum(m.runId) && isStr(m.worker)
        && Array.isArray(m.repositories) && m.repositories.every(isRepoRef)
        && isStrArray(m.setupCommands)
        && isStrArray(m.secretNames)
        && Array.isArray(m.skills) && m.skills.every(isSkillBundle)
        && isHarnessConfig(m.harness)
        ? (m as unknown as InitMessage) : null;
    case "turn":
      return isStr(m.turnId) && isStr(m.prompt) && isNullOr(m.sessionId, isStr)
        && isNullOr(m.schema, isObj) && isNum(m.maxTurns)
        ? (m as unknown as TurnMessage) : null;
    case "cancel":
      return isStr(m.turnId) ? (m as unknown as CancelMessage) : null;
    default:
      return null;
  }
}

export function parseAgentMessage(raw: string): AgentMessage | null {
  const m = parseJsonObject(raw);
  if (!m) return null;
  switch (m.type) {
    case "hello":
      return m.protocol === AGENT_PROTOCOL ? (m as unknown as HelloMessage) : null;
    case "ready":
      return m as unknown as ReadyMessage;
    case "setup_failed":
      return (m.step === "clone" || m.step === "setup" || m.step === "skills" || m.step === "harness") && isStr(m.message)
        ? (m as unknown as SetupFailedMessage) : null;
    case "event":
      return isStr(m.turnId) && isTurnEvent(m.event) ? (m as unknown as EventMessage) : null;
    case "result":
      if (!isStr(m.turnId)) return null;
      if (m.ok === true) {
        return isStr(m.sessionId) && isStr(m.text) && "structured" in m
          ? (m as unknown as ResultMessage) : null;
      }
      if (m.ok === false) {
        return isNullOr(m.sessionId, isStr)
          && (m.kind === "error" || m.kind === "max_turns" || m.kind === "cancelled") && isStr(m.message)
          ? (m as unknown as ResultMessage) : null;
      }
      return null;
    default:
      return null;
  }
}
