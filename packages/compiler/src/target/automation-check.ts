import { filterProblems, isFeedbackAutomation } from "@ofsc/shared";
import type { ResolvedFactory } from "@ofsc/shared";
import type { Diagnostics } from "../diagnostics.js";

const AUTOMATION_KEYS = "`repos`, `labels` and `authors`, each a list or `{ in: [...] }`";

/**
 * Reports OFS215 to OFS217 for the filters of the enabled automations that start from pull request feedback.
 * Returns the sorted names of the enabled automations that do not run, for OFS250.
 */
export function checkAutomations(f: ResolvedFactory, diags: Diagnostics): string[] {
  const notRun: string[] = [];
  for (const name of Object.keys(f.automations).sort()) {
    const a = f.automations[name]!;
    if (!a.enabled) continue;
    if (!isFeedbackAutomation(a, f)) { notRun.push(name); continue; }
    const file = `automations/${name}/automation.md`;
    for (const p of filterProblems(a, f)) {
      const at = `/triggers/${p.trigger}/filter`;
      if (p.kind === "unsupported") {
        diags.error("OFS215", file, `Automation "${name}" has a filter the runtime cannot apply: "${p.key}". Only ${AUTOMATION_KEYS} are supported, and ignoring a filter would start work it excludes.`, { path: `${at}/${p.key}` });
      } else if (p.kind === "missing") {
        diags.error("OFS216", file, `Automation "${name}" needs a non-empty "${p.key}" filter: without it, anyone could direct a worker that holds a write token.`, { path: at });
      } else {
        const declared = f.repositories.filter((r) => r.codeForge === "github").map((r) => `${r.owner}/${r.name}`);
        diags.error("OFS217", file, `Automation "${name}" filters on the repository "${p.value}", which the factory does not declare; declared: ${declared.join(", ") || "none"}.`, { path: `${at}/repos` });
      }
    }
  }
  return notRun;
}
