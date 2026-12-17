import { expect, test } from "vitest";
import { Diagnostics } from "../src/diagnostics.js";
import { loadFactoryTree } from "../src/load/tree.js";
import { resolveBlueprint } from "../src/resolve/blueprint.js";
import { resolveFactory } from "../src/resolve/index.js";
import { MINIMAL, writeTree } from "./helpers.js";

const tree = (files: Record<string, string | null>) => loadFactoryTree(writeTree(files), new Diagnostics());

test("blueprint is normalised", () => {
  const t = tree({
    "workers/dev/worker.md": "---\n---\nDev\n", "stages/build.md": "Build it.\n",
    "factory.yaml": MINIMAL["factory.yaml"] + `blueprint:
  worker: foreman
  start: { to: plan }
  stages:
    plan:
      worker: foreman
      displayName: Plan
      outputs: A plan.
      prompt: Make a plan.
      gates:
        signoff: { prompt: Approve?, outputs: yes or no }
        second: { when: It is risky., prompt: Sure?, outputs: yes or no }
      to:
        - { stage: work, when: Approved. }
        - { stage: end, when: Rejected. }
    work:
      worker: dev
      start: { to: build }
      stages:
        build: { worker: dev, inputs: The plan., prompt: { file: stages/build.md }, to: end }
      to: end
` });
  const bp = resolveBlueprint(t)!;
  expect(bp.worker).toBe("foreman"); expect(bp.start).toEqual([{ stage: "plan" }]);
  expect(bp.stages.plan).toEqual({ kind: "leaf", name: "plan", displayName: "Plan", worker: "foreman", outputs: "A plan.", prompt: "Make a plan.",
    gates: [{ name: "signoff", prompt: "Approve?", outputs: "yes or no" }, { name: "second", when: "It is risky.", prompt: "Sure?", outputs: "yes or no" }],
    to: [{ stage: "work", when: "Approved." }, { stage: "end", when: "Rejected." }] });
  const work = bp.stages.work; expect(work.kind).toBe("scope"); expect(work.to).toEqual([{ stage: "end" }]);
  if (work.kind === "scope") expect(work.scope.stages.build).toMatchObject({ kind: "leaf", worker: "dev", inputs: "The plan.", prompt: "Build it.\n", gates: [], to: [{ stage: "end" }] });
});
test("no blueprint resolves to null", () => expect(resolveBlueprint(tree({}))).toBeNull());
test("the resolved factory", () => {
  const f = resolveFactory(tree({
    "factory.yaml": 'schemaVersion: "0.2.0"\nname: mini\ndescription: Demo\nrepositories:\n  - { owner: acme, name: app }\n  - { owner: acme, name: docs, deferred: true }\nsecrets: [B, A]\nintegrations:\n  - { type: slack }\nworkerDefaults:\n  harness: { type: claude-code, model: m, auth: { source: secret, secretName: KEY } }\n  secrets: [C]\n',
    "automations/nightly/automation.md": "---\ntriggers:\n  - { provider: github, event: push }\n---\nGo\n",
    "webhooks/sentry.yaml": "secretName: S\n",
  }));
  expect(f).toMatchObject({ resolvedModelVersion: 1, specVersion: "0.2.0", name: "mini", description: "Demo", foreman: "foreman", blueprint: null, cloudProviders: null, warnings: [],
    repositories: [{ owner: "acme", name: "app", codeForge: "github", deferred: false }, { owner: "acme", name: "docs", codeForge: "github", deferred: true }],
    secretNames: ["A", "B", "C", "KEY"],
    declared: { automations: ["nightly"], webhooks: ["sentry"], scorers: [], benchmarks: [], integrations: ["slack"] } });
  expect(JSON.parse(JSON.stringify(f))).toEqual(f);   // plain JSON, no undefined-vs-missing surprises
});
test("deferred is resolved per forge", () => {
  const f = resolveFactory(tree({
    "factory.yaml": 'schemaVersion: "0.2.0"\nname: mini\ncodeForges: [github, gitlab]\nrepositories:\n  - { owner: a, name: x, codeForge: github }\n  - { owner: a, name: x, codeForge: gitlab, deferred: true }\n',
  }));
  expect(f.repositories).toEqual([{ owner: "a", name: "x", codeForge: "github", deferred: false }, { owner: "a", name: "x", codeForge: "gitlab", deferred: true }]);
});
test("a prompt file with a BOM and CRLF resolves like the clean file", () => {
  const t = tree({
    "stages/b.md": "\uFEFFBuild it.\r\n",
    "factory.yaml": MINIMAL["factory.yaml"] + "blueprint:\n  worker: foreman\n  start: { to: b }\n  stages:\n    b: { worker: foreman, prompt: { file: stages/b.md }, to: end }\n",
  });
  expect(resolveBlueprint(t)!.stages.b).toMatchObject({ prompt: "Build it.\n" });
});
test("names like __proto__ are kept as own keys", () => {
  const t = tree({
    "workers/__proto__/worker.md": "---\n---\nP\n", "runners/__proto__.yaml": "platform:\n  linux:\n    dockerImage: node:22\n",
    "factory.yaml": MINIMAL["factory.yaml"] + "blueprint:\n  worker: foreman\n  start: { to: __proto__ }\n  stages:\n    __proto__: { worker: foreman, prompt: p, to: end }\n",
  });
  expect(Object.keys(t.workers).sort()).toEqual(["__proto__", "foreman"]);
  expect(Object.keys(t.runners)).toEqual(["__proto__"]);
  const bp = resolveBlueprint(t)!;
  expect(Object.keys(bp.stages)).toEqual(["__proto__"]);
  expect(bp.stages["__proto__"]!.kind).toBe("leaf");
  const f = resolveFactory(t);
  expect(Object.keys(f.workers).sort()).toEqual(["__proto__", "foreman"]);
  expect(Object.keys(f.runners).sort()).toEqual(["__proto__", "ofsc-default"]);
  expect(Object.getPrototypeOf(f.workers)).toBe(Object.prototype);
});

test("a resolved automation", () => {
  const bp = "blueprint:\n  worker: foreman\n  start: { to: fix }\n  stages:\n    fix: { worker: foreman, prompt: p, to: end }\n";
  const f = resolveFactory(tree({
    "factory.yaml": MINIMAL["factory.yaml"]! + bp,
    "automations/fb/automation.md": "---\nstage: fix\ntriggers:\n  - { provider: github, event: pull_request_commented, filter: { labels: [factory] } }\n  - { provider: github, event: push }\n---\nGo\n\n",
    "automations/off/automation.md": "---\nenabled: false\nworker: foreman\nmodel: m\nsecrets: [S]\ntriggers:\n  - { provider: github, event: push }\n---\nX\n",
  }));
  expect(f.automations.fb).toEqual({ name: "fb", enabled: true, prompt: "Go", stage: "fix", overrides: [],
    triggers: [{ provider: "github", event: "pull_request_commented", filter: { labels: ["factory"] } }, { provider: "github", event: "push", filter: {} }] });
  expect(f.automations.off).toMatchObject({ enabled: false, worker: "foreman", overrides: ["model", "secrets"] });
});
