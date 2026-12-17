import { afterEach, describe, expect, test } from "vitest";
import { ctl } from "../src/ctl.js";
import type { TaskSource } from "../src/records.js";
import { apiEnv, GATED } from "./api-env.js";

let closers: (() => Promise<void>)[] = [];
afterEach(async () => { for (const c of closers) await c(); closers = []; });

async function env(blueprint?: Parameters<typeof apiEnv>[0]) {
  const e = await apiEnv(blueprint);
  closers.push(e.close);
  const run = async (...argv: string[]) => {
    let out = "";
    let err = "";
    const code = await ctl(argv, { out: (s) => { out += s; }, err: (s) => { err += s; } }, e.baseUrl);
    return { code, out, err };
  };
  return { ...e, run };
}

describe("ofs-ctl", () => {
  test("submit prints the id", async () => {
    const e = await env();
    const r = await e.run("submit", "do it");
    expect(r).toMatchObject({ code: 0, out: "Task 1 queued.\n", err: "" });
  });

  test("status lists one line per task", async () => {
    const e = await env();
    await e.engine.submit("a".repeat(80));
    await e.engine.idle();
    const r = await e.run("status");
    expect(r.code).toBe(0);
    expect(r.out.trim().split("\n")).toHaveLength(1);
    expect(r.out).toContain("1");
    expect(r.out).toContain("done");
    expect(r.out).toContain("a".repeat(60));
    expect(r.out).not.toContain("a".repeat(61));
  });

  test("status shows the position of a waiting task", async () => {
    const e = await env(GATED);
    await e.engine.submit("x");
    await e.engine.idle();
    const r = await e.run("status");
    expect(r.out).toContain("waiting");
    expect(r.out).toContain("a (awaiting)");
  });

  test("status <id> shows status, visits and the result when done", async () => {
    const e = await env();
    const { id } = await e.engine.submit("x");
    await e.engine.idle();
    const r = await e.run("status", String(id));
    expect(r.code).toBe(0);
    expect(r.out).toContain("done");
    expect(r.out).toMatch(/a\b.*1.*end/);
    expect(r.out).toContain("output of a");
  });

  test("status shows where a task for a pull request came from, in place of its prompt", async () => {
    const e = await env();
    const source: TaskSource = { automation: "pr-feedback", repository: "o/n", pullRequest: 7, items: [], released: false, reported: null };
    const { id } = await e.engine.submitFor({ prompt: "the long prompt", stage: "a", source, blocked: "wait" });
    const list = await e.run("status");
    expect(list.out).toBe(`${id} blocked - pr-feedback o/n#7\n`);
    const detail = await e.run("status", String(id));
    expect(detail.out.split("\n").slice(0, 3)).toEqual([`Task ${id}: blocked (wait)`, "From: pr-feedback, o/n#7", "Position: -"]);
  });

  test("status <id> of a submitted task has no From line", async () => {
    const e = await env();
    const { id } = await e.engine.submit("x");
    await e.engine.idle();
    expect((await e.run("status", String(id))).out).not.toContain("From:");
  });

  test("status <id> shows an open gate's question", async () => {
    const e = await env(GATED);
    const { id } = await e.engine.submit("x");
    await e.engine.idle();
    const r = await e.run("status", String(id));
    expect(r.out).toContain("waiting");
    expect(r.out).toContain("Is it good?");
    expect(r.out).toContain("output of a");
  });

  test("logs prints one line per event", async () => {
    const e = await env();
    const { id } = await e.engine.submit("x");
    await e.engine.idle();
    const events = await e.store.listEvents(id, 0);
    const r = await e.run("logs", String(id));
    expect(r.code).toBe(0);
    const lines = r.out.trim().split("\n");
    expect(lines).toHaveLength(events.length);
    expect(lines[0]).toMatch(/^\d\d:\d\d:\d\d +task\.submitted/);
    expect(r.out).toMatch(/task\.status +running/);
    expect(r.out).toMatch(/transition +a -> end/);
    expect(r.out).toMatch(/stage\.entered +a 1/);
    expect(r.out).toMatch(/turn\.started .*foreman.*stage/);
    expect(r.out).toMatch(/turn\.finished +ok/);
  });

  test("logs -f follows until the stream ends", async () => {
    const e = await env();
    const { id } = await e.engine.submit("x");
    await e.engine.idle();
    let out = "";
    const done = ctl(["logs", String(id), "-f"], { out: (s) => { out += s; }, err: () => undefined }, e.baseUrl);
    await new Promise((r) => setTimeout(r, 100));
    await e.store.appendEvent(id, "custom", { hello: "world" });
    await new Promise((r) => setTimeout(r, 100));
    expect(out).toContain('{"hello":"world"}');
    e.server.closeAllConnections();
    expect(await done).toBe(0);
  });

  test("answer, route, retry, cancel and delete", async () => {
    const e = await env(GATED);
    const { id } = await e.engine.submit("x");
    await e.engine.idle();
    expect(await e.run("answer", String(id), "ship it")).toMatchObject({ code: 0, out: `Task ${id} is queued.\n` });
    await e.engine.idle();
    expect((await e.store.getTask(id))!.status).toBe("done");
    expect((await e.run("retry", String(id))).code).toBe(1);
    expect((await e.run("delete", String(id))).out).toBe(`Task ${id} deleted.\n`);

    const second = await e.engine.submit("y");
    await e.engine.idle();
    expect((await e.run("route", String(second.id), "a")).out).toBe(`Task ${second.id} is queued.\n`);
    await e.engine.idle();
    const third = await e.engine.submit("z");
    await e.engine.idle();
    expect((await e.run("cancel", String(third.id))).out).toBe(`Task ${third.id} is cancelled.\n`);
  });

  test("retry of a failed task", async () => {
    const e = await env();
    e.channel.on("stage", "a", { fail: "error", message: "boom" }, { fail: "error", message: "boom" });
    const { id } = await e.engine.submit("x");
    await e.engine.idle();
    expect((await e.store.getTask(id))!.status).toBe("failed");
    expect((await e.run("retry", String(id))).out).toBe(`Task ${id} is queued.\n`);
  });

  test("a refused command prints the service's message and returns 1", async () => {
    const e = await env();
    const r = await e.run("retry", "7");
    expect(r).toEqual({ code: 1, out: "", err: "There is no task 7.\n" });
    expect((await e.run("submit", "  ")).code).toBe(1);
  });

  test.each([[], ["submit"], ["answer", "1"], ["route", "1"], ["nope"], ["status", "abc"], ["status", "0"], ["logs"], ["submit", "a", "b"]])(
    "%j is wrong usage and returns 2",
    async (...argv) => {
      const e = await env();
      const r = await e.run(...argv);
      expect(r.code).toBe(2);
      expect(r.err).toContain("Usage");
    },
  );

  test("an unreachable service returns 1 with a plain message", async () => {
    const e = await env();
    await e.close();
    closers = [];
    const r = await e.run("status");
    expect(r).toEqual({ code: 1, out: "", err: "The control service is not reachable.\n" });
  });

  test("a reply that is not JSON returns 1 with a plain message", async () => {
    const http = await import("node:http");
    const server = http.createServer((_q, res) => { res.statusCode = 200; res.end("<html>"); });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    closers.push(() => new Promise<void>((r) => server.close(() => r())));
    const addr = server.address() as { port: number };
    let err = "";
    const code = await ctl(["status"], { out: () => undefined, err: (s) => { err += s; } }, `http://127.0.0.1:${addr.port}`);
    expect(code).toBe(1);
    expect(err).toContain("unexpected reply");
  });

  test("a connection that resets mid-body returns 1 with a plain message", async () => {
    const http = await import("node:http");
    const server = http.createServer((_q, res) => {
      res.writeHead(200, { "content-type": "application/json", "content-length": "100" });
      res.write("{");
      setTimeout(() => res.destroy(), 20);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    closers.push(() => { server.closeAllConnections(); return new Promise<void>((r) => server.close(() => r())); });
    const addr = server.address() as { port: number };
    let err = "";
    const code = await ctl(["status"], { out: () => undefined, err: (s) => { err += s; } }, `http://127.0.0.1:${addr.port}`);
    expect({ code, err }).toEqual({ code: 1, err: "The control service is not reachable.\n" });
  });
});
