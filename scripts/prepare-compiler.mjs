// Bundles the control service and the runner agent into packages/compiler/dist-runtime,
// and copies the schemas into the compiler package so it ships without the repository.
import { cpSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "rolldown";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const COMPILER = join(ROOT, "packages/compiler");
const RUNTIME = join(COMPILER, "dist-runtime");
const SCHEMAS = join(COMPILER, "schemas");
const SDK = "@anthropic-ai/claude-agent-sdk";
const SDK_VERSION = "0.3.347";
const PEERS = ["@anthropic-ai/sdk", "@modelcontextprotocol/sdk", "zod"];
const OPTIONAL_NATIVE = ["pg-native", "pg-cloudflare", "bufferutil", "utf-8-validate"];

function fail(message) {
  process.stderr.write(`prepare-compiler: ${message}\n`);
  process.exit(1);
}

const lock = JSON.parse(readFileSync(join(ROOT, "package-lock.json"), "utf8"));
const dependencies = { [SDK]: SDK_VERSION };
for (const name of PEERS) {
  const version = lock.packages?.[`node_modules/${name}`]?.version;
  if (typeof version !== "string") fail(`${name} is not in package-lock.json`);
  dependencies[name] = version;
}

rmSync(RUNTIME, { recursive: true, force: true });
rmSync(SCHEMAS, { recursive: true, force: true });

async function bundle(entry, file, external) {
  await build({
    input: join(ROOT, entry),
    cwd: ROOT,
    platform: "node",
    external,
    resolve: {
      alias: { "@ofsc/shared": join(ROOT, "packages/shared/src/index.ts") },
      extensionAlias: { ".js": [".ts", ".js"] },
    },
    output: { file: join(RUNTIME, file), format: "esm", codeSplitting: false },
  });
  process.stdout.write(`${file}: ${(statSync(join(RUNTIME, file)).size / 1024).toFixed(0)} KiB\n`);
}

try {
  await bundle("packages/control/src/main.ts", "control/main.js", OPTIONAL_NATIVE);
  await bundle("packages/control/src/ctl.ts", "control/ctl.js", OPTIONAL_NATIVE);
  await bundle("packages/agent/src/main.ts", "agent/agent.js", [...OPTIONAL_NATIVE, SDK]);
  await bundle("packages/agent/src/reply.ts", "agent/reply.js", OPTIONAL_NATIVE);
} catch (e) {
  fail(`bundling failed: ${e instanceof Error ? e.message : String(e)}`);
}

const json = (value) => JSON.stringify(value, null, 2) + "\n";
writeFileSync(join(RUNTIME, "control/package.json"), json({ name: "ofs-control-runtime", private: true, type: "module" }));
writeFileSync(join(RUNTIME, "agent/package.json"), json({ name: "ofs-agent-runtime", private: true, type: "module", dependencies }));

mkdirSync(SCHEMAS, { recursive: true });
cpSync(join(ROOT, "schemas/0.2.0"), join(SCHEMAS, "0.2.0"), { recursive: true });
