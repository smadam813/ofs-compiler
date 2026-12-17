import type { ResolvedEdge, ResolvedGate, ResolvedLeafStage, ResolvedScope, ResolvedScopeStage, ResolvedStage } from "@ofsc/shared";

// Constrained answers: JSON Schema objects handed to the harness as a structured-output format.
export const GATE_WHEN_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: { applies: { type: "boolean" }, reason: { type: "string" } },
  required: ["applies", "reason"],
  additionalProperties: false,
};

export const GATE_ANSWER_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: { satisfied: { type: "boolean" }, followUp: { type: "string" } },
  required: ["satisfied", "followUp"],
  additionalProperties: false,
};

export function transitionSchema(edges: ResolvedEdge[]): Record<string, unknown> {
  return {
    type: "object",
    properties: { target: { type: "string", enum: [...edges.map((e) => e.stage), "none"] }, reason: { type: "string" } },
    required: ["target", "reason"],
    additionalProperties: false,
  };
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function asGateWhen(v: unknown): { applies: boolean; reason: string } | null {
  if (!isObject(v) || typeof v["applies"] !== "boolean" || typeof v["reason"] !== "string") return null;
  return { applies: v["applies"], reason: v["reason"] };
}

export function asGateAnswer(v: unknown): { satisfied: boolean; followUp: string } | null {
  if (!isObject(v) || typeof v["satisfied"] !== "boolean" || typeof v["followUp"] !== "string") return null;
  return { satisfied: v["satisfied"], followUp: v["followUp"] };
}

export function asTransition(v: unknown, edges: ResolvedEdge[]): { target: string; reason: string } | null {
  if (!isObject(v) || typeof v["target"] !== "string" || typeof v["reason"] !== "string") return null;
  const target = v["target"];
  if (target !== "none" && !edges.some((e) => e.stage === target)) return null;
  return { target, reason: v["reason"] };
}

const edgeLine = (e: ResolvedEdge): string => (e.when ? `${e.stage} (when: ${e.when})` : `${e.stage} (always)`);

export function outline(scope: ResolvedScope): string {
  const lines: string[] = [];
  lines.push("Where work starts:");
  for (const e of scope.start) lines.push(`- ${edgeLine(e)}`);
  lines.push("", "Stages:");
  for (const s of Object.values(scope.stages)) {
    const kind = s.kind === "scope" ? "nested scope, with its own stages not listed here" : "single stage";
    lines.push(`- ${s.name}, staffed by ${s.worker} (${kind})`);
    lines.push(s.to.length ? `  Leads to: ${s.to.map(edgeLine).join("; ")}` : "  Leads to: nothing");
  }
  return lines.join("\n");
}

export function rootOpening(taskPrompt: string, scope: ResolvedScope): string {
  return [
    "You are driving this task. This is the task you were given:",
    "",
    taskPrompt,
    "",
    "The work is organised as the stages below. The control service, not you, picks the next stage. It will ask you questions when a choice has to be made, and it will pass you the results of stages that finish. Do not start the stages yourself.",
    "",
    outline(scope),
  ].join("\n");
}

export function nestedOpening(stage: ResolvedScopeStage, brief: string): string {
  return [
    `You are driving the stage "${stage.name}", which is made of smaller stages. This is your brief:`,
    "",
    brief,
    "",
    "The control service, not you, picks the next stage inside it. It will ask you questions when a choice has to be made, and it will pass you the results of stages that finish.",
    "",
    outline(stage.scope),
  ].join("\n");
}

export function stageTurn(stage: ResolvedLeafStage, brief: string | null): string {
  const parts: string[] = [stage.prompt, ""];
  if (brief !== null) parts.push("Your brief:", "", brief, "");
  else if (stage.inputs) parts.push("Your inputs:", "", stage.inputs, "");
  if (stage.outputs) {
    parts.push(
      "When you are done, end your reply with exactly these outputs and nothing after them:",
      "",
      stage.outputs,
    );
  }
  return parts.join("\n").trimEnd();
}

export function briefRequest(stage: ResolvedStage): string {
  return [
    `The stage "${stage.name}" is next, staffed by ${stage.worker}. It needs these inputs: ${stage.inputs ?? "none declared"}.`,
    "Write a brief for it, using what you know from this conversation. The reader works in a separate checkout and cannot see this conversation.",
    stage.kind === "scope" || !stage.inputs
      ? "So include everything it needs: what to do, what has been decided, and where to find any files or branches."
      // A worker follows its brief over its stage, so a brief must not repeat or contradict how the stage is done.
      : "So include every one of these inputs in full, copied where you have the text, and where to find any files or branches. If the stage has run before, also say in full why it runs again: what was found, asked for or failed. The reader also gets the stage's own instructions, which you have not seen. Give it the facts, and leave how to do the stage to those instructions.",
  ].join("\n");
}

export function scopeReport(stage: ResolvedScopeStage): string {
  return [
    `The stage "${stage.name}" is finished. Write its result for the stage that follows.`,
    `The result must contain: ${stage.outputs ?? "a summary of what was done"}.`,
  ].join("\n");
}

export function childResult(stage: ResolvedStage, output: string): string {
  return [`The stage "${stage.name}", staffed by ${stage.worker}, has finished. Its output:`, "", output].join("\n");
}

export function gateWhenQuestion(stage: ResolvedStage, gate: ResolvedGate): string {
  return [
    `Before the stage "${stage.name}" completes, the gate "${gate.name}" may apply. It applies when: ${gate.when ?? "always"}.`,
    `Does it apply now? Answer with whether it applies, and the reason.`,
  ].join("\n");
}

export function gateAnswerQuestion(gate: ResolvedGate, question: string, answer: string): string {
  return [
    `You asked the human this question at the gate "${gate.name}":`,
    "",
    question,
    "",
    "The human answered:",
    "",
    answer,
    "",
    `The gate needs: ${gate.outputs}.`,
    "Is the gate satisfied? If not, say what you still need to ask in the follow-up. If it is, leave the follow-up empty.",
  ].join("\n");
}

export function transitionQuestion(from: string, edges: ResolvedEdge[]): string {
  const lines = [`The stage "${from}" is finished. Which stage comes next? The choices, in order:`];
  for (const e of edges) lines.push(`- ${e.stage}: ${e.when ?? "no condition"}`);
  lines.push("", 'Answer with one of these stage names and a reason. If no condition holds, answer "none".');
  return lines.join("\n");
}

export function routedNote(stage: string): string {
  return `A human has moved this task to the stage "${stage}". Carry on from there.`;
}
