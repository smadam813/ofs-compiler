import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "vitest";
import type { ComposeTarget, ResolvedRunner } from "@ofsc/shared";
import { DockerError, DockerSandboxDriver } from "../src/sandbox/docker.js";

const runner: ResolvedRunner = { name: "r", os: "linux", image: "img", setupCommands: [], computerUse: false };
const target: ComposeTarget = { target: "compose", project: "ofs-x", network: "ofs-x-net", controlUrl: "ws://control:7879", runnerImages: { r: "img:1" } };

interface Seen { method: string; url: string; body: any }

/** A fake Docker engine on a Unix socket, with containers and volumes in memory. */
class FakeEngine {
  seen: Seen[] = [];
  containers = new Map<string, { running: boolean; labels?: Record<string, string> }>();
  volumes = new Map<string, Record<string, string> | undefined>();
  fail: { match: RegExp; status: number; message: string } | null = null;
  raceOnCreate = false;
  private server: http.Server;
  private dir = fs.mkdtempSync(path.join(os.tmpdir(), "ofd-"));
  socket = path.join(this.dir, "d.sock");

  constructor() {
    this.server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString();
        const url = req.url ?? "";
        this.seen.push({ method: req.method ?? "", url, body: raw ? JSON.parse(raw) : undefined });
        const [status, payload] = this.handle(req.method ?? "", url, raw ? JSON.parse(raw) : undefined);
        res.writeHead(status, payload === undefined ? {} : { "content-type": "application/json" });
        res.end(payload === undefined ? "" : JSON.stringify(payload));
      });
    });
  }
  listen(): Promise<void> { return new Promise((r) => this.server.listen(this.socket, r)); }
  async close(): Promise<void> {
    await new Promise((r) => this.server.close(r));
    fs.rmSync(this.dir, { recursive: true, force: true });
  }
  calls(): string[] { return this.seen.map((s) => `${s.method} ${s.url}`); }

  private handle(method: string, url: string, body: any): [number, unknown?] {
    if (this.fail?.match.test(`${method} ${url}`)) return [this.fail.status, { message: this.fail.message }];
    const u = new URL(url, "http://x");
    const parts = u.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    if (parts[0] === "volumes") {
      if (method === "POST" && parts[1] === "create") {
        if (!this.volumes.has(body.Name)) this.volumes.set(body.Name, body.Labels);
        return [201, { Name: body.Name }];
      }
      if (method === "GET") return this.volumes.has(parts[1]!) ? [200, { Name: parts[1], Labels: this.volumes.get(parts[1]!) ?? null }] : [404, { message: "no such volume" }];
      if (method === "DELETE") return this.volumes.delete(parts[1]!) ? [204] : [404, { message: "no such volume" }];
    }
    if (parts[0] === "containers") {
      if (method === "POST" && parts[1] === "create") {
        const name = u.searchParams.get("name")!;
        if (this.containers.has(name) || this.raceOnCreate) {
          this.containers.set(name, { running: false });
          this.raceOnCreate = false;
          return [409, { message: "name in use" }];
        }
        this.containers.set(name, { running: false, labels: body.Labels });
        return [201, { Id: "abc" }];
      }
      const c = this.containers.get(parts[1]!);
      if (!c) return [404, { message: "no such container" }];
      if (method === "GET" && parts[2] === "json") return [200, { State: { Running: c.running }, Config: { Labels: c.labels ?? null } }];
      if (method === "POST" && parts[2] === "start") { c.running = true; return [204]; }
      if (method === "POST" && parts[2] === "stop") { if (!c.running) return [304]; c.running = false; return [204]; }
      if (method === "DELETE") { this.containers.delete(parts[1]!); return [204]; }
    }
    return [500, { message: `unhandled ${method} ${url}` }];
  }
}

let engine: FakeEngine;
beforeEach(async () => { engine = new FakeEngine(); await engine.listen(); });
afterEach(async () => { await engine.close(); });

const driver = (t: ComposeTarget = target, opts?: { command?: string[] }) => new DockerSandboxDriver(t, engine.socket, opts);
const spec = { name: "t1-r1", owner: "own-1", runner, env: { A: "1", SECRET: "hunter2" } };

describe("DockerSandboxDriver", () => {
  test("ensure with nothing present creates the volume, creates the container, and starts it, in that order", async () => {
    await driver().ensure(spec);
    expect(engine.calls()).toEqual([
      "GET /containers/ofs-x-t1-r1/json",
      "GET /volumes/ofs-x-t1-r1",
      "POST /volumes/create",
      "POST /containers/create?name=ofs-x-t1-r1",
      "POST /containers/ofs-x-t1-r1/start",
    ]);
    expect(engine.volumes.has("ofs-x-t1-r1")).toBe(true);
    expect(engine.containers.get("ofs-x-t1-r1")?.running).toBe(true);
  });

  test("the create body has the image for the runner, the env, the volume at /ofs/run, the network, the host gateway, and the cpu and memory limits", async () => {
    await driver(target, { command: ["sleep", "5"] }).ensure({ ...spec, runner: { ...runner, vcpus: 2, memoryGb: 4 } });
    const create = engine.seen.find((s) => s.url.startsWith("/containers/create"))!;
    expect(create.body).toEqual({
      Image: "img:1",
      Env: ["A=1", "SECRET=hunter2"],
      Cmd: ["sleep", "5"],
      Labels: { "ofs.project": "ofs-x", "ofs.spec": expect.stringMatching(/^[0-9a-f]{64}$/) },
      HostConfig: {
        Binds: ["ofs-x-t1-r1:/ofs/run"], NetworkMode: "ofs-x-net", ExtraHosts: ["host.docker.internal:host-gateway"],
        Init: true, NanoCpus: 2e9, Memory: 4 * 2 ** 30,
      },
    });
    expect(engine.seen.find((s) => s.url === "/volumes/create")!.body).toEqual({ Name: "ofs-x-t1-r1", Labels: { "ofs.project": "ofs-x", "ofs.owner": "own-1" } });
  });

  test("the create body has no limits or command when none are set", async () => {
    await driver().ensure(spec);
    const body = engine.seen.find((s) => s.url.startsWith("/containers/create"))!.body;
    expect(body).not.toHaveProperty("Cmd");
    expect(body.HostConfig).not.toHaveProperty("NanoCpus");
    expect(body.HostConfig).not.toHaveProperty("Memory");
  });

  const recreated = [
    "GET /containers/ofs-x-t1-r1/json",
    "DELETE /containers/ofs-x-t1-r1?force=true",
    "GET /volumes/ofs-x-t1-r1",
    "POST /containers/create?name=ofs-x-t1-r1",
    "POST /containers/ofs-x-t1-r1/start",
  ];

  test("ensure does nothing for a running container made from the same spec", async () => {
    const d = driver();
    await d.ensure(spec);
    engine.seen = [];
    await d.ensure({ ...spec, env: { SECRET: "hunter2", A: "1" } });
    expect(engine.calls()).toEqual(["GET /containers/ofs-x-t1-r1/json"]);
  });

  test("a volume of that name left by another run, or with no owner, is deleted and made afresh; its container goes first", async () => {
    // After the database is reset, task and run numbers start again, so an old volume can carry a new run's name.
    for (const labels of [{ "ofs.project": "ofs-x", "ofs.owner": "someone-else" }, { "ofs.project": "ofs-x" }, undefined]) {
      engine.volumes.set("ofs-x-t1-r1", labels);
      engine.containers.set("ofs-x-t1-r1", { running: true, labels: { "ofs.spec": "old" } });
      engine.seen = [];
      await driver().ensure(spec);
      expect(engine.calls()).toEqual([
        "GET /containers/ofs-x-t1-r1/json",
        "DELETE /containers/ofs-x-t1-r1?force=true",
        "GET /volumes/ofs-x-t1-r1",
        "DELETE /volumes/ofs-x-t1-r1",
        "POST /volumes/create",
        "POST /containers/create?name=ofs-x-t1-r1",
        "POST /containers/ofs-x-t1-r1/start",
      ]);
      expect(engine.volumes.get("ofs-x-t1-r1")).toEqual({ "ofs.project": "ofs-x", "ofs.owner": "own-1" });
      engine.containers.clear();
    }
  });

  test("a running container made for another owner is replaced even when everything else is the same", async () => {
    const d = driver();
    await d.ensure(spec);
    engine.seen = [];
    await d.ensure({ ...spec, owner: "own-2" });
    expect(engine.calls()).toContain("DELETE /containers/ofs-x-t1-r1?force=true");
    expect(engine.calls()).toContain("DELETE /volumes/ofs-x-t1-r1");
    expect(engine.volumes.get("ofs-x-t1-r1")).toMatchObject({ "ofs.owner": "own-2" });
  });

  test("ensure removes a stopped container and creates and starts a fresh one on the same volume", async () => {
    const d = driver();
    await d.ensure(spec);
    await d.stop("t1-r1");
    engine.seen = [];
    await d.ensure(spec);
    expect(engine.calls()).toEqual(recreated);
    expect(engine.containers.get("ofs-x-t1-r1")?.running).toBe(true);
    expect([...engine.volumes.keys()]).toEqual(["ofs-x-t1-r1"]);
  });

  test("ensure recreates a running container whose env changed, and the new one carries the new env", async () => {
    const d = driver();
    await d.ensure(spec);
    engine.seen = [];
    await d.ensure({ ...spec, env: { A: "2", SECRET: "hunter2" } });
    expect(engine.calls()).toEqual(recreated);
    expect(engine.seen.find((s) => s.url.startsWith("/containers/create"))!.body.Env).toEqual(["A=2", "SECRET=hunter2"]);
    expect(engine.containers.get("ofs-x-t1-r1")?.running).toBe(true);
  });

  test("ensure recreates a running container whose image or network changed, or that has no spec label", async () => {
    await driver().ensure(spec);
    engine.seen = [];
    await driver({ ...target, runnerImages: { r: "img:2" } }).ensure(spec);
    expect(engine.calls()).toEqual(recreated);
    engine.seen = [];
    await driver({ ...target, network: "other-net" }).ensure(spec);
    expect(engine.calls()).toEqual(recreated);
    engine.seen = [];
    engine.containers.set("ofs-x-t1-r1", { running: true });
    await driver().ensure(spec);
    expect(engine.calls()).toEqual(recreated);
  });

  test("ensure after destroy creates a new container on the same volume", async () => {
    const d = driver();
    await d.ensure(spec);
    await d.destroy("t1-r1");
    expect(engine.containers.size).toBe(0);
    expect(engine.volumes.has("ofs-x-t1-r1")).toBe(true);
    await d.ensure(spec);
    expect(engine.containers.get("ofs-x-t1-r1")?.running).toBe(true);
    expect(engine.volumes.size).toBe(1);
  });

  test("a create that loses a race with another attempt removes the container it lost to and creates its own", async () => {
    engine.raceOnCreate = true;
    await driver().ensure(spec);
    expect(engine.calls().slice(-4)).toEqual([
      "POST /containers/create?name=ofs-x-t1-r1",
      "DELETE /containers/ofs-x-t1-r1?force=true",
      "POST /containers/create?name=ofs-x-t1-r1",
      "POST /containers/ofs-x-t1-r1/start",
    ]);
    expect(engine.containers.get("ofs-x-t1-r1")?.running).toBe(true);
    expect(engine.containers.get("ofs-x-t1-r1")?.labels?.["ofs.spec"]).toMatch(/^[0-9a-f]{64}$/);
  });

  test("stop, destroy and deleteVolume succeed when the thing is already gone", async () => {
    const d = driver();
    await d.stop("t1-r1");
    await d.destroy("t1-r1");
    await d.deleteVolume("t1-r1");
    expect(engine.calls()).toEqual([
      "POST /containers/ofs-x-t1-r1/stop?t=10",
      "DELETE /containers/ofs-x-t1-r1?force=true",
      "DELETE /volumes/ofs-x-t1-r1",
    ]);
  });

  test("stop of a stopped container (304) is fine, and stop and deleteVolume act on what exists", async () => {
    const d = driver();
    engine.containers.set("ofs-x-t1-r1", { running: true });
    engine.volumes.set("ofs-x-t1-r1", undefined);
    await d.stop("t1-r1");
    expect(engine.containers.get("ofs-x-t1-r1")?.running).toBe(false);
    await d.stop("t1-r1");
    await d.deleteVolume("t1-r1");
    expect(engine.volumes.size).toBe(0);
  });

  test("a runner with no image is refused before any request", async () => {
    const e = await driver({ ...target, runnerImages: {} }).ensure(spec).catch((x) => x);
    expect(e).toBeInstanceOf(DockerError);
    expect(e.message).toContain("r");
    expect(engine.seen).toEqual([]);
  });

  test("an engine error carries the engine's message and none of the env values", async () => {
    engine.fail = { match: /^POST \/containers\/create/, status: 500, message: "boom from engine" };
    const e = await driver().ensure(spec).catch((x) => x);
    expect(e).toBeInstanceOf(DockerError);
    expect(e.status).toBe(500);
    expect(e.message).toContain("boom from engine");
    expect(e.message).not.toContain("hunter2");
    expect(JSON.stringify(e)).not.toContain("hunter2");
  });

  test("a failure to remove a stale container is a DockerError with none of the env values", async () => {
    engine.containers.set("ofs-x-t1-r1", { running: false });
    engine.fail = { match: /^DELETE \/containers\//, status: 500, message: "cannot remove" };
    const e = await driver().ensure(spec).catch((x) => x);
    expect(e).toBeInstanceOf(DockerError);
    expect(e.message).toContain("cannot remove");
    expect(JSON.stringify(e) + e.message).not.toContain("hunter2");
  });

  test("an unreachable engine is a DockerError with status 0 naming the socket", async () => {
    const dead = path.join(os.tmpdir(), "ofd-none.sock");
    const e = await new DockerSandboxDriver(target, dead).ensure(spec).catch((x) => x);
    expect(e).toBeInstanceOf(DockerError);
    expect(e.status).toBe(0);
    expect(e.message).toContain(dead);
    expect(e.message).not.toContain("hunter2");
  });
});

describe.skipIf(!process.env.OFS_TEST_DOCKER)("DockerSandboxDriver against a real engine", () => {
  const sock = process.env.DOCKER_SOCKET ?? (fs.existsSync("/var/run/docker.sock") ? "/var/run/docker.sock" : path.join(os.homedir(), ".docker/run/docker.sock"));
  const project = `ofs-test-${Math.random().toString(36).slice(2, 10)}`;
  const name = "t1-r1";
  const full = `${project}-${name}`;
  const real: ComposeTarget = { target: "compose", project, network: project, controlUrl: "ws://control:7879", runnerImages: { r: "busybox" } };
  const docker = (...args: string[]): string => execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, DOCKER_HOST: `unix://${sock}` } }).trim();
  const has = (kind: "container" | "volume", n: string): boolean => (kind === "container" ? docker("container", "ls", "-a", "--filter", `name=^${n}$`, "--format", "{{.Names}}") : docker("volume", "ls", "--filter", `name=^${n}$`, "--format", "{{.Name}}")).length > 0;
  const state = (): string => (has("container", full) ? docker("inspect", "-f", "{{.State.Running}}", full) : "none");

  beforeAll(() => {
    if (!docker("image", "ls", "-q", "busybox")) docker("pull", "busybox");
    docker("network", "create", project);
  });
  afterAll(() => {
    try { docker("rm", "-f", full); } catch { /* not there */ }
    try { docker("volume", "rm", full); } catch { /* not there */ }
    try { docker("network", "rm", project); } catch { /* not there */ }
  });

  test("ensure, stop, ensure, destroy, ensure, deleteVolume leave the engine in the expected state", async () => {
    const d = new DockerSandboxDriver(real, sock, { command: ["sleep", "600"] });
    const s = { name, owner: "own-1", runner, env: { A: "1" } };
    await d.ensure(s);
    expect(state()).toBe("true");
    expect(has("volume", full)).toBe(true);
    const id = (): string => docker("inspect", "-f", "{{.Id}}", full);
    const first = id();
    await d.ensure(s);
    expect(state()).toBe("true");
    expect(id()).toBe(first);
    expect(docker("volume", "inspect", "-f", "{{index .Labels \"ofs.project\"}}", full)).toBe(project);
    await d.ensure({ ...s, env: { A: "2" } });
    expect(state()).toBe("true");
    expect(id()).not.toBe(first);
    expect(docker("inspect", "-f", "{{json .Config.Env}}", full)).toContain("A=2");
    await d.stop(name);
    expect(state()).toBe("false");
    await d.ensure(s);
    expect(state()).toBe("true");
    await d.destroy(name);
    expect(state()).toBe("none");
    expect(has("volume", full)).toBe(true);
    await d.ensure(s);
    expect(state()).toBe("true");
    // A file written by this run survives a new container; a volume another run left under the same name does not.
    docker("exec", full, "sh", "-c", "echo kept > /ofs/run/marker");
    await d.stop(name);
    await d.ensure(s);
    expect(docker("exec", full, "cat", "/ofs/run/marker")).toBe("kept");
    await d.ensure({ ...s, owner: "own-2" });
    expect(state()).toBe("true");
    expect(docker("exec", full, "sh", "-c", "ls /ofs/run | wc -l")).toBe("0");
    expect(docker("volume", "inspect", "-f", "{{index .Labels \"ofs.owner\"}}", full)).toBe("own-2");
    await d.destroy(name);
    await d.deleteVolume(name);
    expect(has("volume", full)).toBe(false);
    await d.stop(name);
    await d.destroy(name);
    await d.deleteVolume(name);
  }, 120_000);
});
