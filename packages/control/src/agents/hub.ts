import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import type { Server } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import { AGENT_PATH, parseAgentMessage } from "@ofsc/shared";
import type { ControlMessage, InitMessage, TurnEvent } from "@ofsc/shared";
import { SetupError } from "./channel.js";
import type { AgentChannel, TurnOutcome, TurnRequest } from "./channel.js";
import type { Run } from "../records.js";
import type { Store } from "../store/store.js";

export interface HubDeps {
  store: Store;
  init: (run: Run) => InitMessage;
  /** How long an aborted turn waits for the agent's own result before giving up. Default 10 seconds. */
  cancelGraceMs?: number;
}

interface PendingTurn {
  onEvent: (e: TurnEvent) => void;
  resolve: (o: TurnOutcome) => void;
}

/** What the hub knows about one agent connection. "Ready" belongs to the connection, not the run. */
interface Conn {
  runId: number;
  ws: WebSocket;
  hello: boolean;
  ready: boolean;
  failure: SetupError | null;
  turns: Map<string, PendingTurn>;
}

interface Waiter {
  runId: number;
  settle: (err: Error | null) => void;
}

const sha256 = (s: string) => createHash("sha256").update(s).digest();
const DISCONNECTED: TurnOutcome = { ok: false, sessionId: null, kind: "disconnected", message: "The agent connection closed." };

function refuse(socket: Duplex): void {
  socket.on("error", () => {});
  socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n", () => socket.destroy());
  // end() flushes before destroying; destroy anyway if the peer never reads.
  setTimeout(() => socket.destroy(), 1000).unref();
}

export class AgentHub implements AgentChannel {
  private readonly conns = new Map<number, Conn>();
  private readonly waiters = new Set<Waiter>();
  /** Why the last attempt to build a run's init failed; kept until an init for that run builds again. */
  private readonly initFailures = new Map<number, SetupError>();
  private readonly wss = new WebSocketServer({ noServer: true });
  private readonly cancelGraceMs: number;
  private server: Server | null = null;

  constructor(private readonly deps: HubDeps) {
    this.cancelGraceMs = deps.cancelGraceMs ?? 10_000;
  }

  /** How many waitReady calls are still pending. */
  get pendingWaiters(): number { return this.waiters.size; }

  listen(port: number, host?: string): Promise<number> {
    const server = createServer((_req, res) => { res.statusCode = 404; res.end(); });
    server.on("upgrade", (req, socket, head) => {
      socket.on("error", () => {});
      this.authenticate(req.url, req.headers.authorization).then((run) => {
        if (!run || socket.destroyed) return refuse(socket);
        this.wss.handleUpgrade(req, socket, head, (ws) => this.attach(run, ws));
      }, () => refuse(socket));
    });
    this.server = server;
    return new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => {
        const addr = server.address();
        resolve(typeof addr === "object" && addr ? addr.port : port);
      });
    });
  }

  async close(): Promise<void> {
    for (const w of [...this.waiters]) w.settle(new SetupError("connect", "The agent hub is closing."));
    for (const conn of [...this.conns.values()]) {
      this.drop(conn);
      conn.ws.terminate();
    }
    for (const ws of this.wss.clients) ws.terminate();
    const server = this.server;
    this.server = null;
    if (!server) return;
    await new Promise<void>((res) => { server.close(() => res()); server.closeAllConnections(); });
  }

  waitReady(run: Run, timeoutMs: number, signal?: AbortSignal): Promise<void> {
    const conn = this.conns.get(run.id);
    if (conn?.ready) return Promise.resolve();
    if (conn?.failure) return Promise.reject(conn.failure);
    const initFailure = this.initFailures.get(run.id);
    if (initFailure) return Promise.reject(initFailure);
    if (signal?.aborted) return Promise.reject(new Error("Waiting for the agent was aborted."));
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => waiter.settle(new SetupError("connect", `No agent reported ready within ${timeoutMs} ms.`)), timeoutMs);
      const onAbort = () => waiter.settle(new Error("Waiting for the agent was aborted."));
      const waiter: Waiter = {
        runId: run.id,
        settle: (err) => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          this.waiters.delete(waiter);
          if (err) reject(err); else resolve();
        },
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.waiters.add(waiter);
    });
  }

  turn(run: Run, req: TurnRequest, onEvent: (e: TurnEvent) => void, signal: AbortSignal): Promise<TurnOutcome> {
    const conn = this.conns.get(run.id);
    if (!conn?.ready) return Promise.resolve(DISCONNECTED);
    if (signal.aborted) return Promise.resolve({ ok: false, sessionId: null, kind: "cancelled", message: "The turn was cancelled before it was sent." });
    const turnId = randomUUID();
    return new Promise<TurnOutcome>((resolve) => {
      let graceTimer: NodeJS.Timeout | undefined;
      const finish = (o: TurnOutcome) => {
        clearTimeout(graceTimer);
        signal.removeEventListener("abort", onAbort);
        conn.turns.delete(turnId);
        resolve(o);
      };
      const onAbort = () => {
        this.send(conn, { type: "cancel", turnId });
        graceTimer = setTimeout(
          () => finish({ ok: false, sessionId: null, kind: "cancelled", message: "The agent did not answer the cancel in time." }),
          this.cancelGraceMs);
      };
      conn.turns.set(turnId, { onEvent, resolve: finish });
      signal.addEventListener("abort", onAbort, { once: true });
      this.send(conn, { type: "turn", turnId, prompt: req.prompt, sessionId: req.sessionId, schema: req.schema, maxTurns: req.maxTurns });
    });
  }

  /** The run for a valid upgrade request, otherwise null. Hashing both tokens gives timingSafeEqual equal-length inputs. */
  private async authenticate(url: string | undefined, authorization: string | undefined): Promise<Run | null> {
    let path: string;
    try { path = new URL(url ?? "", "http://hub").pathname; } catch { return null; }
    if (path !== AGENT_PATH) return null;
    const m = /^Bearer (.+)$/.exec(authorization ?? "");
    if (!m) return null;
    const token = m[1]!;
    const run = await this.deps.store.runByToken(token);
    if (!run) return null;
    return timingSafeEqual(sha256(token), sha256(run.token)) ? run : null;
  }

  private attach(run: Run, ws: WebSocket): void {
    const old = this.conns.get(run.id);
    const conn: Conn = { runId: run.id, ws, hello: false, ready: false, failure: null, turns: new Map() };
    this.conns.set(run.id, conn);
    if (old) {
      this.drop(old);
      old.ws.close(4000, "replaced");
      setTimeout(() => old.ws.terminate(), 1000).unref();
    }
    ws.on("message", (data) => this.onMessage(conn, run, String(data)));
    ws.on("close", () => this.drop(conn));
    ws.on("error", () => this.drop(conn));
  }

  /** Forgets a connection and resolves its turns as disconnected. Safe to repeat. */
  private drop(conn: Conn): void {
    if (this.conns.get(conn.runId) === conn) this.conns.delete(conn.runId);
    conn.ready = false;
    for (const t of [...conn.turns.values()]) t.resolve(DISCONNECTED);
  }

  private send(conn: Conn, msg: ControlMessage): void {
    if (conn.ws.readyState === WebSocket.OPEN) conn.ws.send(JSON.stringify(msg));
  }

  private onMessage(conn: Conn, run: Run, raw: string): void {
    const msg = parseAgentMessage(raw);
    if (!conn.hello) {
      // The first message must be a valid hello; anything else, including an unsupported protocol, ends the connection.
      if (msg?.type !== "hello") { conn.ws.close(4001, "expected hello"); return; }
      conn.hello = true;
      let init: InitMessage;
      try { init = this.deps.init(run); }
      catch (e) {
        const failure = new SetupError("skills", (e as Error).message);
        this.initFailures.set(run.id, failure);
        this.settleWaiters(run.id, failure);
        conn.ws.close(1011, "cannot build init");
        return;
      }
      this.initFailures.delete(run.id);
      this.send(conn, init);
      return;
    }
    if (!msg) return;
    switch (msg.type) {
      case "ready":
        conn.ready = true;
        this.settleWaiters(conn.runId, null);
        return;
      case "setup_failed":
        conn.ready = false;
        conn.failure = new SetupError(msg.step, msg.message);
        this.settleWaiters(conn.runId, conn.failure);
        return;
      case "event":
        conn.turns.get(msg.turnId)?.onEvent(msg.event);
        return;
      case "result": {
        const t = conn.turns.get(msg.turnId);
        if (!t) return;
        t.resolve(msg.ok
          ? { ok: true, sessionId: msg.sessionId, text: msg.text, structured: msg.structured }
          : { ok: false, sessionId: msg.sessionId, kind: msg.kind, message: msg.message });
        return;
      }
      default:
        return;   // a repeated hello
    }
  }

  private settleWaiters(runId: number, err: Error | null): void {
    for (const w of [...this.waiters]) if (w.runId === runId) w.settle(err);
  }
}
