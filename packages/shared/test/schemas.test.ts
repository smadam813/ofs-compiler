import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { CONTROL_PORT, DEFAULT_RUNNER, SPEC_VERSION } from "@ofsc/shared";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

const NAMES = ["automation","benchmark-suite","benchmark-task","common","factory","runner","scorer","webhook","worker"];
test("all nine schemas are vendored and are JSON Schema 2020-12", () => {
  for (const n of NAMES) {
    const s = JSON.parse(readFileSync(resolve(repoRoot, `schemas/0.2.0/${n}.schema.json`), "utf8"));
    expect(s.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
  }
});
test("constants", () => {
  expect(SPEC_VERSION).toBe("0.2.0");
  expect(DEFAULT_RUNNER.image).toBe("debian:bookworm");
  expect(CONTROL_PORT).toBe(7878);
});
