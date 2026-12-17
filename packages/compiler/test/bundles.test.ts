import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

const COMPILER = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RUNTIME = join(COMPILER, "dist-runtime");

const node = (file: string, args: string[], env: Record<string, string> = {}) =>
  spawnSync(process.execPath, [join(RUNTIME, file), ...args], {
    env: { PATH: process.env["PATH"], ...env },
    encoding: "utf8",
    timeout: 20000,
  });

describe.skipIf(!existsSync(RUNTIME))("the runtime bundles", () => {
  test("ofs-ctl with no arguments prints its usage and exits 2", () => {
    const r = node("control/ctl.js", []);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("submit");
  });

  test("ofs-control with no factory folder exits 1 and says what it could not read", () => {
    const r = node("control/main.js", [], { OFS_FACTORY_DIR: "/nonexistent" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("factory.resolved.json");
  });

  test("ofs-agent with no environment exits 1 and names what is missing", () => {
    const r = node("agent/agent.js", []);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("OFS_CONTROL_URL");
  });

  test("ofs-reply with no arguments prints its usage and exits 2", () => {
    const r = node("agent/reply.js", []);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("ofs-reply <owner>/<name>#<number> <item> answer");
  });

  test("the agent bundle leaves the harness SDK outside and nothing else", () => {
    const text = readFileSync(join(RUNTIME, "agent/agent.js"), "utf8");
    expect(text).toContain('from "@anthropic-ai/claude-agent-sdk"');
    expect(text).not.toContain("@ofsc/shared");
    expect(text).not.toMatch(/from "ws"/);
  });

  test("the agent package pins the SDK and its peers exactly", () => {
    const deps = JSON.parse(readFileSync(join(RUNTIME, "agent/package.json"), "utf8")).dependencies as Record<string, string>;
    expect(Object.keys(deps).sort()).toEqual(["@anthropic-ai/claude-agent-sdk", "@anthropic-ai/sdk", "@modelcontextprotocol/sdk", "zod"]);
    expect(deps["@anthropic-ai/claude-agent-sdk"]).toBe("0.3.347");
    for (const v of Object.values(deps)) expect(v).toMatch(/^\d+\.\d+\.\d+$/);
  });

  test("the compiler package would ship its entry, the bundles and the schemas", () => {
    // Newer npm keys the report by package name when run inside a workspace; older npm returns an array.
    const packed = JSON.parse(execFileSync("npm", ["pack", "--dry-run", "--json"], { cwd: COMPILER, encoding: "utf8" })) as unknown;
    const report = (Array.isArray(packed) ? packed[0] : Object.values(packed as object)[0]) as { files: { path: string }[] };
    const files = report.files.map((f) => f.path);
    for (const f of ["dist/index.js", "dist/cli.js", "dist-runtime/control/main.js", "dist-runtime/agent/agent.js", "dist-runtime/agent/reply.js", "schemas/0.2.0/factory.schema.json"]) expect(files).toContain(f);
  });
});
