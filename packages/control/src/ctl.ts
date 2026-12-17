#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { CONTROL_PORT } from "@ofsc/shared";
import type { Gate, Task, TaskEvent, TaskSource, Visit } from "./records.js";

export interface CtlIO { out(s: string): void; err(s: string): void }

const USAGE = `Usage:
  ofs-ctl submit "<prompt>"
  ofs-ctl status [<id>]
  ofs-ctl logs <id> [-f]
  ofs-ctl answer <id> "<text>"
  ofs-ctl route <id> <stage>
  ofs-ctl retry <id>
  ofs-ctl cancel <id>
  ofs-ctl delete <id>
`;

interface DetailReply {
  task: Task;
  gate: Gate | null;
  visits: Visit[];
}

/** Thrown for anything that ends a command with exit code 1; the message goes to err. */
class Refused extends Error {}

const position = (t: Task): string => (t.cursor ? `${t.cursor.stage} (${t.cursor.phase})` : "-");
const pullRequest = (s: TaskSource): string => `${s.repository}#${s.pullRequest}`;
const oneLine = (s: string): string => s.replace(/\s+/g, " ").trim();

function clock(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toISOString().slice(11, 19);
}

function shortText(e: TaskEvent): string {
  const d = e.data;
  const s = (v: unknown): string => (typeof v === "string" || typeof v === "number" ? String(v) : "");
  switch (e.type) {
    case "task.status": return [s(d["status"]), s(d["reason"])].filter(Boolean).join(" ");
    case "stage.entered":
    case "stage.finished": return `${s(d["stage"])} ${s(d["n"])}`;
    case "transition": return `${s(d["from"])} -> ${s(d["to"])}`;
    case "gate.opened":
    case "gate.answered":
    case "gate.closed": return s(d["name"]) || s(d["gateId"]);
    case "turn.started": return `${s(d["worker"])} ${s(d["purpose"])} ${s(d["stage"])}`;
    case "turn.event": return `${s(d["kind"])} ${oneLine(s(d["text"]).slice(0, 200))}`;
    case "turn.finished": return d["ok"] === true ? "ok" : s(d["kind"]) || "failed";
    default: return JSON.stringify(d).slice(0, 200);
  }
}

const eventLine = (e: TaskEvent): string => `${clock(e.at)} ${e.type.padEnd(15)} ${shortText(e)}\n`;

function detailText(r: DetailReply): string {
  const t = r.task;
  let out = `Task ${t.id}: ${t.status}${t.reason ? ` (${t.reason})` : ""}\n`;
  if (t.source) out += `From: ${t.source.automation}, ${pullRequest(t.source)}\n`;
  out += `Position: ${position(t)}\n`;
  if (r.gate) out += `Open gate "${r.gate.name}": ${r.gate.question}\n${r.gate.context}\n`;
  for (const v of r.visits) out += `Visit: ${v.scopeKey ? `${v.scopeKey}/` : ""}${v.stage} #${v.n} -> ${v.edge ?? "-"}\n`;
  if (t.status === "done" && t.result !== null) out += `Result:\n${t.result}\n`;
  return out;
}

export async function ctl(argv: string[], io: CtlIO, baseUrl = `http://127.0.0.1:${CONTROL_PORT}`): Promise<number> {
  const [command, ...args] = argv;
  const usage = (): number => { io.err(USAGE); return 2; };
  const idOf = (s: string | undefined): number | null => (s !== undefined && /^[1-9][0-9]*$/.test(s) && Number.isSafeInteger(Number(s)) ? Number(s) : null);

  /** Calls the service and returns the parsed JSON reply, or null for an empty one. */
  async function call(method: string, path: string, body?: unknown): Promise<unknown> {
    let res: Response;
    try {
      res = await fetch(baseUrl + path, {
        method,
        ...(body !== undefined ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
      });
    } catch {
      throw new Refused("The control service is not reachable.");
    }
    let text: string;
    try { text = await res.text(); } catch { throw new Refused("The control service is not reachable."); }
    if (res.status === 204 && text === "") return null;
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { throw new Refused(`The control service sent an unexpected reply (status ${res.status}).`); }
    if (!res.ok) {
      const message = (parsed as { error?: { message?: unknown } } | null)?.error?.message;
      throw new Refused(typeof message === "string" ? message : `The control service sent an unexpected reply (status ${res.status}).`);
    }
    return parsed;
  }
  const taskReply = (v: unknown): Task => {
    const t = v as Partial<Task> | null;
    if (!t || typeof t.id !== "number" || typeof t.status !== "string") throw new Refused("The control service sent an unexpected reply.");
    return t as Task;
  };

  async function logs(id: number, follow: boolean): Promise<void> {
    let res: Response;
    try { res = await fetch(`${baseUrl}/tasks/${id}/events?after=0${follow ? "&follow=1" : ""}`); } catch { throw new Refused("The control service is not reachable."); }
    if (!res.ok) {
      await call("GET", `/tasks/${id}`); // surfaces the service's own message
      throw new Refused(`The control service sent an unexpected reply (status ${res.status}).`);
    }
    const decoder = new TextDecoder();
    let buf = "";
    const flush = (final: boolean): void => {
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) { emit(buf.slice(0, nl)); buf = buf.slice(nl + 1); }
      if (final && buf.trim() !== "") { emit(buf); buf = ""; }
    };
    const emit = (line: string): void => {
      if (line.trim() === "") return;
      let e: TaskEvent;
      try { e = JSON.parse(line) as TaskEvent; } catch { throw new Refused("The control service sent an unexpected reply."); }
      io.out(eventLine(e));
    };
    try {
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        buf += decoder.decode(chunk, { stream: true });
        flush(false);
      }
    } catch (e) {
      if (e instanceof Refused) throw e;
      if (!follow) throw new Refused("The control service is not reachable.");
      // a followed stream ends when the service goes away
    }
    flush(true);
  }

  try {
    switch (command) {
      case "submit": {
        if (args.length !== 1) return usage();
        const t = taskReply(await call("POST", "/tasks", { prompt: args[0] }));
        io.out(`Task ${t.id} queued.\n`);
        return 0;
      }
      case "status": {
        if (args.length > 1) return usage();
        if (args.length === 0) {
          const r = (await call("GET", "/tasks")) as { tasks?: Task[] } | null;
          if (!r || !Array.isArray(r.tasks)) throw new Refused("The control service sent an unexpected reply.");
          for (const t of r.tasks) {
            const about = t.source ? `${t.source.automation} ${pullRequest(t.source)}` : oneLine(t.prompt).slice(0, 60);
            io.out(`${t.id} ${t.status} ${position(t)} ${about}\n`);
          }
          return 0;
        }
        const id = idOf(args[0]);
        if (id === null) return usage();
        const r = (await call("GET", `/tasks/${id}`)) as DetailReply | null;
        if (!r || !r.task || !Array.isArray(r.visits)) throw new Refused("The control service sent an unexpected reply.");
        io.out(detailText(r));
        return 0;
      }
      case "logs": {
        const follow = args.includes("-f");
        const rest = args.filter((a) => a !== "-f");
        const id = idOf(rest[0]);
        if (rest.length !== 1 || id === null || args.length - rest.length > 1) return usage();
        await logs(id, follow);
        return 0;
      }
      case "answer":
      case "route": {
        const id = idOf(args[0]);
        if (args.length !== 2 || id === null) return usage();
        const body = command === "answer" ? { text: args[1] } : { stage: args[1] };
        const t = taskReply(await call("POST", `/tasks/${id}/${command}`, body));
        io.out(`Task ${t.id} is ${t.status}.\n`);
        return 0;
      }
      case "retry":
      case "cancel": {
        const id = idOf(args[0]);
        if (args.length !== 1 || id === null) return usage();
        const t = taskReply(await call("POST", `/tasks/${id}/${command}`));
        io.out(`Task ${t.id} is ${t.status}.\n`);
        return 0;
      }
      case "delete": {
        const id = idOf(args[0]);
        if (args.length !== 1 || id === null) return usage();
        await call("DELETE", `/tasks/${id}`);
        io.out(`Task ${id} deleted.\n`);
        return 0;
      }
      default:
        return usage();
    }
  } catch (e) {
    if (e instanceof Refused) { io.err(`${e.message}\n`); return 1; }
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

if (isEntryPoint()) {
  process.exitCode = await ctl(process.argv.slice(2), {
    out: (s) => void process.stdout.write(s),
    err: (s) => void process.stderr.write(s),
  });
}
