import { expect, test } from "vitest";
import { Diagnostics } from "../src/diagnostics.js";
import { loadFactoryTree } from "../src/load/tree.js";
import { checkResources } from "../src/validate/resources.js";
import { validateSchemas } from "../src/validate/schema.js";
import { errorCodes, MINIMAL, writeTree } from "./helpers.js";

const F = MINIMAL["factory.yaml"]!;
const W = (fm: string) => `---\n${fm}---\nBody\n`;
const BP = "blueprint:\n  worker: foreman\n  start: { to: a }\n  stages:\n    a: { worker: foreman, prompt: p, to: end }\n";
const run = (files: Record<string, string | null>): string[] => {
  const d = new Diagnostics();
  const t = loadFactoryTree(writeTree(files), d);
  validateSchemas(t, d);
  checkResources(t, d);
  return errorCodes(d.items);
};

const A = (fm: string) => ({ "automations/x/automation.md": `---\n${fm}---\nGo.\n` });
const TR = "triggers:\n  - { provider: github, event: issue_labeled }\n";
const S = (fm: string, body = "Rubric.\n") => `---\n${fm}---\n${body}`;
const LABELS = "labels:\n  - { value: good, score: 1 }\n  - { value: bad, score: 0 }\npassingScore: 0.5\n";
const rows: [string, Record<string, string | null>, string[]][] = [
  ["automation: defaults to foreman", A(TR), []],
  ["automation: unknown worker", A(TR + "worker: ghost\n"), ["OFS130"]],
  ["automation: stage without blueprint", A(TR + "stage: a\n"), ["OFS131"]],
  ["automation: unknown stage", { "factory.yaml": F + BP, ...A(TR + "stage: zz\n") }, ["OFS131"]],
  ["automation: known stage", { "factory.yaml": F + BP, ...A(TR + "stage: a\n") }, []],
  ["automation: two unnamed schedules", A("triggers:\n  - { provider: schedule, event: cron_fired, schedule: { cron: '0 * * * *' } }\n  - { provider: schedule, event: cron_fired, schedule: { cron: '5 * * * *' } }\n"), ["OFS132"]],
  ["automation: one unnamed and one named schedule", A("triggers:\n  - { provider: schedule, event: cron_fired, schedule: { cron: '0 * * * *' } }\n  - { provider: schedule, event: cron_fired, schedule: { name: late, cron: '5 * * * *' } }\n"), []],
  ["webhook: ordinary delivery header", { "webhooks/w.yaml": "secretName: S\ndeliveryIdHeader: X-Delivery-Id\n" }, []],
  ["webhook: credential header", { "webhooks/w.yaml": "secretName: S\ndeliveryIdHeader: Authorization\n" }, ["OFS140"]],
  ["webhook: credential header, other case", { "webhooks/w.yaml": "secretName: S\ndeliveryIdHeader: cookie\n" }, ["OFS140"]],
  ["webhook: not a header name", { "webhooks/w.yaml": "secretName: S\ndeliveryIdHeader: 'bad header:'\n" }, ["OFS140"]],
  ["scorer: valid, by worker", { "scorers/q/scorer.md": S("name: Q\nworkers: [foreman]\n" + LABELS) }, []],
  ["scorer: empty body", { "scorers/q/scorer.md": S("name: Q\nscopeMode: task\n" + LABELS, "  \n") }, ["OFS150"]],
  ["scorer: unknown worker", { "scorers/q/scorer.md": S("name: Q\nworkers: [ghost]\n" + LABELS) }, ["OFS151"]],
  ["scorer: stages without blueprint", { "scorers/q/scorer.md": S("name: Q\nstages: [a]\n" + LABELS) }, ["OFS151"]],
  ["scorer: duplicate name", { "scorers/q/scorer.md": S("name: Q\nscopeMode: task\n" + LABELS), "scorers/r/scorer.md": S("name: Q\nscopeMode: task\n" + LABELS) }, ["OFS152"]],
  ["scorer: duplicate label value", { "scorers/q/scorer.md": S("name: Q\nscopeMode: task\nlabels:\n  - { value: x, score: 1 }\n  - { value: x, score: 0 }\npassingScore: 0.5\n") }, ["OFS153"]],
  ["scorer: no failing label", { "scorers/q/scorer.md": S("name: Q\nscopeMode: task\nlabels:\n  - { value: a, score: 1 }\n  - { value: b, score: 0.9 }\npassingScore: 0.5\n") }, ["OFS153"]],
  ["scorer: no passing label", { "scorers/q/scorer.md": S("name: Q\nscopeMode: task\nlabels:\n  - { value: a, score: 0.1 }\n  - { value: b, score: 0.2 }\npassingScore: 0.5\n") }, ["OFS153"]],
  ["benchmark: valid", { "benchmarks/b/suite.yaml": "name: B\nworker: foreman\ntasks: [t1]\n", "benchmarks/b/tasks/t1.yaml": "title: T\nprompt: p\nsuccessCriteria: s\n" }, []],
  ["benchmark: duplicate suite name", { "benchmarks/b/suite.yaml": "name: B\nscopeMode: task\n", "benchmarks/c/suite.yaml": "name: B\nscopeMode: task\n" }, ["OFS161"]],
  ["benchmark: unknown worker", { "benchmarks/b/suite.yaml": "name: B\nworker: ghost\n" }, ["OFS162"]],
  ["benchmark: stage without blueprint", { "benchmarks/b/suite.yaml": "name: B\nstage: a\n" }, ["OFS162"]],
  ["benchmark: listed task has no file", { "benchmarks/b/suite.yaml": "name: B\nscopeMode: task\ntasks: [t1]\n" }, ["OFS163"]],
  ["benchmark: task file not listed", { "benchmarks/b/suite.yaml": "name: B\nscopeMode: task\n", "benchmarks/b/tasks/t1.yaml": "title: T\nprompt: p\nsuccessCriteria: s\n" }, ["OFS163"]],
  ["benchmark: duplicate configuration name", { "benchmarks/b/suite.yaml": "name: B\nscopeMode: task\nconfigurations:\n  - { name: c }\n  - { name: c }\n" }, ["OFS164"]],
  ["benchmark: configuration names unknown worker", { "benchmarks/b/suite.yaml": "name: B\nscopeMode: task\nconfigurations:\n  - name: c\n    workers:\n      - { worker: ghost, model: m }\n" }, ["OFS164"]],
  ["hook: repository not in the factory", { "factory.yaml": F + "hooks:\n  - { format: cursor, path: .cursor, repository: { owner: acme, name: other } }\n" }, ["OFS170"]],
  ["hook: repository path with ..", { "factory.yaml": F + "hooks:\n  - { format: cursor, path: ../x, repository: { owner: acme, name: app } }\n" }, ["OFS171"]],
  ["hook: repository path absolute", { "factory.yaml": F + "hooks:\n  - { format: cursor, path: /etc/hooks, repository: { owner: acme, name: app } }\n" }, ["OFS171"]],
  ["hook: no repository and relative path", { "factory.yaml": F + "hooks:\n  - { format: cursor, path: hooks }\n" }, ["OFS171"]],
  ["hook: valid on a worker", { "workers/dev/worker.md": W("hooks:\n  - { format: cursor, path: .cursor, repository: { owner: acme, name: app } }\n") }, []],
];
test.each(rows)("%s", (_n, files, expected) => expect(run(files)).toEqual(expected));

// Schema errors do not stop these checks, so every kind must survive values of the wrong type.
test("wrong-typed values do not throw", () => {
  const files: Record<string, string | null> = {
    "factory.yaml": F + "hooks: nope\nblueprint: 7\n",
    "workers/dev/worker.md": W("hooks: [1, { path: 3, repository: 4 }]\n"),
    "automations/x/automation.md": "---\nworker: [1]\nstage: {}\ntriggers: [5, { schedule: 1 }, { schedule: [] }, { schedule: { name: 3 } }]\n---\nGo.\n",
    "webhooks/w.yaml": "deliveryIdHeader: [1]\n",
    "scorers/q/scorer.md": "---\nname: [1]\nworkers: 5\nstages: [1, {}]\nlabels: [1, { value: [], score: x }, null]\npassingScore: high\n---\n",
    "scorers/r/scorer.md": "---\nlabels: 3\nstages: x\n---\n",
    "benchmarks/b/suite.yaml": "name: 4\nworker: []\nstage: 3\ntasks: [1, {}]\nconfigurations: [1, { name: [], workers: [3, { worker: {} }] }, { workers: 9 }]\n",
    "benchmarks/c/suite.yaml": "tasks: x\nconfigurations: y\n",
  };
  expect(() => run(files)).not.toThrow();
});
test("OFS132 counts name: null as unnamed", () => {
  expect(run(A("triggers:\n  - { provider: schedule, event: cron_fired, schedule: { cron: '0 * * * *', name: null } }\n  - { provider: schedule, event: cron_fired, schedule: { cron: '5 * * * *' } }\n"))).toContain("OFS132");
});
