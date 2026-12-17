import { WebSocket } from "ws";
import {
  AGENT_MESSAGE_MAX_BYTES, AGENT_PATH, AGENT_PROTOCOL, EVENT_TEXT_LIMIT, RESULT_TEXT_LIMIT, parseControlMessage,
} from "@ofsc/shared";
import type { AgentMessage, InitMessage, SetupStep, TurnEvent, TurnMessage } from "@ofsc/shared";
import { createHarness } from "./harness/harness.js";
import type { Harness, HarnessContext, HarnessResult } from "./harness/harness.js";
import {
  SetupFailure, cloneRepositories, gitEnv, harnessCwd, installSkills, pathsFor, redactor, runSetupCommands,
} from "./setup.js";

export interface AgentClientOptions {
  url: string;                                            // "ws://control:7879"; AGENT_PATH is appended
  token: string;
  prepare: (init: InitMessage) => Promise<Harness>;       // may throw SetupFailure
  retryMs?: number;                                       // default 2000
  log?: (line: string) => void;
  /** Called once when the control service ends the loop for good (close code 4000 or 4001). */
  onFatal?: (reason: string) => void;
}

/** Close codes after which reconnecting is pointless: replaced by a newer connection, or protocol refused. */
const FATAL_CLOSE_CODES = new Set([4000, 4001]);

/** The harness has already redacted the event's text (HarnessContext.redact), so this cut cannot split a secret value. */
const clipEvent = (e: TurnEvent): TurnEvent => (e.text.length <= EVENT_TEXT_LIMIT ? e : { ...e, text: e.text.slice(0, EVENT_TEXT_LIMIT) });

/** The first `keep` characters of text, the last of them replaced by a note that gives the full length. */
function cut(text: string, keep: number, full: number): string {
  const note = `\n\n[The answer was cut here: it was ${full} characters long and the limit is ${RESULT_TEXT_LIMIT}.]`;
  return text.slice(0, Math.max(0, keep - note.length)) + note;
}

const bytesOf = (m: AgentMessage): number => Buffer.byteLength(JSON.stringify(m));

/**
 * The result message for a turn, small enough for the control service to accept: a larger message would close the
 * connection, and the turn would be run again only to end the same way.
 */
export function resultMessage(turnId: string, result: HarnessResult): AgentMessage {
  if (!result.ok) return { type: "result", turnId, ...result, message: result.message.slice(0, RESULT_TEXT_LIMIT) };
  const full = result.text.length;
  let keep = Math.min(full, RESULT_TEXT_LIMIT);
  let msg: AgentMessage = { type: "result", turnId, ...result, text: keep < full ? cut(result.text, keep, full) : result.text };
  // Characters can take up to six bytes each in JSON, so a text within the character limit can still be too many bytes.
  while (bytesOf(msg) > AGENT_MESSAGE_MAX_BYTES && keep > 1000) {
    keep = Math.floor(keep / 2);
    msg = { type: "result", turnId, ...result, text: cut(result.text, keep, full) };
  }
  if (bytesOf(msg) <= AGENT_MESSAGE_MAX_BYTES) return msg;
  return {
    type: "result", turnId, ok: false, sessionId: result.sessionId, kind: "error",
    message: `the structured answer was too large to send: the whole result may take at most ${AGENT_MESSAGE_MAX_BYTES} bytes`,
  };
}

type Outcome = { ok: true; harness: Harness } | { ok: false; step: SetupStep; message: string };

interface Conn {
  ws: WebSocket;
  /** True once this connection has sent init and is owed ready or setup_failed. */
  initSeen: boolean;
}

interface RunningTurn { turnId: string; conn: Conn; abort: AbortController }

export class AgentClient {
  private readonly retryMs: number;
  private readonly log: (line: string) => void;
  private conn: Conn | null = null;
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private started = false;
  private outcome: Outcome | null = null;
  private preparing = false;
  private running: RunningTurn | null = null;

  constructor(private readonly o: AgentClientOptions) {
    this.retryMs = o.retryMs ?? 2000;
    this.log = o.log ?? (() => {});
  }

  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    this.connect();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    this.running?.abort.abort();
    const conn = this.conn;
    if (!conn) return;
    const ws = conn.ws;
    if (ws.readyState === WebSocket.CLOSED) return;
    await new Promise<void>((resolve) => {
      ws.once("close", () => resolve());
      if (ws.readyState === WebSocket.CONNECTING) ws.terminate();
      else if (ws.readyState === WebSocket.OPEN) {
        ws.close(1000, "stopping");
        setTimeout(() => ws.terminate(), 1000).unref();
      }
    });
  }

  private connect(): void {
    if (this.stopped) return;
    const base = this.o.url.replace(/\/+$/, "");
    const ws = new WebSocket(base + AGENT_PATH, { headers: { Authorization: `Bearer ${this.o.token}` } });
    const conn: Conn = { ws, initSeen: false };
    this.conn = conn;
    ws.on("open", () => {
      this.log("connected to the control service");
      this.send(conn, { type: "hello", protocol: AGENT_PROTOCOL });
    });
    ws.on("message", (data) => this.onMessage(conn, String(data)));
    ws.on("error", (e) => this.log(`connection error: ${e.message}`));
    ws.on("close", (code) => this.onClose(conn, code));
  }

  private onClose(conn: Conn, code: number): void {
    if (this.conn === conn) this.conn = null;
    if (this.running?.conn === conn) this.running.abort.abort();
    if (this.stopped) return;
    if (FATAL_CLOSE_CODES.has(code)) {
      this.stopped = true;
      const reason = code === 4000
        ? "replaced by a newer connection for this run (close code 4000)"
        : "the control service refused the protocol (close code 4001)";
      this.log(`stopping: ${reason}`);
      this.o.onFatal?.(reason);
      return;
    }
    this.log(`connection closed (code ${code}); retrying in ${this.retryMs} ms`);
    this.timer = setTimeout(() => { this.timer = null; this.connect(); }, this.retryMs);
  }

  private send(conn: Conn, msg: AgentMessage): void {
    if (conn.ws.readyState === WebSocket.OPEN) conn.ws.send(JSON.stringify(msg));
  }

  private onMessage(conn: Conn, raw: string): void {
    const msg = parseControlMessage(raw);
    if (!msg) return;
    switch (msg.type) {
      case "init": return this.onInit(conn, msg);
      case "turn": return this.onTurn(conn, msg);
      case "cancel":
        if (this.running?.turnId === msg.turnId) this.running.abort.abort();
        return;
    }
  }

  private onInit(conn: Conn, init: InitMessage): void {
    conn.initSeen = true;
    if (this.outcome) return this.reportOutcome(conn);
    if (this.preparing) return;   // the outcome goes to whichever connection is current when it arrives
    this.preparing = true;
    this.log("preparing the workspace");
    void this.o.prepare(init).then(
      (harness): Outcome => ({ ok: true, harness }),
      (e: unknown): Outcome => ({
        ok: false,
        step: e instanceof SetupFailure ? e.step : "setup",
        message: e instanceof Error ? e.message : String(e),
      }),
    ).then((outcome) => {
      this.preparing = false;
      this.outcome = outcome;
      this.log(outcome.ok ? "workspace ready" : `set-up failed at step ${outcome.step}`);
      if (this.conn?.initSeen) this.reportOutcome(this.conn);
    });
  }

  private reportOutcome(conn: Conn): void {
    const o = this.outcome;
    if (!o) return;
    this.send(conn, o.ok ? { type: "ready" } : { type: "setup_failed", step: o.step, message: o.message });
  }

  private onTurn(conn: Conn, turn: TurnMessage): void {
    const fail = (message: string) =>
      this.send(conn, { type: "result", turnId: turn.turnId, ok: false, sessionId: null, kind: "error", message });
    if (this.running) return fail("A turn is already running.");
    if (!this.outcome?.ok) return fail("The agent is not ready.");
    const running: RunningTurn = { turnId: turn.turnId, conn, abort: new AbortController() };
    this.running = running;
    const harness = this.outcome.harness;
    void (async () => {
      let result: HarnessResult;
      try {
        result = await harness.runTurn(
          { prompt: turn.prompt, sessionId: turn.sessionId, schema: turn.schema, maxTurns: turn.maxTurns, signal: running.abort.signal },
          (event) => { if (this.conn === conn) this.send(conn, { type: "event", turnId: turn.turnId, event: clipEvent(event) }); },
        );
      } catch (e) {
        result = { ok: false, sessionId: null, kind: "error", message: e instanceof Error ? e.message : String(e) };
      }
      this.running = null;
      // The hub has already resolved a turn on a dead connection as disconnected; drop the result.
      if (this.conn === conn) this.send(conn, resultMessage(turn.turnId, result));
    })();
  }
}

/** The pieces prepareFromEnv uses; tests replace them to observe the environment without cloning. */
export interface PrepareDeps {
  cloneRepositories: typeof cloneRepositories;
  runSetupCommands: typeof runSetupCommands;
  installSkills: typeof installSkills;
  createHarness: (ctx: HarnessContext) => Harness;
}

export function prepareFromEnv(
  env: Record<string, string | undefined>,
  deps: Partial<PrepareDeps> = {},
): (init: InitMessage) => Promise<Harness> {
  const d: PrepareDeps = { cloneRepositories, runSetupCommands, installSkills, createHarness, ...deps };
  return async (init) => {
    const modelBaseUrl = env.OFS_MODEL_BASE_URL;
    const modelApiKey = env.OFS_MODEL_API_KEY;
    if (!modelBaseUrl) throw new SetupFailure("harness", "OFS_MODEL_BASE_URL is not set");
    if (!modelApiKey) throw new SetupFailure("harness", "OFS_MODEL_API_KEY is not set");
    const paths = pathsFor();
    // The worker's model has no business holding the run token.
    const inherited: Record<string, string> = {};
    for (const [k, v] of Object.entries(env)) {
      if (v !== undefined && k !== "OFS_RUN_TOKEN" && k !== "OFS_CONTROL_URL") inherited[k] = v;
    }
    const startEnv = { ...inherited, ...gitEnv(init.worker, env.GITHUB_TOKEN) };
    await d.cloneRepositories(init.repositories, paths, startEnv, init.secretNames);
    const baseEnv = await d.runSetupCommands(init.setupCommands, paths, startEnv, init.secretNames);
    const pluginDir = d.installSkills(init.skills, paths);
    const defined: Record<string, string> = {};
    for (const [k, v] of Object.entries(env)) if (v !== undefined) defined[k] = v;
    return d.createHarness({
      config: init.harness, cwd: harnessCwd(init.repositories, paths), configDir: paths.configDir,
      pluginDir, baseEnv, modelBaseUrl, modelApiKey, redact: redactor(defined, init.secretNames),
    });
  };
}
