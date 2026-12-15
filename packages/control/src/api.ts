import http from "node:http";
import { EngineError } from "./engine/engine.js";
import type { Engine } from "./engine/engine.js";
import type { TaskEvent } from "./records.js";
import type { Store } from "./store/store.js";

const MAX_BODY = 1_000_000;
const STATUS = { not_found: 404, conflict: 409, invalid: 400 } as const;

class HttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}
const invalid = (message: string): HttpError => new HttpError(400, "invalid", message);

/** Reads the request body, refusing one over 1 MB. An empty body reads as "". */
function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooBig = false;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) { tooBig = true; chunks.length = 0; } else if (!tooBig) chunks.push(c);
    });
    req.on("end", () => (tooBig ? reject(invalid("The request body is over 1 MB.")) : resolve(Buffer.concat(chunks).toString("utf8"))));
    req.on("error", reject);
  });
}

async function readObject(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const raw = await readBody(req);
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw invalid("The request body must be a JSON object."); }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw invalid("The request body must be a JSON object.");
  return parsed as Record<string, unknown>;
}

function stringField(body: Record<string, unknown>, name: string): string {
  const v = body[name];
  if (typeof v !== "string") throw invalid(`The field "${name}" must be a string.`);
  return v;
}

function send(res: http.ServerResponse, status: number, body?: unknown): void {
  if (body === undefined) { res.writeHead(status).end(); return; }
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

/** The API has no authentication by design: the caller binds it to loopback inside the control container. */
export function createApi(engine: Engine, store: Store): http.Server {
  /** Stored events after `after`, then new ones for the task until the client goes away. Each seq is sent once. */
  async function streamEvents(taskId: number, after: number, res: http.ServerResponse, follow: boolean): Promise<void> {
    res.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-cache" });
    let last = after;
    let live = false;
    const pending: TaskEvent[] = [];
    const write = (e: TaskEvent): void => {
      if (e.seq <= last) return;
      last = e.seq;
      res.write(JSON.stringify(e) + "\n");
    };
    let unsubscribe = (): void => undefined;
    if (follow) {
      unsubscribe = engine.onEvent((e) => {
        if (e.taskId !== taskId) return;
        if (live) write(e); else pending.push(e);
      });
      res.on("close", unsubscribe);
    }
    try {
      for (const e of await store.listEvents(taskId, after)) write(e);
      for (const e of pending) write(e);
      live = true;
    } catch (e) {
      unsubscribe();
      throw e;
    }
    if (!follow) res.end();
  }

  async function route(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");
    const parts = url.pathname.split("/").filter(Boolean);
    const method = req.method ?? "GET";
    const notFound = (): never => { throw new HttpError(404, "not_found", `There is no route ${method} ${url.pathname}.`); };

    if (parts.length === 1 && parts[0] === "healthz" && method === "GET") return send(res, 200, { ok: true });
    if (parts[0] !== "tasks" || parts.length > 3) return notFound();

    if (parts.length === 1) {
      if (method === "POST") {
        const body = await readObject(req);
        return send(res, 201, await engine.submit(stringField(body, "prompt")));
      }
      if (method === "GET") return send(res, 200, { tasks: await engine.list() });
      return notFound();
    }

    const idText = parts[1]!;
    if (!/^[1-9][0-9]*$/.test(idText) || !Number.isSafeInteger(Number(idText))) throw invalid(`The task id "${idText}" is not a positive whole number.`);
    const id = Number(idText);
    const action = parts[2];

    if (action === undefined) {
      if (method === "GET") return send(res, 200, await engine.detail(id));
      if (method === "DELETE") { await engine.remove(id); return send(res, 204); }
      return notFound();
    }
    if (action === "events" && method === "GET") {
      const afterText = url.searchParams.get("after");
      let after = 0;
      if (afterText !== null) {
        if (!/^[0-9]+$/.test(afterText) || !Number.isSafeInteger(Number(afterText))) throw invalid(`The value of after, "${afterText}", is not a whole number of 0 or more.`);
        after = Number(afterText);
      }
      await engine.detail(id); // an unknown task is a 404 before any streaming
      return streamEvents(id, after, res, url.searchParams.get("follow") === "1");
    }
    if (method !== "POST") return notFound();
    switch (action) {
      case "answer": return send(res, 200, await engine.answer(id, stringField(await readObject(req), "text")));
      case "route": return send(res, 200, await engine.route(id, stringField(await readObject(req), "stage")));
      case "retry": return send(res, 200, await engine.retry(id));
      case "cancel": return send(res, 200, await engine.cancel(id));
      default: return notFound();
    }
  }

  return http.createServer((req, res) => {
    route(req, res).catch((e: unknown) => {
      if (res.headersSent) { res.destroy(); return; }
      if (e instanceof EngineError) return send(res, STATUS[e.code], { error: { code: e.code, message: e.message } });
      if (e instanceof HttpError) return send(res, e.status, { error: { code: e.code, message: e.message } });
      send(res, 500, { error: { code: "internal", message: "The control service hit an internal error." } });
    });
  });
}
