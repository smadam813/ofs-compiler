import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, expect, test } from "vitest";
import { check } from "../src/compile.js";
import { renderWrapper } from "../src/emit/wrapper.js";

const FULL = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures/valid-full");

// The fake docker logs one line per call; `ps` prints c1 and c2 unless FAKE_NO_SANDBOXES is set.
const FAKE_DOCKER = `#!/bin/sh
echo "$*" >> "$FAKE_LOG"
if [ "$1" = ps ] && [ -z "\${FAKE_NO_SANDBOXES:-}" ]; then
  echo c1
  echo c2
fi
for a in "$@"; do
  if [ "$a" = up ]; then exit "\${FAKE_UP_STATUS:-0}"; fi
done
if [ "$1" = compose ] && [ "$2" = stop ]; then exit "\${FAKE_STOP_STATUS:-0}"; fi
if [ "$1" = stop ]; then exit "\${FAKE_SANDBOX_STOP_STATUS:-0}"; fi
exit 0
`;

let dir: string;
let wrapper: string;
let logFile: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ofsc-wrapper-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "docker"), FAKE_DOCKER);
  chmodSync(join(bin, "docker"), 0o755);
  wrapper = join(dir, "factory");
  writeFileSync(wrapper, renderWrapper(check(FULL).resolved!), { mode: 0o755 });
  logFile = join(dir, "docker.log");
  writeFileSync(logFile, "");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const run = (args: string[], env: Record<string, string> = {}) =>
  spawnSync("sh", [wrapper, ...args], {
    encoding: "utf8",
    env: { PATH: `${join(dir, "bin")}:${process.env.PATH}`, FAKE_LOG: logFile, ...env },
  });
const log = (): string[] => readFileSync(logFile, "utf8").split("\n").filter(Boolean);
const touchEnv = (): void => writeFileSync(join(dir, ".env"), "");

test("the script parses", () => {
  expect(spawnSync("sh", ["-n", wrapper]).status).toBe(0);
});

test("up without .env exits 1, names the file, and never calls docker", () => {
  const r = run(["up"]);
  expect(r.status).toBe(1);
  expect(r.stderr).toContain(".env.example");
  expect(log()).toEqual([]);
});

test("up builds every image, then starts and waits", () => {
  touchEnv();
  expect(run(["up"]).status).toBe(0);
  expect(log()).toEqual(["compose --profile runners build", "compose up -d --wait --force-recreate control"]);
});

test("up that never becomes healthy shows the control log, stops the control service and exits 1", () => {
  touchEnv();
  const r = run(["up"], { FAKE_UP_STATUS: "1" });
  expect(r.status).toBe(1);
  expect(log().slice(-2)).toEqual(["compose logs --tail 30 control", "compose stop control"]);
});

test("up that never becomes healthy exits 1 even when stopping the control service fails", () => {
  touchEnv();
  const r = run(["up"], { FAKE_UP_STATUS: "1", FAKE_STOP_STATUS: "3" });
  expect(r.status).toBe(1);
  expect(log().at(-1)).toBe("compose stop control");
});

test("down stops the control service, stops and removes the sandboxes, then takes the project down", () => {
  expect(run(["down"]).status).toBe(0);
  expect(log()).toEqual(["compose stop control", "ps -aq --filter label=ofs.project=ofs-acme-engineering", "stop -t 10 c1 c2", "rm -f c1 c2", "compose down"]);
});

test("down removes the sandboxes even when stopping them fails", () => {
  expect(run(["down"], { FAKE_SANDBOX_STOP_STATUS: "1" }).status).toBe(0);
  expect(log()).toEqual(["compose stop control", "ps -aq --filter label=ofs.project=ofs-acme-engineering", "stop -t 10 c1 c2", "rm -f c1 c2", "compose down"]);
});

test("down with no sandboxes skips the removal", () => {
  expect(run(["down"], { FAKE_NO_SANDBOXES: "1" }).status).toBe(0);
  expect(log()).toEqual(["compose stop control", "ps -aq --filter label=ofs.project=ofs-acme-engineering", "compose down"]);
});

test("submit passes its arguments through unchanged", () => {
  run(["submit", "fix the  typo; rm -rf /"]);
  expect(log()).toEqual(["compose exec -T control ofs-ctl submit fix the  typo; rm -rf /"]);
});
