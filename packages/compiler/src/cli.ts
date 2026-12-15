#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import type { Diagnostic } from "./diagnostics.js";
import { build, check } from "./compile.js";

export interface IO { out(s: string): void; err(s: string): void }

const USAGE = `Usage:
  ofsc check <dir> [--format text|json]
  ofsc build <dir> -o <out> [--format text|json]
  ofsc help | --help | -h
`;

const byFileThenCode = (a: Diagnostic, b: Diagnostic): number =>
  a.file < b.file ? -1 : a.file > b.file ? 1 : a.code < b.code ? -1 : a.code > b.code ? 1 : 0;

function lineOf(d: Diagnostic): string {
  return `${d.file}${d.path !== undefined ? `#${d.path}` : ""}: ${d.severity} ${d.code}: ${d.message}`;
}

function report(diagnostics: Diagnostic[], format: string, io: IO): number {
  const errors = diagnostics.filter((d) => d.severity === "error").length;
  const warnings = diagnostics.length - errors;
  if (format === "json") {
    io.out(JSON.stringify({ diagnostics }) + "\n");
  } else {
    for (const d of [...diagnostics].sort(byFileThenCode)) io.err(lineOf(d) + "\n");
    io.err(`${errors} error(s), ${warnings} warning(s)\n`);
  }
  return errors > 0 ? 1 : 0;
}

/** Runs the command line and returns the exit code: 0 ok, 1 errors in the Factory, 2 wrong usage, 3 internal failure. */
export function main(argv: string[], io: IO): number {
  try {
    let parsed;
    try {
      parsed = parseArgs({
        args: argv,
        allowPositionals: true,
        options: { format: { type: "string" }, o: { type: "string", short: "o" }, help: { type: "boolean", short: "h" } },
      });
    } catch {
      io.err(USAGE);
      return 2;
    }
    const [command, dir, ...extra] = parsed.positionals;
    if (parsed.values.help === true || (command === "help" && dir === undefined)) {
      io.out(USAGE);
      return 0;
    }
    const format = parsed.values.format ?? "text";
    const outDir = parsed.values.o;
    const usable =
      dir !== undefined && extra.length === 0 && (format === "text" || format === "json") &&
      ((command === "check" && outDir === undefined) || (command === "build" && outDir !== undefined));
    if (!usable) {
      io.err(USAGE);
      return 2;
    }
    const result = command === "check" ? check(dir) : build(dir, outDir!);
    const code = report(result.diagnostics, format, io);
    if (command === "build" && code === 0 && format === "text") io.err(`wrote ${outDir!}\n`);
    return code;
  } catch (err) {
    io.err(`ofsc: internal error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 3;
  }
}

function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  process.exitCode = main(process.argv.slice(2), {
    out: (s) => void process.stdout.write(s),
    err: (s) => void process.stderr.write(s),
  });
}
