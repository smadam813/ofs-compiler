import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RUN_MOUNT } from "@ofsc/shared";
import type { RepoRef, SetupStep, SkillBundle } from "@ofsc/shared";

export class SetupFailure extends Error {
  constructor(readonly step: SetupStep, message: string) {
    super(message);
    this.name = "SetupFailure";
  }
}

export interface Paths { root: string; workspace: string; configDir: string; pluginDir: string }

export function pathsFor(root: string = RUN_MOUNT): Paths {
  return {
    root,
    workspace: path.join(root, "workspace"),
    configDir: path.join(root, "claude"),
    pluginDir: path.join(root, "plugin"),
  };
}

/** Environment that lets git and gh use the token and gives commits an identity. Holds no file paths. */
export function gitEnv(worker: string, token: string | undefined): Record<string, string> {
  const identity = `ofs ${worker}`;
  const email = `${worker}@ofs.invalid`;
  const env: Record<string, string> = {
    GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: identity,
    GIT_COMMITTER_NAME: identity,
    GIT_AUTHOR_EMAIL: email,
    GIT_COMMITTER_EMAIL: email,
  };
  if (token) {
    env.GITHUB_TOKEN = token;
    env.GIT_CONFIG_COUNT = "1";
    env.GIT_CONFIG_KEY_0 = "credential.helper";
    env.GIT_CONFIG_VALUE_0 = '!f() { echo username=x-access-token; echo "password=$GITHUB_TOKEN"; }; f';
  }
  return env;
}

export function checkoutDir(repo: RepoRef, all: RepoRef[]): string {
  const shared = all.filter((r) => r.name === repo.name).length > 1;
  return shared ? `${repo.owner}-${repo.name}` : repo.name;
}

/** Values shorter than this are not redacted: they would match ordinary text. */
export const MIN_REDACTED_LENGTH = 6;

/** Replaces the value of each named variable of env, when it has MIN_REDACTED_LENGTH characters or more, with ***. */
export function redactor(env: Record<string, string>, names: string[]): (text: string) => string {
  const values = [...new Set(names.map((n) => env[n]).filter((v): v is string => v !== undefined && v.length >= MIN_REDACTED_LENGTH))]
    .sort((a, b) => b.length - a.length);   // longest first, so a value inside another is not left half-shown
  return (text) => values.reduce((t, v) => t.split(v).join("***"), text);
}

function runGit(args: string[], cwd: string, env: Record<string, string>): Promise<{ code: number; stderr: string }> {
  return new Promise((resolve) => {
    execFile("git", args, { cwd, env, maxBuffer: 16 * 1024 * 1024 }, (error, _stdout, stderr) => {
      if (!error) return resolve({ code: 0, stderr });
      const code = typeof error.code === "number" ? error.code : 1;
      resolve({ code, stderr: stderr || error.message });
    });
  });
}

/** secretNames: variables of env whose values are kept out of a failure message. */
export async function cloneRepositories(
  repos: RepoRef[], paths: Paths, env: Record<string, string>, secretNames: string[],
  urlFor: (r: RepoRef) => string = (r) => `https://github.com/${r.owner}/${r.name}.git`,
): Promise<void> {
  const redact = redactor(env, secretNames);
  for (const repo of repos) {
    checkName("clone", "repository owner", repo.owner, false);
    checkName("clone", "repository name", repo.name, false);
  }
  fs.mkdirSync(paths.workspace, { recursive: true });
  for (const repo of repos) {
    const dir = path.join(paths.workspace, checkoutDir(repo, repos));
    if (fs.existsSync(path.join(dir, ".git"))) continue;
    const partial = `${dir}.partial`;
    fs.rmSync(partial, { recursive: true, force: true });
    const result = await runGit(["clone", "--", urlFor(repo), partial], paths.workspace, env);
    if (result.code !== 0) {
      fs.rmSync(partial, { recursive: true, force: true });
      throw new SetupFailure("clone", `cloning ${repo.owner}/${repo.name} failed: ${redact(result.stderr).trim()}`);
    }
    // A folder without .git (from an older interrupted run) must not block the rename.
    fs.rmSync(dir, { recursive: true, force: true });
    fs.renameSync(partial, dir);
  }
}

/** secretNames: variables of env whose values are kept out of a failure message. */
export async function runSetupCommands(
  commands: string[], paths: Paths, env: Record<string, string>, secretNames: string[],
): Promise<Record<string, string>> {
  if (commands.length === 0) return env;
  fs.mkdirSync(paths.workspace, { recursive: true });
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "ofs-setup-"));
  try {
    const envFile = path.join(scratch, "env");
    const scriptFile = path.join(scratch, "script.sh");
    const quoted = `'${envFile.replace(/'/g, `'\\''`)}'`;
    fs.writeFileSync(scriptFile, ["set -e", ...commands, `env -0 > ${quoted}`, ""].join("\n"));
    const { code, output } = await new Promise<{ code: number | null; output: string }>((resolve, reject) => {
      const child = spawn("bash", [scriptFile], { cwd: paths.workspace, env, stdio: ["ignore", "pipe", "pipe"] });
      let output = "";
      child.stdout.on("data", (d: Buffer) => { output += d.toString(); });
      child.stderr.on("data", (d: Buffer) => { output += d.toString(); });
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, output }));
    });
    if (code !== 0) {
      throw new SetupFailure("setup", `set-up commands failed (exit ${code}): ${redactor(env, secretNames)(output).slice(-2000)}`);
    }
    if (!fs.existsSync(envFile)) {
      throw new SetupFailure("setup", "the set-up commands ended the shell before the environment could be read");
    }
    const result: Record<string, string> = {};
    for (const entry of fs.readFileSync(envFile, "utf8").split("\0")) {
      const eq = entry.indexOf("=");
      if (eq <= 0) continue;
      result[entry.slice(0, eq)] = entry.slice(eq + 1);
    }
    for (const k of ["_", "SHLVL", "PWD", "OLDPWD"]) delete result[k];
    return result;
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

function checkName(step: SetupStep, what: string, value: string, allowSlash: boolean): void {
  const segments = value.split("/");
  const bad = value === "" || value.startsWith("/") || value.includes("\\") || value.includes("\0")
    || (!allowSlash && segments.length > 1)
    || segments.some((s) => s === "" || s === "." || s === "..");
  if (bad) throw new SetupFailure(step, `${what} ${JSON.stringify(value)} is not a safe relative path`);
}

/** Writes the skills as a plugin named "factory". Returns the plugin folder, or null when there are no skills. */
export function installSkills(skills: SkillBundle[], paths: Paths): string | null {
  if (skills.length === 0) return null;
  for (const skill of skills) {
    checkName("skills", "skill name", skill.name, false);
    for (const file of skill.files) checkName("skills", `file path in skill ${skill.name}`, file.path, true);
  }
  fs.rmSync(paths.pluginDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(paths.pluginDir, ".claude-plugin"), { recursive: true });
  fs.writeFileSync(path.join(paths.pluginDir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "factory" }));
  for (const skill of skills) {
    for (const file of skill.files) {
      const target = path.join(paths.pluginDir, "skills", skill.name, ...file.path.split("/"));
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, Buffer.from(file.base64, "base64"));
    }
  }
  return paths.pluginDir;
}

export function harnessCwd(repos: RepoRef[], paths: Paths): string {
  return repos.length === 1 ? path.join(paths.workspace, checkoutDir(repos[0]!, repos)) : paths.workspace;
}
