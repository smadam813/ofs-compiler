import { query, type McpServerConfig, type Options, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { HarnessConfig, McpServer, TurnEvent } from "@ofsc/shared";
import type { Harness, HarnessContext, HarnessResult, HarnessTurn } from "./harness.js";

export const DEFAULT_TOOLS: readonly string[] = ["Bash", "Read", "Write", "Edit", "Glob", "Grep", "Skill"];

const TOOL_EVENT_LIMIT = 500;

export function toolsFor(config: HarnessConfig, hasSkills: boolean): string[] {
  const list = config.tools ?? [...DEFAULT_TOOLS];
  return hasSkills ? [...list] : list.filter((t) => t !== "Skill");
}

export function claudeCodeEnv(ctx: HarnessContext): Record<string, string> {
  const { config } = ctx;
  const env: Record<string, string> = {
    ...ctx.baseEnv,
    ANTHROPIC_BASE_URL: ctx.modelBaseUrl.replace(/\/+$/, "").replace(/\/v1$/, ""),
    ANTHROPIC_API_KEY: ctx.modelApiKey,
    ANTHROPIC_MODEL: config.model,
    ANTHROPIC_DEFAULT_OPUS_MODEL: config.model,
    ANTHROPIC_DEFAULT_SONNET_MODEL: config.model,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: config.model,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_TELEMETRY: "1",
    CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: "1",
    CLAUDE_CODE_DISABLE_BUNDLED_SKILLS: "1",
    CLAUDE_CONFIG_DIR: ctx.configDir,
  };
  if (config.contextTokens !== null) env.CLAUDE_CODE_MAX_CONTEXT_TOKENS = String(config.contextTokens);
  if (config.autoCompactPercent !== null) env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE = String(config.autoCompactPercent);
  return env;
}

function mcpServersFor(servers: Record<string, McpServer>): Record<string, McpServerConfig> {
  const out: Record<string, McpServerConfig> = {};
  for (const [name, s] of Object.entries(servers)) {
    if (s.command) {
      out[name] = {
        command: s.command,
        ...(s.args ? { args: s.args } : {}),
        ...(s.env ? { env: s.env } : {}),
      };
    } else if (s.url) {
      out[name] = { type: "http", url: s.url, ...(s.headers ? { headers: s.headers } : {}) };
    }
  }
  return out;
}

export function claudeCodeOptions(ctx: HarnessContext, turn: HarnessTurn): Options {
  const abortController = new AbortController();
  if (turn.signal.aborted) abortController.abort();
  else turn.signal.addEventListener("abort", () => abortController.abort(), { once: true });
  return {
    model: ctx.config.model,
    cwd: ctx.cwd,
    tools: toolsFor(ctx.config, ctx.pluginDir !== null),
    systemPrompt: { type: "preset", preset: "claude_code", append: ctx.config.promptAppend },
    settingSources: [],
    permissionMode: "bypassPermissions",
    allowDangerouslySkipPermissions: true,
    maxTurns: turn.maxTurns,
    mcpServers: mcpServersFor(ctx.config.mcpServers),
    env: claudeCodeEnv(ctx),
    abortController,
    ...(turn.sessionId ? { resume: turn.sessionId } : {}),
    ...(turn.schema ? { outputFormat: { type: "json_schema" as const, schema: turn.schema } } : {}),
    ...(ctx.pluginDir !== null ? { plugins: [{ type: "local" as const, path: ctx.pluginDir }] } : {}),
  };
}

export type QueryFn = (params: { prompt: string; options?: Options }) => AsyncIterable<SDKMessage>;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/** Redacts before any cut, so a secret value that crosses the cut cannot leave its start behind. */
function eventsOf(message: Obj, redact: (text: string) => string): TurnEvent[] {
  const inner = message.message;
  const content = isObj(inner) ? inner.content : undefined;
  if (!Array.isArray(content)) return [];
  const events: TurnEvent[] = [];
  for (const block of content) {
    if (!isObj(block)) continue;
    if (block.type === "text" && typeof block.text === "string") {
      events.push({ kind: "text", text: redact(block.text) });
    } else if (block.type === "tool_use" && typeof block.name === "string") {
      let input: string;
      // Each string is redacted before JSON escapes it: an escaped quote, backslash or newline would hide a secret value.
      try { input = JSON.stringify(block.input, (_key, v: unknown) => (typeof v === "string" ? redact(v) : v)) ?? ""; } catch { input = ""; }
      events.push({ kind: "tool", text: redact(`${block.name} ${input}`).slice(0, TOOL_EVENT_LIMIT) });
    }
  }
  return events;
}

function failureMessage(result: Obj): string {
  const errors = Array.isArray(result.errors) ? result.errors.filter((e): e is string => typeof e === "string") : [];
  return errors.length > 0 ? errors.join("; ") : `the harness ended with ${String(result.subtype)}`;
}

function describeError(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

const noSessionId: HarnessResult = { ok: false, sessionId: null, kind: "error", message: "the harness reported success without a session id" };

export function createClaudeCode(ctx: HarnessContext, queryFn: QueryFn = query): Harness {
  const harness = rawClaudeCode(ctx, queryFn);
  return {
    async runTurn(turn, onEvent): Promise<HarnessResult> {
      // Redacted here because the client cuts long texts before it sends them.
      const r = await harness.runTurn(turn, onEvent);
      return r.ok ? { ...r, text: ctx.redact(r.text) } : { ...r, message: ctx.redact(r.message) };
    },
  };
}

function rawClaudeCode(ctx: HarnessContext, queryFn: QueryFn): Harness {
  return {
    async runTurn(turn, onEvent): Promise<HarnessResult> {
      let sessionId: string | null = null;
      try {
        const stream = queryFn({ prompt: turn.prompt, options: claudeCodeOptions(ctx, turn) });
        for await (const raw of stream) {
          const m = raw as unknown as Obj;
          if (typeof m.session_id === "string") sessionId = m.session_id;
          if (m.type === "system" && m.subtype === "compact_boundary") {
            const meta = isObj(m.compact_metadata) ? m.compact_metadata : {};
            onEvent({ kind: "compaction", text: `${String(meta.trigger)}, ${String(meta.pre_tokens)} tokens before` });
          } else if (m.type === "assistant") {
            for (const e of eventsOf(m, ctx.redact)) onEvent(e);
          } else if (m.type === "result") {
            if (m.subtype === "success") {
              // A turn that ended on an API error is reported as "success" with is_error set and the error text in result.
              if (m.is_error === true) {
                return { ok: false, sessionId, kind: "error", message: String(m.result ?? "") || "the harness reported an error with no text" };
              }
              const structured = turn.schema === null ? null : m.structured_output ?? null;
              if (turn.schema !== null && structured === null) {
                return { ok: false, sessionId, kind: "error", message: "no structured answer" };
              }
              if (sessionId === null) return noSessionId;
              return { ok: true, sessionId, text: String(m.result ?? ""), structured };
            }
            if (m.subtype === "error_max_turns") {
              return { ok: false, sessionId, kind: "max_turns", message: failureMessage(m) };
            }
            return { ok: false, sessionId, kind: "error", message: failureMessage(m) };
          }
        }
        if (turn.signal.aborted) return { ok: false, sessionId, kind: "cancelled", message: "the turn was cancelled" };
        return { ok: false, sessionId, kind: "error", message: "the harness ended without a result" };
      } catch (e) {
        if (turn.signal.aborted) return { ok: false, sessionId, kind: "cancelled", message: "the turn was cancelled" };
        return { ok: false, sessionId, kind: "error", message: describeError(e) };
      }
    },
  };
}
