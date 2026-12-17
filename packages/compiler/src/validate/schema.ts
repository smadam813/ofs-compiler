import { existsSync, readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as Ajv2020Module from "ajv/dist/2020.js";
import type { ErrorObject, ValidateFunction } from "ajv";
import type { Diagnostics } from "../diagnostics.js";
import type { RawDoc, RawTree } from "../load/tree.js";

type Ajv2020Instance = {
  addSchema(schema: object, key: string): unknown;
  getSchema(key: string): ValidateFunction | undefined;
};
type Ajv2020Ctor = new (opts: { allErrors: boolean; strict: boolean }) => Ajv2020Instance;

// ajv ships CommonJS; under NodeNext the class is the module's default export, which some loaders also nest under `.default`.
const mod = Ajv2020Module as unknown as { default?: unknown };
const Ajv2020: Ajv2020Ctor = (typeof mod.default === "function" ? mod.default : (mod.default as { default: unknown }).default) as Ajv2020Ctor;

// The repository's own schemas when run from a checkout; the copy shipped in the package otherwise.
const REPO_SCHEMAS = new URL("../../../../schemas/0.2.0/", import.meta.url);
const SCHEMA_DIR = existsSync(fileURLToPath(REPO_SCHEMAS)) ? REPO_SCHEMAS : new URL("../../schemas/0.2.0/", import.meta.url);

type Kind = "factory" | "worker" | "automation" | "scorer" | "runner" | "webhook" | "benchmark-suite" | "benchmark-task";

let validators: Map<Kind, ValidateFunction> | undefined;

const KINDS = ["factory", "worker", "automation", "scorer", "runner", "webhook", "benchmark-suite", "benchmark-task"] as const;

/** A schema that is not registered is a packaging bug, not bad input, so it throws. */
const missing = (kind: Kind): Error => new Error(`Schema ${kind}.schema.json is not registered; the compiler package is incomplete`);

/** Loads and compiles the vendored schemas once per process. Throws when one of them is missing. */
function getValidators(): Map<Kind, ValidateFunction> {
  if (validators) return validators;
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  const names = readdirSync(fileURLToPath(SCHEMA_DIR)).filter((f) => f.endsWith(".schema.json")).sort();
  for (const name of names) {
    ajv.addSchema(JSON.parse(readFileSync(new URL(name, SCHEMA_DIR), "utf8")) as object, name);
  }
  const loaded = new Map<Kind, ValidateFunction>();
  for (const kind of KINDS) {
    const v = ajv.getSchema(`${kind}.schema.json`);
    if (!v) throw missing(kind);
    loaded.set(kind, v);
  }
  validators = loaded;
  return validators;
}

function describe(e: ErrorObject): string {
  const p = e.params as Record<string, unknown>;
  if (e.keyword === "additionalProperties" && typeof p.additionalProperty === "string") {
    return `Unknown property "${p.additionalProperty}"`;
  }
  if (e.keyword === "required" && typeof p.missingProperty === "string") {
    return `Missing required property "${p.missingProperty}"`;
  }
  const where = e.instancePath === "" ? "" : `${e.instancePath} `;
  const name = typeof p.propertyName === "string" ? p.propertyName : e.propertyName;
  const about = name === undefined ? "" : ` (property "${name}")`;
  return `${where}${e.message ?? "violates the schema"}${about}`;
}

function validateDoc(kind: Kind, doc: RawDoc, diags: Diagnostics): void {
  const validate = getValidators().get(kind);
  if (!validate) throw missing(kind);
  if (validate(doc.data)) return;
  for (const e of validate.errors ?? []) {
    diags.error("OFS010", doc.file, describe(e), { path: e.instancePath });
  }
}

/** Validates every loaded file against its schema. OFS005 when factory.yaml's schemaVersion is wrong (and nothing is validated). */
export function validateSchemas(tree: RawTree, diags: Diagnostics): void {
  if (tree.factory && tree.factory.data.schemaVersion !== "0.2.0") {
    diags.error("OFS005", tree.factory.file, `schemaVersion must be "0.2.0"`, { path: "/schemaVersion" });
    return;
  }
  if (tree.factory) validateDoc("factory", tree.factory, diags);
  for (const name of Object.keys(tree.workers).sort()) validateDoc("worker", tree.workers[name]!, diags);
  for (const name of Object.keys(tree.automations).sort()) validateDoc("automation", tree.automations[name]!, diags);
  for (const name of Object.keys(tree.scorers).sort()) validateDoc("scorer", tree.scorers[name]!, diags);
  for (const name of Object.keys(tree.runners).sort()) validateDoc("runner", tree.runners[name]!, diags);
  for (const name of Object.keys(tree.webhooks).sort()) validateDoc("webhook", tree.webhooks[name]!, diags);
  for (const name of Object.keys(tree.benchmarks).sort()) {
    const b = tree.benchmarks[name]!;
    if (b.suite) validateDoc("benchmark-suite", b.suite, diags);
    for (const t of Object.keys(b.tasks).sort()) validateDoc("benchmark-task", b.tasks[t]!, diags);
  }
}
