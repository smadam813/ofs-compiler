import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import type { RepoRef, ResolvedFactory } from "@ofsc/shared";
import { buildInit } from "../src/agents/init.js";
import { toModel } from "../src/model.js";
import type { Run } from "../src/records.js";
import { factoryOf } from "./fakes.js";

const run: Run = { id: 7, taskId: 1, scopeKey: "", worker: "dev", token: "t", sessionId: null, inbox: [] };
const repo = (name: string): RepoRef => ({ owner: "o", name, codeForge: "github" });

function fixture(edit: (f: ResolvedFactory) => void = () => {}) {
  const dir = mkdtempSync(join(tmpdir(), "ofs-init-"));
  mkdirSync(join(dir, "skills", "alpha", "sub"), { recursive: true });
  writeFileSync(join(dir, "skills", "alpha", "SKILL.md"), "# alpha\n");
  writeFileSync(join(dir, "skills", "alpha", "sub", "note.txt"), "nested");
  mkdirSync(join(dir, "skills", "beta"), { recursive: true });
  writeFileSync(join(dir, "skills", "beta", "SKILL.md"), "# beta");
  writeFileSync(join(dir, "outside.txt"), "secret");
  symlinkSync(join(dir, "outside.txt"), join(dir, "skills", "beta", "link.txt"));
  const factory = factoryOf(null, ["dev"]);
  factory.workers["dev"]!.skills = [
    { name: "alpha", path: "skills/alpha" }, { name: "beta", path: "skills/beta" },
  ];
  edit(factory);
  return { dir, model: toModel(factory) };
}

describe("buildInit", () => {
  test("skills are bundled with every regular file, base64-encoded, paths with / separators", () => {
    const { dir, model } = fixture();
    const init = buildInit(model, dir, run, []);
    expect(init.type).toBe("init");
    expect(init.protocol).toBe(1);
    expect(init.runId).toBe(7);
    expect(init.worker).toBe("dev");
    const alpha = init.skills.find((s) => s.name === "alpha")!;
    expect(alpha.files.map((f) => f.path)).toEqual(["SKILL.md", "sub/note.txt"]);
    expect(Buffer.from(alpha.files[1]!.base64, "base64").toString()).toBe("nested");
  });

  test("secretNames carries the names it is given", () => {
    const { dir, model } = fixture();
    expect(buildInit(model, dir, run, ["DEV_SECRET", "OFS_RUN_TOKEN"]).secretNames).toEqual(["DEV_SECRET", "OFS_RUN_TOKEN"]);
  });

  test("a symbolic link inside a skill is left out", () => {
    const { dir, model } = fixture();
    const beta = buildInit(model, dir, run, []).skills.find((s) => s.name === "beta")!;
    expect(beta.files.map((f) => f.path)).toEqual(["SKILL.md"]);
  });

  test("a skill folder that does not exist names the skill and the worker", () => {
    const { dir, model } = fixture((f) => { f.workers["dev"]!.skills = [{ name: "ghost", path: "skills/ghost" }]; });
    expect(() => buildInit(model, dir, run, [])).toThrow(/ghost.*dev|dev.*ghost/);
  });

  test("repositories are the non-deferred ones plus requiredRepos, each once", () => {
    const { dir, model } = fixture((f) => {
      f.repositories = [{ ...repo("a"), deferred: false }, { ...repo("late"), deferred: true }, { ...repo("b"), deferred: false }];
      f.workers["dev"]!.requiredRepos = [repo("b"), repo("late")];
    });
    expect(buildInit(model, dir, run, []).repositories).toEqual([repo("a"), repo("b"), repo("late")]);
  });

  test("absent harness extensions become null and the worker's prompt is promptAppend", () => {
    const { dir, model } = fixture((f) => { f.runners["r"]!.setupCommands = ["npm ci"]; });
    const h = buildInit(model, dir, run, []);
    expect(h.harness).toEqual({
      type: "claude-code", model: "m", promptAppend: "You are dev.",
      tools: null, contextTokens: null, autoCompactPercent: null, mcpServers: {},
    });
    expect(h.setupCommands).toEqual(["npm ci"]);
  });

  test("present harness extensions are passed through", () => {
    const { dir, model } = fixture((f) => {
      f.workers["dev"]!.harness.extensions = { tools: ["Read"], contextTokens: 5, autoCompactPercent: 40 };
    });
    const h = buildInit(model, dir, run, []).harness;
    expect([h.tools, h.contextTokens, h.autoCompactPercent]).toEqual([["Read"], 5, 40]);
  });
});
