import { execFileSync, spawnSync, type SpawnSyncReturns } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ComposeTarget } from "@ofsc/shared";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

// Opt-in: builds the `hello` factory with the real command line, builds its images and starts it under Docker Compose.
// Needs `npm run build` first. The model-backed tests also need OFS_TEST_MODEL_URL (a server on the host).

const COMPILER = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(COMPILER, "dist/cli.js");
const HELLO = join(COMPILER, "test/fixtures/hello");
const MINUTE = 60_000;

/** The model server as a container sees it: the host part replaced by host.docker.internal. */
function modelUrlForContainers(): string {
  const given = process.env["OFS_TEST_MODEL_URL"];
  if (!given) return "http://host.docker.internal:8000";
  const u = new URL(given);
  u.hostname = "host.docker.internal";
  return u.toString().replace(/\/$/, "");
}

describe.skipIf(!process.env["OFS_TEST_COMPOSE"])("the emitted folder under Docker Compose", () => {
  let root: string;
  let out: string;
  let project: string;
  let image: string;

  const factory = (args: string[], timeout = 2 * MINUTE): SpawnSyncReturns<string> =>
    spawnSync(join(out, "factory"), args, { cwd: out, encoding: "utf8", timeout });
  const docker = (args: string[]): string => execFileSync("docker", args, { encoding: "utf8" });
  const writeEnv = (text: string): void => writeFileSync(join(out, ".env"), text);
  const fullEnv = `OFS_MODEL_BASE_URL=${modelUrlForContainers()}\nOFS_MODEL_API_KEY=local\n`;
  const sandboxes = (): string => docker(["ps", "-aq", "--filter", `label=ofs.project=${project}`]).trim();
  const runVolumes = (): string => docker(["volume", "ls", "-q", "--filter", `label=ofs.project=${project}`]).trim();

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "ofsc-compose-"));
    out = join(root, "hello");
    const r = spawnSync(process.execPath, [CLI, "build", HELLO, "-o", out], { encoding: "utf8" });
    expect(r.stderr).toContain("0 error(s)");
    expect(r.status).toBe(0);
    const target = JSON.parse(readFileSync(join(out, "compose.target.json"), "utf8")) as ComposeTarget;
    project = target.project;
    image = target.runnerImages["ofsc-default"]!;
    expect(project).toBe("ofs-hello");
    expect(image).toBe("ofs-hello-runner-ofsc-default");
  });

  afterAll(() => {
    if (out === undefined) return;
    factory(["down"]);
    spawnSync("docker", ["compose", "down", "--volumes"], { cwd: out, encoding: "utf8" });
    const volumes = spawnSync("docker", ["volume", "ls", "-q", "--filter", `label=ofs.project=${project}`], { encoding: "utf8" }).stdout.trim();
    if (volumes) spawnSync("docker", ["volume", "rm", ...volumes.split("\n")]);
    spawnSync("docker", ["image", "rm", image, `${project}-control`]);
    rmSync(root, { recursive: true, force: true });
  });

  test("up with no .env exits 1 and starts nothing", () => {
    const r = factory(["up"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(".env.example");
    expect(docker(["ps", "-aq", "--filter", `label=com.docker.compose.project=${project}`]).trim()).toBe("");
  });

  // The first `up` builds the images: allow for base image downloads and the harness SDK's install.
  test("up with a value missing exits 1 and names it", { timeout: 15 * MINUTE }, () => {
    writeEnv(`OFS_MODEL_BASE_URL=${modelUrlForContainers()}\n`);
    const r = factory(["up"], 15 * MINUTE);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("OFS_MODEL_API_KEY");
    // Nothing keeps restarting in the background.
    const control = spawnSync("docker", ["compose", "ps", "--status", "running", "--status", "restarting", "-q", "control"], { cwd: out, encoding: "utf8" });
    expect(control.status).toBe(0);
    expect(control.stdout.trim()).toBe("");
  });

  test("up with a full .env becomes healthy", { timeout: 15 * MINUTE }, () => {
    writeEnv(fullEnv);
    const r = factory(["up"], 15 * MINUTE);
    expect(r.stderr).not.toContain("did not become healthy");
    expect(r.status).toBe(0);
  });

  test("status answers through the wrapper", () => {
    const r = factory(["status"]);
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
  });

  test("the runner image is fit to be a sandbox", () => {
    const sh = (cmd: string) => execFileSync("docker", ["run", "--rm", image, "bash", "-c", cmd], { encoding: "utf8" });
    expect(sh("id -un").trim()).toBe("ofs");
    expect(sh("/opt/ofs-agent/node --version")).toMatch(/^v22\./);
    expect(sh("gh --version")).toContain("2.62.0");
    expect(sh("git --version")).toContain("git version");
    expect(sh("env -0 | tr '\\0' '\\n' | grep -c ^HOME=").trim()).toBe("1");
    expect(sh("touch /ofs/run/x && echo ok").trim()).toBe("ok");
  });

  test("the agent in the image refuses to start without its environment", () => {
    const r = spawnSync("docker", ["run", "--rm", image], { encoding: "utf8", timeout: MINUTE });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("OFS_CONTROL_URL");
  });

  describe.skipIf(!process.env["OFS_TEST_MODEL_URL"])("with the local model", () => {
    let id: string;

    test("a submitted task runs in a sandbox and finishes", { timeout: 11 * MINUTE }, async () => {
      const submitted = factory(["submit", "Reply with the single word ready."]);
      expect(submitted.status).toBe(0);
      id = /Task (\d+) queued/.exec(submitted.stdout)?.[1] ?? "";
      expect(id).not.toBe("");

      const deadline = Date.now() + 10 * MINUTE;
      let detail = "";
      while (Date.now() < deadline) {
        detail = factory(["status", id]).stdout;
        if (!/: (queued|running)\b/.test(detail.split("\n")[0] ?? "")) break;
        await new Promise((r) => setTimeout(r, 5000));
      }
      // On a failure, the detail and the event log say why.
      if (!detail.startsWith(`Task ${id}: done`)) detail += factory(["logs", id]).stdout;
      expect(detail).toMatch(new RegExp(`^Task ${id}: done`));
    });

    test("its log shows the turn start and finish", () => {
      const r = factory(["logs", id]);
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("turn.started");
      expect(r.stdout).toContain("turn.finished");
    });

    test("down leaves no sandbox, and the task is still there after up", { timeout: 5 * MINUTE }, () => {
      const down = factory(["down"]);
      expect(down.status).toBe(0);
      expect(sandboxes()).toBe("");
      const up = factory(["up"], 5 * MINUTE);
      expect(up.status).toBe(0);
      expect(factory(["status", id]).stdout).toMatch(new RegExp(`^Task ${id}: done`));
    });

    test("delete removes the task's volume", () => {
      expect(runVolumes()).not.toBe("");
      const r = factory(["delete", id]);
      expect(r.status).toBe(0);
      expect(runVolumes()).toBe("");
    });

    test("down while a task runs leaves no sandbox, and retry finishes it after up", { timeout: 15 * MINUTE }, async () => {
      const submitted = factory(["submit", "Use the Bash tool to run the command: sleep 120. Then reply with the single word slept."]);
      expect(submitted.status).toBe(0);
      const busy = /Task (\d+) queued/.exec(submitted.stdout)?.[1] ?? "";
      expect(busy).not.toBe("");

      // Wait until the agent is inside its tool call, so `down` lands while the turn is running.
      const started = Date.now();
      while (!factory(["logs", busy]).stdout.includes("turn.event") && Date.now() - started < 5 * MINUTE) {
        await new Promise((r) => setTimeout(r, 2000));
      }
      expect(factory(["status", busy]).stdout).toMatch(new RegExp(`^Task ${busy}: running`));
      expect(sandboxes()).not.toBe("");

      expect(factory(["down"]).status).toBe(0);
      expect(sandboxes()).toBe("");
      expect(runVolumes()).not.toBe("");
      expect(factory(["up"], 5 * MINUTE).status).toBe(0);
      expect(factory(["status", busy]).stdout).toMatch(new RegExp(`^Task ${busy}: interrupted`));

      expect(factory(["retry", busy]).status).toBe(0);
      const deadline = Date.now() + 10 * MINUTE;
      let detail = "";
      while (Date.now() < deadline) {
        detail = factory(["status", busy]).stdout;
        if (!/: (queued|running)\b/.test(detail.split("\n")[0] ?? "")) break;
        await new Promise((r) => setTimeout(r, 5000));
      }
      if (!detail.startsWith(`Task ${busy}: done`)) detail += factory(["logs", busy]).stdout;
      expect(detail).toMatch(new RegExp(`^Task ${busy}: done`));
    });
  });
});
