import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import YAML from "yaml";
import { describe, expect, test } from "vitest";
import { Diagnostics } from "../src/diagnostics.js";
import { AGENT_NODE_IMAGE, GITHUB_CLI_SHA256 } from "../src/emit/runner-dockerfile.js";
import { renderControlDockerfile } from "../src/emit/control-dockerfile.js";
import { RUNTIME_FILES } from "../src/emit/runtime.js";
import { checkOutDir, emitCompose, renderComposeTarget, renderComposeYaml, renderEnvExample, renderRunnerDockerfile, renderWrapper } from "../src/emit/index.js";
import { loadFactoryTree } from "../src/load/tree.js";
import { resolveFactory } from "../src/resolve/index.js";
import { validateSchemas } from "../src/validate/schema.js";
import { FIXTURE_RUNTIME, MINIMAL, listFiles, resolved, writeTree } from "./helpers.js";

function rebuildInto(out: string, files: Record<string, string | null>): string {
  const diags = new Diagnostics();
  const tree = loadFactoryTree(writeTree(files), diags);
  validateSchemas(tree, diags);
  emitCompose(resolveFactory(tree), tree, out, FIXTURE_RUNTIME);
  return out;
}
const build = (files: Record<string, string | null>): string => rebuildInto(mkdtempSync(join(tmpdir(), "ofsc-out-")), files);

test("the folder layout", () => {
  const out = build({ "workers/dev/worker.md": "---\nrunner: lx\n---\nDev\n", "runners/lx.yaml": "platform:\n  linux:\n    dockerImage: node:22\nsetupCommands: [corepack enable]\n",
                      "skills/notes/SKILL.md": "---\nname: notes\ndescription: n\n---\nBody\n", "skills/notes/assets/data.bin": "\u0000\u0001" });
  expect(listFiles(out)).toEqual([".env.example", "README.md", "compose.target.json", "compose.yaml", "factory", "factory.resolved.json",
    "runners/lx/Dockerfile", "runners/ofsc-default/Dockerfile",
    "runtime/Dockerfile", "runtime/agent/agent.js", "runtime/agent/package.json", "runtime/agent/reply.js", "runtime/control/ctl.js", "runtime/control/main.js", "runtime/control/package.json",
    "workers/dev/skills/notes/SKILL.md", "workers/dev/skills/notes/assets/data.bin",
    "workers/foreman/skills/notes/SKILL.md", "workers/foreman/skills/notes/assets/data.bin"]);
  expect(readFileSync(join(out, "workers/dev/skills/notes/assets/data.bin"))).toEqual(Buffer.from("\u0000\u0001"));
  expect(statSync(join(out, "factory")).mode & 0o111).not.toBe(0);
  expect(JSON.parse(readFileSync(join(out, "factory.resolved.json"), "utf8")).name).toBe("mini");
});
test("compose.yaml", () => {
  const c = YAML.parse(renderComposeYaml(resolved({ "factory.yaml": MINIMAL["factory.yaml"]!.replace("name: mini", "name: My Factory"), "workers/dev/worker.md": "---\nrunner: Node.22\n---\nD\n", "runners/Node.22.yaml": "platform:\n  linux:\n    dockerImage: node:22\n" })));
  expect(c.name).toBe("ofs-my-factory");
  expect(Object.keys(c.services).sort()).toEqual(["control", "postgres", "runner-node-22", "runner-ofsc-default"]);
  expect(c.services.control.build).toEqual({ context: "./runtime" });
  expect(c.services.control.env_file).toEqual([".env"]);
  expect(c.services.control.volumes).toEqual(["/var/run/docker.sock:/var/run/docker.sock", "./factory.resolved.json:/ofs/factory.resolved.json:ro", "./workers:/ofs/workers:ro", "./compose.target.json:/ofs/compose.target.json:ro"]);
  expect(c.services.postgres.image).toBe("postgres:17");
  expect(c.services["runner-node-22"]).toMatchObject({ image: "ofs-my-factory-runner-node-22", build: { context: "./runners/node-22", additional_contexts: { runtime: "./runtime" } }, profiles: ["runners"] });
  for (const [k, s] of Object.entries<any>(c.services)) if (k.startsWith("runner-")) expect(s.networks).toEqual(["ofs"]);
});
test("postgres is on the db network only, with credentials and a health check", () => {
  const pg = YAML.parse(renderComposeYaml(resolved({}))).services.postgres;
  expect(pg.networks).toEqual(["db"]);
  expect(pg.environment).toEqual({ POSTGRES_USER: "ofs", POSTGRES_PASSWORD: "ofs", POSTGRES_DB: "ofs" });
  expect(pg.healthcheck.test).toEqual(["CMD-SHELL", "pg_isready -U ofs -d ofs"]);
});
test("control gets the database address, both networks, and no published port", () => {
  const c = YAML.parse(renderComposeYaml(resolved({}))).services.control;
  expect(c.ports).toBeUndefined();
  expect(c.networks).toEqual(["ofs", "db"]);
  expect(c.environment.OFS_DATABASE_URL).toBe("postgres://ofs:ofs@postgres:5432/ofs");
  expect(c.environment.OFS_FACTORY_DIR).toBe("/ofs");
  expect(c.depends_on).toEqual({ postgres: { condition: "service_healthy" } });
  expect(c.restart).toBe("unless-stopped");
  expect(c.volumes).toContain("./compose.target.json:/ofs/compose.target.json:ro");
});
test("the sandbox network has a fixed name and the db network is internal", () => {
  const c = YAML.parse(renderComposeYaml(resolved({ "factory.yaml": MINIMAL["factory.yaml"].replace("name: mini", "name: My Factory") })));
  expect(c.networks.ofs).toEqual({ name: "ofs-my-factory" });
  expect(c.networks.db).toEqual({ internal: true });
});
test("compose.target.json maps every runner in use to its image", () => {
  const f = resolved({ "factory.yaml": MINIMAL["factory.yaml"].replace("name: mini", "name: My Factory"), "workers/dev/worker.md": "---\nrunner: Node.22\n---\nD\n", "runners/Node.22.yaml": "platform:\n  linux:\n    dockerImage: node:22\n" });
  expect(renderComposeTarget(f)).toEqual({ target: "compose", project: "ofs-my-factory", network: "ofs-my-factory", controlUrl: "ws://control:7879",
    runnerImages: { "Node.22": "ofs-my-factory-runner-node-22", "ofsc-default": "ofs-my-factory-runner-ofsc-default" } });
});
test("the runner image owns /ofs/run", () => {
  const df = renderRunnerDockerfile({ name: "d", os: "linux", image: "debian:bookworm", setupCommands: [], computerUse: false });
  expect(df).toContain("RUN mkdir -p /ofs/run && chown -R ofs /ofs");
  expect(df).not.toContain("RUN mkdir -p /ofs && chown ofs /ofs");
});
test("only runners in use get an image; no default when every worker has a runner", () => {
  const c = YAML.parse(renderComposeYaml(resolved({ "factory.yaml": MINIMAL["factory.yaml"] + "  runner: lx\n", "runners/lx.yaml": "platform:\n  linux:\n    dockerImage: node:22\n", "runners/spare.yaml": "platform:\n  linux:\n    dockerImage: python:3\n" })));
  expect(Object.keys(c.services).filter((k) => k.startsWith("runner-"))).toEqual(["runner-lx"]);
});
test("runner Dockerfile", () => {
  const df = renderRunnerDockerfile({ name: "lx", os: "linux", arch: "aarch64", image: "node:22-bookworm", setupCommands: [], computerUse: false });
  expect(df).toContain("\nFROM --platform=linux/arm64 node:22-bookworm\n");
  expect(df).toMatch(/apt-get install[^\n]*\bgit\b/); expect(df).toContain("/usr/local/bin/gh");
  expect(df).toMatch(/useradd[^\n]*\bofs\b/); expect(df.trimEnd().split("\n").at(-3)).toBe("USER ofs");
  expect(renderRunnerDockerfile({ name: "d", os: "linux", image: "debian:bookworm", setupCommands: [], computerUse: false }).split("\n").filter((l) => l.startsWith("FROM "))).toEqual([`FROM ${AGENT_NODE_IMAGE} AS agent`, "FROM debian:bookworm"]);
});
test(".env.example", () => expect(renderEnvExample(resolved({ "factory.yaml": MINIMAL["factory.yaml"] + "secrets: [ZED, ALPHA]\n" })).split("\n").filter((l) => l && !l.startsWith("#")))
  .toEqual(["OFS_MODEL_BASE_URL=", "OFS_MODEL_API_KEY=", "GITHUB_TOKEN=", "ALPHA=", "ZED="]));
test("wrapper script", () => {
  const w = renderWrapper(resolved({})); expect(w.startsWith("#!/bin/sh\n")).toBe(true);
  expect(w).toContain("docker compose --profile runners build"); expect(w).toContain("docker compose up -d");
  expect(w).toContain("docker compose exec -T control ofs-ctl");
  for (const cmd of ["up", "down", "submit", "status", "logs", "answer", "route", "retry", "cancel", "delete"]) expect(w).toContain(cmd);
});

test("output directory safety", () => {
  const root = writeTree({}); const ok = (dir: string) => { const d = new Diagnostics(); return [checkOutDir(root, dir, d), d.items.map((i) => i.code)]; };
  expect(ok(root)).toEqual([false, ["OFS300"]]);                      // equal to the tree
  expect(ok(join(root, "build"))).toEqual([false, ["OFS300"]]);       // inside the tree
  expect(ok(dirname(root))).toEqual([false, ["OFS300"]]);             // contains the tree
  const stray = mkdtempSync(join(tmpdir(), "x-")); writeFileSync(join(stray, "notes.txt"), "mine");
  expect(ok(stray)).toEqual([false, ["OFS300"]]);                     // non-empty, not a previous build
  expect(ok(join(tmpdir(), "does-not-exist-yet-" + Date.now()))).toEqual([true, []]);
  const prev = mkdtempSync(join(tmpdir(), "p-")); writeFileSync(join(prev, "factory.resolved.json"), "{}"); writeFileSync(join(prev, "stale.txt"), "old");
  expect(ok(prev)).toEqual([true, []]);
});
test("a rebuild replaces the previous build's files", () => {
  const out = build({}); writeFileSync(join(out, "stale.txt"), "old"); rebuildInto(out, {}); expect(existsSync(join(out, "stale.txt"))).toBe(false);
});

test("no YAML anchors in compose.yaml", () => {
  expect(renderComposeYaml(resolved({}))).not.toMatch(/[&*]a\d/);
});
test("setup commands stay out of the runner image", () => {
  const df = renderRunnerDockerfile({ name: "lx", os: "linux", image: "node:22", setupCommands: ["corepack enable"], computerUse: false });
  expect(df).not.toContain("corepack");
});
test("a runner with no image does not throw", () => {
  expect(() => renderRunnerDockerfile({ name: "x", os: "linux", setupCommands: [], computerUse: false })).not.toThrow();
});
test("symbolic links in a skill are skipped", () => {
  const root = writeTree({ "skills/notes/SKILL.md": "---\nname: notes\ndescription: n\n---\nBody\n", "skills/notes/real.txt": "r" });
  const outside = mkdtempSync(join(tmpdir(), "outside-")); writeFileSync(join(outside, "secret.txt"), "s");
  symlinkSync(outside, join(root, "skills/notes/linkdir")); symlinkSync(join(outside, "secret.txt"), join(root, "skills/notes/link.txt"));
  const diags = new Diagnostics(); const tree = loadFactoryTree(root, diags);
  const out = mkdtempSync(join(tmpdir(), "ofsc-out-")); emitCompose(resolveFactory(tree), tree, out, FIXTURE_RUNTIME);
  expect(listFiles(out).filter((p) => p.startsWith("workers/foreman/"))).toEqual(["workers/foreman/skills/notes/SKILL.md", "workers/foreman/skills/notes/real.txt"]);
});
test("a worker-scoped skill replaces the factory-wide one", () => {
  const out = build({ "workers/dev/worker.md": "---\n---\nDev\n",
    "skills/notes/SKILL.md": "---\nname: notes\ndescription: n\n---\nGLOBAL\n",
    "workers/dev/skills/notes/SKILL.md": "---\nname: notes\ndescription: n\n---\nLOCAL\n" });
  expect(readFileSync(join(out, "workers/dev/skills/notes/SKILL.md"), "utf8")).toContain("LOCAL");
  expect(readFileSync(join(out, "workers/foreman/skills/notes/SKILL.md"), "utf8")).toContain("GLOBAL");
});
test("checkOutDir sees through links and bad paths", () => {
  const root = writeTree({}); const check = (dir: string) => { const d = new Diagnostics(); return [checkOutDir(root, dir, d), d.items.map((i) => i.code)]; };
  const base = mkdtempSync(join(tmpdir(), "lk-"));
  symlinkSync(root, join(base, "toTree")); mkdirSync(join(root, "sub")); symlinkSync(join(root, "sub"), join(base, "toSub"));
  expect(check(join(base, "toTree"))).toEqual([false, ["OFS300"]]);
  expect(check(join(base, "toSub"))).toEqual([false, ["OFS300"]]);
  symlinkSync(join(base, "nowhere"), join(base, "dangling"));
  expect(check(join(base, "dangling"))).toEqual([false, ["OFS300"]]);
  writeFileSync(join(base, "afile"), "x");
  expect(check(join(base, "afile", "out"))).toEqual([false, ["OFS300"]]);
});
test("a rebuild deletes subdirectories and leaves siblings alone", () => {
  const parent = mkdtempSync(join(tmpdir(), "par-")); const out = join(parent, "out"); const sibling = join(parent, "sibling");
  mkdirSync(sibling); writeFileSync(join(sibling, "keep.txt"), "k");
  rebuildInto(out, {}); mkdirSync(join(out, "olddir/deep"), { recursive: true }); writeFileSync(join(out, "olddir/deep/x"), "x");
  rebuildInto(out, {});
  expect(existsSync(join(out, "olddir"))).toBe(false);
  expect(readFileSync(join(sibling, "keep.txt"), "utf8")).toBe("k");
});
test("a rebuild keeps the operator's top-level .env and removes stale files", () => {
  const out = build({}); writeFileSync(join(out, ".env"), "GITHUB_TOKEN=abc\n"); writeFileSync(join(out, "stale.txt"), "old");
  mkdirSync(join(out, "runners/x"), { recursive: true }); writeFileSync(join(out, "runners/x/.env"), "nested");
  rebuildInto(out, {});
  expect(readFileSync(join(out, ".env"), "utf8")).toBe("GITHUB_TOKEN=abc\n");
  expect(existsSync(join(out, "stale.txt"))).toBe(false);
  expect(existsSync(join(out, "runners/x"))).toBe(false);
});
test("the README says a rebuild keeps .env", () => expect(readFileSync(join(build({}), "README.md"), "utf8")).toMatch(/rebuild keeps `\.env`/));
test("the README says to run up again after a rebuild", () => expect(readFileSync(join(build({}), "README.md"), "utf8")).toMatch(/After a rebuild, run `\.\/factory up` again/));
test("workers/ exists even when no worker has skills", () => {
  const out = build({}); expect(statSync(join(out, "workers")).isDirectory()).toBe(true);
});
test("the runner Dockerfile switches to root before apt-get", () => {
  const lines = renderRunnerDockerfile({ name: "lx", os: "linux", image: "node:22", setupCommands: [], computerUse: false }).split("\n");
  const root = lines.indexOf("USER root"); expect(root).toBeGreaterThan(0);
  expect(root).toBeLessThan(lines.findIndex((l) => l.includes("apt-get")));
});
const caseInsensitiveTmp = (() => {
  const probe = mkdtempSync(join(tmpdir(), "case-probe-")); return existsSync(probe.replace(/case-probe-/, "CASE-PROBE-"));
})();
test.skipIf(!caseInsensitiveTmp)("checkOutDir: a path that differs only in case is the same directory", () => {
  const root = writeTree({}); const upper = join(dirname(root), basename(root).toUpperCase());
  const d = new Diagnostics();
  expect(checkOutDir(root, join(upper, "build"), d)).toBe(false); expect(d.items.map((i) => i.code)).toEqual(["OFS300"]);
  const d2 = new Diagnostics();
  expect(checkOutDir(root, upper, d2)).toBe(false); expect(d2.items.map((i) => i.code)).toEqual(["OFS300"]);
});

test("the emitted runtime folder is the bundles plus a Dockerfile", () => {
  const out = build({}); for (const f of RUNTIME_FILES) expect(readFileSync(join(out, "runtime", f))).toEqual(readFileSync(join(FIXTURE_RUNTIME, f)));
  expect(readdirSync(join(out, "runtime")).sort()).toEqual(["Dockerfile", "agent", "control"]);
});
test("the control image runs the bundle and has ofs-ctl on its path", () => {
  const d = renderControlDockerfile();
  expect(d.startsWith("FROM node:22-bookworm-slim\n")).toBe(true);
  expect(d).toContain("COPY control/ /opt/ofs-control/"); expect(d).toContain("/usr/local/bin/ofs-ctl"); expect(d).toContain('CMD ["node", "/opt/ofs-control/main.js"]');
  expect(d).not.toContain("agent");
});
test("the control service has a health check that asks its own API", () => {
  expect(YAML.parse(renderComposeYaml(resolved({}))).services.control.healthcheck).toEqual({ test: ["CMD", "ofs-ctl", "status"], interval: "2s", timeout: "5s", retries: 30 });
});
test("the README no longer says the runtime is missing, and says how to remove volumes", () => {
  const readme = readFileSync(join(build({}), "README.md"), "utf8");
  expect(readme).not.toContain("supplied by the build"); expect(readme).toContain("docker volume ls -q --filter label=ofs.project=ofs-");
});

describe("runner image starts the agent", () => {
  const d = renderRunnerDockerfile({ name: "u", os: "linux", image: "ubuntu:24.04", arch: "aarch64", setupCommands: [], computerUse: false });
  test("the agent is installed in its own stage, for the runner's platform", () => {
    expect(d.startsWith("FROM --platform=linux/arm64 node:22-bookworm-slim AS agent\n")).toBe(true);
    expect(d).toContain("COPY --from=runtime agent/ /opt/ofs-agent/"); expect(d).toContain("npm install --omit=dev --no-audit --no-fund");
    expect(d).toContain("FROM --platform=linux/arm64 ubuntu:24.04\n"); expect(d).toContain("COPY --from=agent /opt/ofs-agent /opt/ofs-agent");
  });
  test("a runner with no arch has no platform on either FROM", () => {
    const n = renderRunnerDockerfile({ name: "u", os: "linux", image: "ubuntu:24.04", setupCommands: [], computerUse: false });
    expect(n).not.toContain("--platform");
  });
  test("the image clears the base entry point and starts the agent as the ofs user", () => {
    expect(d.trimEnd().split("\n").slice(-4)).toEqual(["WORKDIR /ofs", "USER ofs", "ENTRYPOINT []", 'CMD ["/opt/ofs-agent/node", "/opt/ofs-agent/agent.js"]']);
  });
  test("the final stage runs the copied node binary, so a base with too old a C library fails the build", () => {
    expect(d.indexOf("RUN /opt/ofs-agent/node --version")).toBeGreaterThan(d.indexOf("COPY --from=agent"));
  });
  test("ofs-reply is on the path, after the agent is copied and before the ofs user takes over", () => {
    const line = String.raw`RUN printf '#!/bin/sh\nexec /opt/ofs-agent/node /opt/ofs-agent/reply.js "$@"\n' > /usr/local/bin/ofs-reply && chmod 0755 /usr/local/bin/ofs-reply`;
    const at = d.split("\n").indexOf(line);
    expect(at).toBeGreaterThan(d.split("\n").indexOf("COPY --from=agent /opt/ofs-agent /opt/ofs-agent"));
    expect(at).toBeLessThan(d.split("\n").indexOf("USER ofs"));
  });
  test("the final stage installs what the copied node binary links against", () => { expect(d).toMatch(/apt-get install[^\n]*\blibstdc\+\+6\b/); });
  test("the GitHub CLI download is checked against a pinned checksum", () => {
    for (const sum of Object.values(GITHUB_CLI_SHA256)) { expect(sum).toMatch(/^[0-9a-f]{64}$/); expect(d).toContain(sum); }
    expect(d).toContain("sha256sum -c -"); expect(d).not.toMatch(/curl[^\n]*\|\s*tar/);
    expect(d).toContain("ofsc: no pinned GitHub CLI checksum for architecture");
  });
  test("a base image without apt-get stops the build with a clear message", () => {
    expect(d).toContain("ofsc: runner base images must be Debian or Ubuntu");
    expect(d.indexOf("command -v apt-get")).toBeLessThan(d.indexOf("apt-get update"));
  });
  test("the Dockerfile says what it relies on", () => { expect(d).toContain("# Needs GNU coreutils (env -0) and bash"); });
});
