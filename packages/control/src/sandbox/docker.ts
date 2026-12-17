import { createHash } from "node:crypto";
import http from "node:http";
import { RUN_MOUNT, type ComposeTarget } from "@ofsc/shared";
import { SandboxError } from "./driver.js";
import type { SandboxDriver, SandboxSpec } from "./driver.js";

export class DockerError extends SandboxError {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "DockerError";
  }
}

const REQUEST_TIMEOUT_MS = 30_000;
const STOP_GRACE_SECONDS = 10;
const STOP_TIMEOUT_MS = 60_000; // longer than the engine's own grace period
/** A container's label holding a hash of what it was made from: image, environment, network and command. */
const SPEC_LABEL = "ofs.spec";
/** A volume's label naming the run it was made for. */
const OWNER_LABEL = "ofs.owner";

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

  /**
   * A running container made from this spec is left alone. Any other container of that name (stopped, or made from an older
   * image, environment or network) is removed and a fresh one is created and started on the same volume, so a fix to the
   * environment or a rebuilt image always reaches the sandbox. Set-up runs on every start, so nothing is lost.
   * The volume is kept only when it was made for this spec's owner. Task and run numbers start again when the database is
   * reset, so a volume of the same name can be one an earlier run left, with that run's checkout in it; that one is
   * deleted and made afresh.
   */
  async ensure(spec: SandboxSpec): Promise<void> {
    const image = this.target.runnerImages[spec.runner.name];
    if (!image) throw new DockerError(`no image for runner "${spec.runner.name}" in the compose target`, 0);
    const name = this.fullName(spec.name);
    const hash = this.specHash(image, spec.env, spec.owner);

    const state = await this.inspect(name);
    if (state?.running && state.spec === hash) return;
    if (state) await this.remove(name);

    const owner = await this.volumeOwner(name);
    if (owner !== spec.owner) {
      if (owner !== undefined) await this.removeVolume(name);
      const volume = { Name: name, Labels: { "ofs.project": this.target.project, [OWNER_LABEL]: spec.owner } };
      await this.expect(await this.request("POST", "/volumes/create", volume), [200, 201], "create volume");
    }
    const createPath = `/containers/create?name=${encodeURIComponent(name)}`;
    const body = this.createBody(spec, image, name, hash);
    let created = await this.request("POST", createPath, body);
    if (created.status === 409) {
      // Another attempt created a container of this name meanwhile; its spec is unknown, so it is replaced.
      await this.remove(name);
      created = await this.request("POST", createPath, body);
    }
    await this.expect(created, [201], "create container");
    await this.start(name);
  }

  async stop(name: string): Promise<void> {
    const r = await this.request("POST", `/containers/${encodeURIComponent(this.fullName(name))}/stop?t=${STOP_GRACE_SECONDS}`, undefined, STOP_TIMEOUT_MS);
    await this.expect(r, [204, 304, 404], "stop container");
  }

  async destroy(name: string): Promise<void> {
    await this.remove(this.fullName(name));
  }

  async deleteVolume(name: string): Promise<void> {
    await this.removeVolume(this.fullName(name));
  }

  private fullName(name: string): string {
    return `${this.target.project}-${name}`;
  }

  /** SHA-256 hex of the image, the environment sorted by name, the network, the command and the owner. */
  private specHash(image: string, env: Record<string, string>, owner: string): string {
    const sorted = Object.entries(env).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const what = JSON.stringify({ image, env: sorted, network: this.target.network, command: this.command ?? null, owner });
    return createHash("sha256").update(what).digest("hex");
  }

  private createBody(spec: SandboxSpec, image: string, name: string, hash: string): Record<string, unknown> {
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
      Labels: { "ofs.project": this.target.project, [SPEC_LABEL]: hash },
      HostConfig: host,
    };
    if (this.command) body.Cmd = this.command;
    return body;
  }

  private async inspect(name: string): Promise<{ running: boolean; spec: string | null } | null> {
    const r = await this.request("GET", `/containers/${encodeURIComponent(name)}/json`);
    if (r.status === 404) return null;
    await this.expect(r, [200], "inspect container");
    const spec = r.body?.Config?.Labels?.[SPEC_LABEL];
    return { running: r.body?.State?.Running === true, spec: typeof spec === "string" ? spec : null };
  }

  /** undefined: no such volume. null: a volume with no owner label. */
  private async volumeOwner(name: string): Promise<string | null | undefined> {
    const r = await this.request("GET", `/volumes/${encodeURIComponent(name)}`);
    if (r.status === 404) return undefined;
    await this.expect(r, [200], "inspect volume");
    const owner = r.body?.Labels?.[OWNER_LABEL];
    return typeof owner === "string" ? owner : null;
  }

  private async removeVolume(name: string): Promise<void> {
    const r = await this.request("DELETE", `/volumes/${encodeURIComponent(name)}`);
    await this.expect(r, [204, 404], "remove volume");
  }

  private async remove(name: string): Promise<void> {
    const r = await this.request("DELETE", `/containers/${encodeURIComponent(name)}?force=true`);
    await this.expect(r, [204, 404], "remove container");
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
