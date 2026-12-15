import { lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Diagnostics } from "../diagnostics.js";
import { setOwn } from "../validate/util.js";
import { splitFrontmatter } from "./frontmatter.js";
import { parseYamlMapping } from "./yaml.js";

export interface RawDoc { file: string; data: Record<string, unknown>; body?: string }
export interface RawSkill { name: string; dir: string }
export interface RawWorker extends RawDoc { skills: RawSkill[] }
export interface RawBenchmark { suite: RawDoc | null; tasks: Record<string, RawDoc>; dir: string }
export interface RawTree {
  root: string;
  factory: RawDoc | null;
  workers: Record<string, RawWorker>;
  skills: RawSkill[];
  automations: Record<string, RawDoc>;
  runners: Record<string, RawDoc>;
  webhooks: Record<string, RawDoc>;
  scorers: Record<string, RawDoc>;
  benchmarks: Record<string, RawBenchmark>;
}

type Kind = "dir" | "file" | "other" | "missing";

/** Reads a Factory tree from disk. Never throws; symbolic links inside the tree are reported (OFS006) and not followed. */
export function loadFactoryTree(rootPath: string, diags: Diagnostics): RawTree {
  const root = resolve(rootPath);
  const tree: RawTree = {
    root, factory: null, workers: {}, skills: [], automations: {}, runners: {}, webhooks: {}, scorers: {}, benchmarks: {},
  };

  // The root itself may be reached through links (for example a temp dir); only entries inside it are checked.
  let rootIsDir = false;
  try { rootIsDir = statSync(root).isDirectory(); } catch { /* reported below */ }
  if (!rootIsDir) {
    diags.error("OFS001", rootPath, "Factory root is not a directory");
    return tree;
  }

  const abs = (rel: string): string => join(root, ...rel.split("/"));

  /** True when the error only says nothing is there; any other failure (such as no permission) must be reported, not treated as absence. */
  const isAbsent = (err: unknown): boolean => {
    const code = (err as { code?: unknown } | null)?.code;
    return code === "ENOENT" || code === "ENOTDIR";
  };
  const reason = (err: unknown): string => (err instanceof Error ? err.message : String(err));

  const kind = (rel: string): Kind => {
    try {
      const st = lstatSync(abs(rel));
      if (st.isSymbolicLink()) {
        diags.warn("OFS006", rel, "Symbolic link not followed");
        return "other";
      }
      return st.isDirectory() ? "dir" : st.isFile() ? "file" : "other";
    } catch (err) {
      if (isAbsent(err)) return "missing";
      diags.error("OFS002", rel, `Cannot inspect path: ${reason(err)}`);
      return "other";
    }
  };

  const children = (rel: string): { name: string; rel: string; kind: Kind }[] => {
    try {
      return readdirSync(abs(rel)).sort().map((name) => {
        const r = rel === "" ? name : `${rel}/${name}`;
        return { name, rel: r, kind: kind(r) };
      });
    } catch (err) {
      if (!isAbsent(err)) diags.error("OFS002", rel === "" ? "." : rel, `Cannot read directory: ${reason(err)}`);
      return [];
    }
  };

  const read = (rel: string): string | null => {
    try {
      return readFileSync(abs(rel), "utf8");
    } catch (err) {
      diags.error("OFS002", rel, `Cannot read file: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  };

  const yamlDoc = (rel: string): RawDoc | null => {
    const text = read(rel);
    if (text === null) return null;
    const data = parseYamlMapping(text, rel, diags);
    return data === null ? null : { file: rel, data };
  };

  const mdDoc = (rel: string): RawDoc | null => {
    const text = read(rel);
    if (text === null) return null;
    const parts = splitFrontmatter(text, rel, diags);
    return parts === null ? null : { file: rel, data: parts.data, body: parts.body };
  };

  const skillsIn = (rel: string): RawSkill[] => {
    if (kind(rel) !== "dir") return [];
    const out: RawSkill[] = [];
    for (const c of children(rel)) {
      if (c.kind === "dir" && kind(`${c.rel}/SKILL.md`) === "file") out.push({ name: c.name, dir: c.rel });
    }
    return out;
  };

  /** Each subdirectory of `rel` holding `file` (a regular file) becomes one document keyed by directory name. */
  const perDir = (rel: string, file: string, load: (r: string) => RawDoc | null): Record<string, RawDoc> => {
    const out: Record<string, RawDoc> = {};
    if (kind(rel) !== "dir") return out;
    for (const c of children(rel)) {
      if (c.kind !== "dir" || kind(`${c.rel}/${file}`) !== "file") continue;
      const doc = load(`${c.rel}/${file}`);
      if (doc) setOwn(out, c.name, doc);
    }
    return out;
  };

  /** Each `*.yaml` regular file directly inside `rel` becomes one document keyed by its stem. */
  const perYaml = (rel: string): Record<string, RawDoc> => {
    const out: Record<string, RawDoc> = {};
    if (kind(rel) !== "dir") return out;
    for (const c of children(rel)) {
      if (c.kind !== "file" || !c.name.endsWith(".yaml")) continue;
      const doc = yamlDoc(c.rel);
      if (doc) setOwn(out, c.name.slice(0, -".yaml".length), doc);
    }
    return out;
  };

  if (kind("factory.yaml") === "file") tree.factory = yamlDoc("factory.yaml");
  else diags.error("OFS001", "factory.yaml", "Factory root has no factory.yaml");

  for (const [name, doc] of Object.entries(perDir("workers", "worker.md", mdDoc))) {
    setOwn(tree.workers, name, { ...doc, skills: skillsIn(`workers/${name}/skills`) });
  }
  tree.skills = skillsIn("skills");
  tree.automations = perDir("automations", "automation.md", mdDoc);
  tree.runners = perYaml("runners");
  tree.webhooks = perYaml("webhooks");
  tree.scorers = perDir("scorers", "scorer.md", mdDoc);

  if (kind("benchmarks") === "dir") {
    for (const c of children("benchmarks")) {
      if (c.kind !== "dir") continue;
      const hasSuite = kind(`${c.rel}/suite.yaml`) === "file";
      if (!hasSuite) diags.error("OFS160", c.rel, "Benchmark directory has no suite.yaml");
      setOwn(tree.benchmarks, c.name, {
        suite: hasSuite ? yamlDoc(`${c.rel}/suite.yaml`) : null,
        tasks: perYaml(`${c.rel}/tasks`),
        dir: c.rel,
      });
    }
  }
  return tree;
}
