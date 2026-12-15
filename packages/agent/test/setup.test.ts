import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { RepoRef } from "@ofsc/shared";
import {
  SetupFailure, checkoutDir, cloneRepositories, gitEnv, harnessCwd, installSkills, pathsFor, runSetupCommands,
} from "../src/setup.js";

let tmp: string;
let paths: ReturnType<typeof pathsFor>;
let env: Record<string, string>;

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ofs-setup-")));
  paths = pathsFor(path.join(tmp, "run"));
  env = {
    PATH: process.env.PATH ?? "", HOME: tmp, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    ...gitEnv("w", undefined),
  };
});
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: "pipe" });
const repo = (owner: string, name: string): RepoRef => ({ owner, name, codeForge: "github" });

/** Makes a bare repository holding one commit with README.md, and returns its path. */
function bare(owner: string, name: string): string {
  const dir = path.join(tmp, "remotes", owner, `${name}.git`);
  const work = path.join(tmp, "seed", owner, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(work, { recursive: true });
  git(dir, "init", "--bare", "-b", "main");
  git(work, "init", "-b", "main");
  fs.writeFileSync(path.join(work, "README.md"), `${owner}/${name}\n`);
  git(work, "add", ".");
  git(work, "commit", "-m", "first");
  git(work, "push", dir, "main");
  return dir;
}
const urlFor = (r: RepoRef) => path.join(tmp, "remotes", r.owner, `${r.name}.git`);

describe("cloneRepositories", () => {
  test("cloneRepositories clones each repository into the workspace", async () => {
    bare("o", "a"); bare("o", "b");
    await cloneRepositories([repo("o", "a"), repo("o", "b")], paths, env, [], urlFor);
    expect(fs.readFileSync(path.join(paths.workspace, "a", "README.md"), "utf8")).toBe("o/a\n");
    expect(fs.existsSync(path.join(paths.workspace, "b", ".git"))).toBe(true);
  });

  test("an empty list still creates the workspace", async () => {
    await cloneRepositories([], paths, env, [], urlFor);
    expect(fs.statSync(paths.workspace).isDirectory()).toBe(true);
  });

  test("an existing checkout is left as it is, local changes included", async () => {
    bare("o", "a");
    await cloneRepositories([repo("o", "a")], paths, env, [], urlFor);
    const file = path.join(paths.workspace, "a", "README.md");
    fs.writeFileSync(file, "changed\n");
    await cloneRepositories([repo("o", "a")], paths, env, [], urlFor);
    expect(fs.readFileSync(file, "utf8")).toBe("changed\n");
  });

  test("a leftover .partial folder is replaced by a clean clone", async () => {
    bare("o", "a");
    const partial = path.join(paths.workspace, "a.partial");
    fs.mkdirSync(partial, { recursive: true });
    fs.writeFileSync(path.join(partial, "junk"), "x");
    await cloneRepositories([repo("o", "a")], paths, env, [], urlFor);
    expect(fs.existsSync(partial)).toBe(false);
    expect(fs.existsSync(path.join(paths.workspace, "a", "junk"))).toBe(false);
    expect(fs.existsSync(path.join(paths.workspace, "a", "README.md"))).toBe(true);
  });

  test("two repositories with the same name get owner-name folders", async () => {
    bare("x", "app"); bare("y", "app");
    const repos = [repo("x", "app"), repo("y", "app")];
    expect(repos.map((r) => checkoutDir(r, repos))).toEqual(["x-app", "y-app"]);
    await cloneRepositories(repos, paths, env, [], urlFor);
    expect(fs.readFileSync(path.join(paths.workspace, "x-app", "README.md"), "utf8")).toBe("x/app\n");
    expect(fs.readFileSync(path.join(paths.workspace, "y-app", "README.md"), "utf8")).toBe("y/app\n");
  });

  test.each([
    ["..", "a"], [".", "a"], ["a/b", "a"], ["a\\b", "a"], ["a\0b", "a"], ["", "a"],
    ["o", ".."], ["o", "."], ["o", "a/b"], ["o", "a\\b"], ["o", "a\0b"], ["o", ""],
  ])("repository %j/%j is refused and nothing outside or inside the workspace is touched", async (owner, name) => {
    fs.mkdirSync(paths.workspace, { recursive: true });
    const outside = path.join(paths.root, "sentinel");
    const inside = path.join(paths.workspace, "sentinel");
    fs.writeFileSync(outside, "x"); fs.writeFileSync(inside, "x");
    const before = fs.readdirSync(tmp).sort();
    const err = await cloneRepositories([repo("o", "fine"), repo(owner, name)], paths, env, [], urlFor).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(SetupFailure);
    expect((err as SetupFailure).step).toBe("clone");
    expect(fs.existsSync(outside) && fs.existsSync(inside)).toBe(true);
    expect(fs.existsSync(path.join(paths.workspace, "fine"))).toBe(false);
    expect(fs.readdirSync(tmp).sort()).toEqual(before);
    expect(fs.readdirSync(paths.root).sort()).toEqual(["sentinel", "workspace"]);
  });

  test("a clone that fails is a SetupFailure with step clone, and the token's value is not in the message", async () => {
    const token = "ghp_FAKE_TOKEN_VALUE";
    const bad = () => `file://${path.join(tmp, "missing", token)}`;
    const err = await cloneRepositories([repo("o", "a")], paths, { ...env, GITHUB_TOKEN: token }, ["GITHUB_TOKEN"], bad)
      .then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(SetupFailure);
    const f = err as SetupFailure;
    expect(f.step).toBe("clone");
    expect(f.message).toContain("***");
    expect(f.message).not.toContain(token);
  });
});

describe("runSetupCommands", () => {
  test("no commands returns the environment unchanged", async () => {
    expect(await runSetupCommands([], paths, env, [])).toBe(env);
  });

  test("runSetupCommands returns variables the commands exported", async () => {
    const out = await runSetupCommands(["export FOO=bar", "export PATH=/x:$PATH"], paths, env, []);
    expect(out.FOO).toBe("bar");
    expect(out.PATH).toBe(`/x:${env.PATH}`);
    for (const k of ["_", "SHLVL", "PWD", "OLDPWD"]) expect(out).not.toHaveProperty(k);
  });

  test("commands run in the workspace, in one shell, in order", async () => {
    fs.mkdirSync(path.join(paths.workspace, "sub"), { recursive: true });
    await runSetupCommands(["cd sub", "pwd > out.txt"], paths, env, []);
    expect(fs.readFileSync(path.join(paths.workspace, "sub", "out.txt"), "utf8").trim()).toBe(path.join(paths.workspace, "sub"));
  });

  test("the workspace is created when missing", async () => {
    await runSetupCommands(["true"], paths, env, []);
    expect(fs.statSync(paths.workspace).isDirectory()).toBe(true);
  });

  test("a failing command stops the rest and is a SetupFailure with step setup and its output", async () => {
    const err = await runSetupCommands(["echo before", "echo oops >&2; false", "touch after.txt"], paths, env, [])
      .then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(SetupFailure);
    expect((err as SetupFailure).step).toBe("setup");
    expect((err as SetupFailure).message).toContain("oops");
    expect(fs.existsSync(path.join(paths.workspace, "after.txt"))).toBe(false);
  });

  test("the token's value is not in a setup failure message", async () => {
    const err = await runSetupCommands(['echo "t=$GITHUB_TOKEN"; false'], paths, { ...env, GITHUB_TOKEN: "ghp_ECHOED" }, ["GITHUB_TOKEN"])
      .then(() => null, (e: unknown) => e);
    expect((err as SetupFailure).step).toBe("setup");
    expect((err as SetupFailure).message).toContain("t=***");
    expect((err as SetupFailure).message).not.toContain("ghp_ECHOED");
  });

  test("the value of every named secret of 6 characters or more is not in a setup failure message", async () => {
    const secrets = { MY_SECRET: "worker-secret-value", OFS_MODEL_API_KEY: "sk-model-key", OFS_RUN_TOKEN: "run-token-value", SHORT: "abc12" };
    const err = await runSetupCommands(
      ['echo "$MY_SECRET|$OFS_MODEL_API_KEY|$OFS_RUN_TOKEN|$SHORT|$NOT_NAMED"; false'],
      paths, { ...env, ...secrets, NOT_NAMED: "plain-value" }, ["MY_SECRET", "OFS_MODEL_API_KEY", "OFS_RUN_TOKEN", "SHORT", "UNSET"],
    ).then(() => null, (e: unknown) => e);
    const message = (err as SetupFailure).message;
    expect(message).toContain("***|***|***|abc12|plain-value");
    for (const v of ["worker-secret-value", "sk-model-key", "run-token-value"]) expect(message).not.toContain(v);
  });

  test("a clone failure message holds no value of a named secret", async () => {
    const secret = "worker-secret-in-url";
    const bad = () => `file://${path.join(tmp, "missing", secret)}`;
    const err = await cloneRepositories([repo("o", "a")], paths, { ...env, MY_SECRET: secret }, ["MY_SECRET"], bad)
      .then(() => null, (e: unknown) => e);
    expect((err as SetupFailure).step).toBe("clone");
    expect((err as SetupFailure).message).toContain("***");
    expect((err as SetupFailure).message).not.toContain(secret);
  });

  test("a command that exits the shell early is a SetupFailure with step setup", async () => {
    const err = await runSetupCommands(["exit 0"], paths, env, []).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(SetupFailure);
    expect((err as SetupFailure).step).toBe("setup");
    expect((err as SetupFailure).message).toContain("ended the shell");
  });

  test("an exported value containing a newline survives", async () => {
    const out = await runSetupCommands([`export MULTI=$'a\\nb'`], paths, env, []);
    expect(out.MULTI).toBe("a\nb");
  });
});

describe("installSkills", () => {
  const b64 = (s: string) => Buffer.from(s).toString("base64");
  const skill = (name: string, ...files: [string, string][]) => ({ name, files: files.map(([p, c]) => ({ path: p, base64: b64(c) })) });

  test("installSkills writes the manifest and each skill's files, nested ones included, and returns the plugin folder", () => {
    const dir = installSkills([skill("s1", ["SKILL.md", "hello"], ["refs/deep/a.txt", "nested"])], paths);
    expect(dir).toBe(paths.pluginDir);
    expect(JSON.parse(fs.readFileSync(path.join(dir!, ".claude-plugin", "plugin.json"), "utf8"))).toEqual({ name: "factory" });
    expect(fs.readFileSync(path.join(dir!, "skills", "s1", "SKILL.md"), "utf8")).toBe("hello");
    expect(fs.readFileSync(path.join(dir!, "skills", "s1", "refs", "deep", "a.txt"), "utf8")).toBe("nested");
  });

  test("installSkills replaces what a previous start wrote", () => {
    installSkills([skill("old", ["SKILL.md", "x"])], paths);
    installSkills([skill("new", ["SKILL.md", "y"])], paths);
    expect(fs.existsSync(path.join(paths.pluginDir, "skills", "old"))).toBe(false);
    expect(fs.existsSync(path.join(paths.pluginDir, "skills", "new", "SKILL.md"))).toBe(true);
  });

  test("no skills returns null", () => {
    expect(installSkills([], paths)).toBeNull();
  });

  test.each(["../x", "/etc/x", "a//b", "a/../../b", "", "a\\b", "a\0b", ".", "a/./b", "a/."])(
    "a skill file path of %j is refused and nothing is written outside the plugin folder", (bad) => {
      installSkills([skill("keep", ["SKILL.md", "kept"])], paths);
      const before = fs.readdirSync(tmp).sort();
      expect(() => installSkills([skill("ok", ["SKILL.md", "z"]), skill("bad", [bad, "evil"])], paths)).toThrow(SetupFailure);
      expect(() => installSkills([skill("bad", [bad, "evil"])], paths)).toThrow(expect.objectContaining({ step: "skills" }));
      expect(fs.readdirSync(tmp).sort()).toEqual(before);
      expect(fs.readFileSync(path.join(paths.pluginDir, "skills", "keep", "SKILL.md"), "utf8")).toBe("kept");
      expect(fs.existsSync(path.join(paths.pluginDir, "skills", "ok"))).toBe(false);
    });

  test.each(["", "../x", "a/b", "/x"])("a skill name of %j is refused", (name) => {
    expect(() => installSkills([skill(name, ["SKILL.md", "x"])], paths)).toThrow(expect.objectContaining({ step: "skills" }));
  });
});

describe("gitEnv and paths", () => {
  test("gitEnv with a token configures a credential helper that names the variable and not the value", () => {
    const e = gitEnv("w", "ghp_SECRET");
    expect(e.GITHUB_TOKEN).toBe("ghp_SECRET");
    expect(e.GIT_CONFIG_COUNT).toBe("1");
    expect(e.GIT_CONFIG_KEY_0).toBe("credential.helper");
    expect(e.GIT_CONFIG_VALUE_0).toContain("$GITHUB_TOKEN");
    for (const [k, v] of Object.entries(e)) if (k !== "GITHUB_TOKEN") expect(v).not.toContain("ghp_SECRET");
    expect(e.GIT_AUTHOR_NAME).toBe("ofs w");
    expect(e.GIT_COMMITTER_EMAIL).toBe("w@ofs.invalid");
    expect(e.GIT_TERMINAL_PROMPT).toBe("0");
  });

  test("gitEnv without a token sets no credentials", () => {
    const e = gitEnv("w", undefined);
    expect(e).not.toHaveProperty("GITHUB_TOKEN");
    expect(e).not.toHaveProperty("GIT_CONFIG_COUNT");
  });

  test("pathsFor computes paths and creates nothing", () => {
    const p = pathsFor(path.join(tmp, "nope"));
    expect(p).toEqual({ root: path.join(tmp, "nope"), workspace: path.join(tmp, "nope", "workspace"), configDir: path.join(tmp, "nope", "claude"), pluginDir: path.join(tmp, "nope", "plugin") });
    expect(fs.existsSync(p.root)).toBe(false);
    expect(pathsFor().root).toBe("/ofs/run");
  });

  test("harnessCwd is the checkout for one repository and the workspace for none or several", () => {
    expect(harnessCwd([repo("o", "a")], paths)).toBe(path.join(paths.workspace, "a"));
    expect(harnessCwd([], paths)).toBe(paths.workspace);
    expect(harnessCwd([repo("o", "a"), repo("p", "b")], paths)).toBe(paths.workspace);
  });
});
