import http from "node:http";
import { RUN_MOUNT, type ComposeTarget } from "@ofsc/shared";
import type { SandboxDriver, SandboxSpec } from "./driver.js";

export class DockerError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "DockerError";
  }
}

const REQUEST_TIMEOUT_MS = 30_000;
const STOP_GRACE_SECONDS = 10;
const STOP_TIMEOUT_MS = 60_000; // longer than the engine's own grace period

interface Reply { status: number; body: any }

/** Talks to the Docker engine over its Unix socket with plain HTTP; no client library. */
export class DockerSandboxDriver implements SandboxDriver {
  private readonly command?: string[];

  constructor(
    private readonly target: ComposeTarget,
    private readonly socketPath = "/var/run/docker.sock",
    options: { command?: string[] } = {},
  ) {
    this.command = options.command;
  }

  async ensure(spec: SandboxSpec): Promise<void> {
    const image = this.target.runnerImages[spec.runner.name];
    if (!image) throw new DockerError(`no image for runner "${spec.runner.name}" in the compose target`, 0);
    const name = this.fullName(spec.name);

    let state = await this.inspect(name);
    if (!state) {
      await this.expect(await this.request("POST", "/volumes/create", { Name: name }), [200, 201], "create volume");
      const created = await this.request("POST", `/containers/create?name=${encodeURIComponent(name)}`, this.createBody(spec, image, name));
      if (created.status === 409) {
        // The container exists already, from an earlier attempt that did not finish.
        state = await this.inspect(name);
        if (!state) throw new DockerError(`container ${name} vanished while it was being created`, 404);
      } else {
        await this.expect(created, [201], "create container");
        state = { running: false };
      }
    }
    if (!state.running) await this.start(name);
  }

  async stop(name: string): Promise<void> {
    const r = await this.request("POST", `/containers/${encodeURIComponent(this.fullName(name))}/stop?t=${STOP_GRACE_SECONDS}`, undefined, STOP_TIMEOUT_MS);
    await this.expect(r, [204, 304, 404], "stop container");
  }

  async destroy(name: string): Promise<void> {
    const r = await this.request("DELETE", `/containers/${encodeURIComponent(this.fullName(name))}?force=true`);
    await this.expect(r, [204, 404], "remove container");
  }

  async deleteVolume(name: string): Promise<void> {
    const r = await this.request("DELETE", `/volumes/${encodeURIComponent(this.fullName(name))}`);
    await this.expect(r, [204, 404], "remove volume");
  }

  private fullName(name: string): string {
    return `${this.target.project}-${name}`;
  }

  private createBody(spec: SandboxSpec, image: string, name: string): Record<string, unknown> {
    const host: Record<string, unknown> = {
      Binds: [`${name}:${RUN_MOUNT}`],
      NetworkMode: this.target.network,
      ExtraHosts: ["host.docker.internal:host-gateway"],
      Init: true,
    };
    if (spec.runner.vcpus !== undefined) host.NanoCpus = spec.runner.vcpus * 1e9;
    if (spec.runner.memoryGb !== undefined) host.Memory = spec.runner.memoryGb * 2 ** 30;
    const body: Record<string, unknown> = {
      Image: image,
      Env: Object.entries(spec.env).map(([k, v]) => `${k}=${v}`),
      Labels: { "ofs.project": this.target.project },
      HostConfig: host,
    };
    if (this.command) body.Cmd = this.command;
    return body;
  }

  private async inspect(name: string): Promise<{ running: boolean } | null> {
    const r = await this.request("GET", `/containers/${encodeURIComponent(name)}/json`);
    if (r.status === 404) return null;
    await this.expect(r, [200], "inspect container");
    return { running: r.body?.State?.Running === true };
  }

  private async start(name: string): Promise<void> {
    const r = await this.request("POST", `/containers/${encodeURIComponent(name)}/start`);
    await this.expect(r, [204, 304], "start container");
  }

  private async expect(r: Reply, ok: number[], what: string): Promise<void> {
    if (ok.includes(r.status)) return;
    const detail = typeof r.body?.message === "string" ? r.body.message : `status ${r.status}`;
    throw new DockerError(`docker: could not ${what}: ${detail}`, r.status);
  }

  /** The error text never includes the request body, which holds secrets. */
  private request(method: string, path: string, body?: unknown, timeoutMs = REQUEST_TIMEOUT_MS): Promise<Reply> {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const unreachable = (why: string): DockerError => new DockerError(`docker engine not reachable at ${this.socketPath}: ${why}`, 0);
      const req = http.request(
        {
          socketPath: this.socketPath, method, path, timeout: timeoutMs,
          headers: payload === undefined ? {} : { "content-type": "application/json", "content-length": Buffer.byteLength(payload) },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("error", (e) => reject(unreachable(e.message)));
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            let parsed: any;
            if (text.length > 0) {
              try { parsed = JSON.parse(text); } catch { parsed = { message: text.slice(0, 200) }; }
            }
            resolve({ status: res.statusCode ?? 0, body: parsed });
          });
        },
      );
      req.on("timeout", () => req.destroy(new Error(`no answer within ${timeoutMs / 1000}s`)));
      req.on("error", (e) => reject(unreachable(e.message)));
      if (payload !== undefined) req.write(payload);
      req.end();
    });
  }
}
