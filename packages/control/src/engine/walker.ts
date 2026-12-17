import type { ResolvedEdge, ResolvedLeafStage, ResolvedScopeStage } from "@ofsc/shared";
import type { Limits } from "../config.js";
import { driverOf, scopeAt, stageAt } from "../model.js";
import type { FactoryModel } from "../model.js";
import {
  GATE_ANSWER_SCHEMA, GATE_WHEN_SCHEMA, asGateAnswer, asGateWhen, asTransition, gateAnswerQuestion, gateWhenQuestion, briefRequest, childResult, nestedOpening, rootOpening, scopeReport, stageTurn, transitionQuestion, transitionSchema,
} from "../prompts.js";
import { scopeKey } from "../records.js";
import type { Cursor, Phase, Run, Task, TaskStatus, Visit } from "../records.js";
import { TurnBlocked, TurnCancelled, TurnFailed } from "../runs.js";
import type { RunService } from "../runs.js";
import type { Store } from "../store/store.js";

export interface WalkerDeps { store: Store; runs: RunService; model: FactoryModel; limits: Limits }

const START: Cursor = { scope: [], stage: "start", phase: "transition", gate: 0 };

/** One pass's view of the task: the dependencies, the task id and the caller's signal. */
interface Pass { deps: WalkerDeps; taskId: number; signal: AbortSignal }

type PhaseHandler = (p: Pass, task: Task, cursor: Cursor) => Promise<void>;

/** One function per phase. */
const PHASES: Record<Phase, PhaseHandler> = {
  enter,
  gates,
  awaiting,
  transition,
};

/** Walks a running task until its status is no longer "running". Never throws for a task-level problem. */
export async function walk(deps: WalkerDeps, taskId: number, signal: AbortSignal): Promise<void> {
  const p: Pass = { deps, taskId, signal };
  for (;;) {
    if (signal.aborted) return;
    const task = await deps.store.getTask(taskId);
    if (!task || task.status !== "running") return;
    try {
      if (task.cursor === null) await begin(p, task);
      else await PHASES[task.cursor.phase](p, task, task.cursor);
    } catch (e) {
      if (e instanceof TurnCancelled) return;
      if (e instanceof TurnBlocked) { await halt(p, "blocked", e.message); continue; }
      if (e instanceof TurnFailed) { await halt(p, "failed", e.message); continue; }
      throw e;
    }
  }
}

// --- phases ---

/** A task with no cursor: the root driver receives the task and the outline, then the task enters its own stage, or stands before the root's start edges. */
async function begin(p: Pass, task: Task): Promise<void> {
  const driver = await driverRun(p, []);
  await p.deps.runs.note(driver, rootOpening(task.prompt, p.deps.model.root));
  await moveTo(p, task.stage === null ? START : { scope: [], stage: task.stage, phase: "enter", gate: 0 });
}

async function enter(p: Pass, _task: Task, cursor: Cursor): Promise<void> {
  const { model, runs } = p.deps;
  const stage = stageAt(model, cursor.scope, cursor.stage);
  const driver = await driverRun(p, cursor.scope);

  // A stage that has its output but no edge was finished by a pass that was interrupted before the cursor moved: finish that pass.
  const done = await latestVisit(p, scopeKey(cursor.scope), stage.name);
  if (done && done.output !== null && done.edge === null) {
    if (stage.kind === "leaf" && stage.worker !== driver.worker) await runs.note(driver, childResult(stage, done.output));
    await moveTo(p, { ...cursor, phase: "gates", gate: 0 });
    return;
  }

  const visit = await findOrCreateVisit(p, cursor.scope, stage.name);
  if (!visit) return;

  if (stage.kind === "scope") {
    const brief = await briefFor(p, driver, visit, stage);
    const inner = [...cursor.scope, stage.name];
    await runs.note(await driverRun(p, inner), nestedOpening(stage, brief));
    await moveTo(p, { scope: inner, stage: "start", phase: "transition", gate: 0 });
    return;
  }

  if (stage.worker === driver.worker) {
    const { text } = await runs.ask(driver, { purpose: "stage", stage: stage.name, prompt: stageTurn(stage, null) }, p.signal);
    await finishVisit(p, visit, text);
  } else {
    const brief = await briefFor(p, driver, visit, stage);
    const child = await runs.runFor(p.taskId, cursor.scope, stage.worker);
    const { text } = await runs.ask(child, { purpose: "stage", stage: stage.name, prompt: stageTurn(stage, brief) }, p.signal);
    await finishVisit(p, visit, text);
    await runs.note(driver, childResult(stage, text));
  }
  await moveTo(p, { ...cursor, phase: "gates", gate: 0 });
}

/** The gate at the cursor's index: skipped when its condition does not hold, otherwise opened for a human, and the task waits. */
async function gates(p: Pass, _task: Task, cursor: Cursor): Promise<void> {
  const { model, store, runs } = p.deps;
  const stage = stageAt(model, cursor.scope, cursor.stage);
  const def = stage.gates[cursor.gate];
  if (!def) { await moveTo(p, { ...cursor, phase: "transition", gate: 0 }); return; }

  const visit = await latestVisit(p, scopeKey(cursor.scope), cursor.stage);
  if (!visit) throw new Error(`no visit of stage ${cursor.stage} in scope [${cursor.scope.join(", ")}] to put a gate on`);

  if (def.when !== undefined) {
    const { value } = await runs.ask(await driverRun(p, cursor.scope), {
      purpose: "gate_when", stage: cursor.stage, prompt: gateWhenQuestion(stage, def),
      schema: GATE_WHEN_SCHEMA, check: asGateWhen,
    }, p.signal);
    if (!value.applies) { await moveTo(p, { ...cursor, gate: cursor.gate + 1 }); return; }
  }

  // An interrupted earlier pass may already have recorded this gate.
  let gate = await store.openGate(p.taskId);
  if (!gate || gate.stage !== cursor.stage || gate.name !== def.name || gate.visitId !== visit.id) {
    gate = await store.createGate({
      taskId: p.taskId, visitId: visit.id, stage: cursor.stage, name: def.name, question: def.prompt, context: visit.output ?? "",
    });
  }
  if (!gate.announced) {
    await store.appendEvent(p.taskId, "gate.opened", { gateId: gate.id, scope: scopeKey(cursor.scope), stage: cursor.stage, name: def.name });
    await store.updateGate(gate.id, { announced: true });
  }
  await moveTo(p, { ...cursor, phase: "awaiting" });
  await wait(p);
}

/** The human's latest answer is judged by the driver: a satisfying one closes the gate, any other leaves it open with a follow-up question. */
async function awaiting(p: Pass, _task: Task, cursor: Cursor): Promise<void> {
  const { model, store } = p.deps;
  const gate = await store.openGate(p.taskId);
  // A gate is recorded before the cursor says "awaiting", so no open gate means it was closed and the cursor write was lost.
  if (!gate) { await moveTo(p, { ...cursor, phase: "gates", gate: cursor.gate + 1 }); return; }
  // Only an answer that was not yet judged is judged.
  if (gate.answers.length <= gate.judged) { await wait(p); return; }
  const answer = gate.answers[gate.answers.length - 1]!;

  const def = stageAt(model, cursor.scope, cursor.stage).gates[cursor.gate];
  if (!def) throw new Error(`stage ${cursor.stage} has no gate at index ${cursor.gate}`);
  const driver = await driverRun(p, cursor.scope);
  const { value } = await p.deps.runs.ask(driver, {
    purpose: "gate_answer", stage: cursor.stage, prompt: gateAnswerQuestion(def, gate.question, answer),
    schema: GATE_ANSWER_SCHEMA, check: asGateAnswer,
  }, p.signal);

  if (value.satisfied) {
    await store.updateGate(gate.id, { status: "closed", judged: gate.answers.length });
    await store.appendEvent(p.taskId, "gate.closed", { gateId: gate.id });
    await moveTo(p, { ...cursor, phase: "gates", gate: cursor.gate + 1 });
    return;
  }
  const followUp = p.deps.runs.redactorFor(driver)(value.followUp);
  await store.updateGate(gate.id, { judged: gate.answers.length, ...(followUp !== "" ? { question: followUp } : {}) });
  await wait(p);
}

async function transition(p: Pass, _task: Task, cursor: Cursor): Promise<void> {
  const { model, store } = p.deps;
  const key = scopeKey(cursor.scope);
  const fromStart = cursor.stage === "start";
  const edges = fromStart ? scopeAt(model, cursor.scope).start : stageAt(model, cursor.scope, cursor.stage).to;
  const visit = fromStart ? null : await latestVisit(p, key, cursor.stage);
  if (!fromStart && !visit) throw new Error(`no visit of stage ${cursor.stage} in scope [${cursor.scope.join(", ")}] to leave`);

  // A pass repeated after the edge was recorded follows that edge without asking again.
  let target = visit?.edge ?? null;
  if (target === null) {
    const chosen = await chooseEdge(p, cursor, edges);
    if (chosen.target === "none") {
      await halt(p, "blocked", `stage ${cursor.stage} has no next stage: ${chosen.reason}`);
      return;
    }
    target = chosen.target;
    if (visit) await store.updateVisit(visit.id, { edge: target });
    await store.appendEvent(p.taskId, "transition", {
      scope: key, from: cursor.stage, to: target, ...(chosen.reason !== undefined ? { reason: chosen.reason } : {}),
    });
  }

  if (target !== "end") { await moveTo(p, { scope: cursor.scope, stage: target, phase: "enter", gate: 0 }); return; }
  if (cursor.scope.length > 0) { await leaveScope(p, cursor.scope); return; }

  await setStatus(p, "done", null, visit?.output ?? null);
  await p.deps.runs.destroyAll(p.taskId);
}

// --- steps ---

async function chooseEdge(p: Pass, cursor: Cursor, edges: ResolvedEdge[]): Promise<{ target: string; reason?: string }> {
  const only = edges.length === 1 ? edges[0] : undefined;
  if (only && only.when === undefined) return { target: only.stage };
  const driver = await driverRun(p, cursor.scope);
  const { value } = await p.deps.runs.ask(driver, {
    purpose: "transition", stage: cursor.stage, prompt: transitionQuestion(cursor.stage, edges),
    schema: transitionSchema(edges), check: (v) => asTransition(v, edges),
  }, p.signal);
  // The reason is the model's own text, stored in the event log and possibly in the task's status.
  return { target: value.target, reason: p.deps.runs.redactorFor(driver)(value.reason) };
}

/** The nested scope reached end: its driver reports the wrapper's outputs, which go to the parent driver. */
async function leaveScope(p: Pass, scope: string[]): Promise<void> {
  const { model, runs } = p.deps;
  const parent = scope.slice(0, -1);
  const wrapper = stageAt(model, parent, scope[scope.length - 1]!);
  if (wrapper.kind !== "scope") throw new Error(`stage ${wrapper.name} in scope [${parent.join(", ")}] is not a nested scope`);
  const visit = await latestVisit(p, scopeKey(parent), wrapper.name);
  if (!visit) throw new Error(`no visit of stage ${wrapper.name} in scope [${parent.join(", ")}] to report on`);
  let report = visit.output;
  if (report === null) {
    ({ text: report } = await runs.ask(await driverRun(p, scope), { purpose: "scope_report", stage: wrapper.name, prompt: scopeReport(wrapper) }, p.signal));
    await finishVisit(p, visit, report);
  }
  await runs.note(await driverRun(p, parent), childResult(wrapper, report));
  await moveTo(p, { scope: parent, stage: wrapper.name, phase: "gates", gate: 0 });
}

async function briefFor(p: Pass, driver: Run, visit: Visit, stage: ResolvedLeafStage | ResolvedScopeStage): Promise<string> {
  if (visit.brief !== null) return visit.brief;
  const { text } = await p.deps.runs.ask(driver, { purpose: "brief", stage: stage.name, prompt: briefRequest(stage) }, p.signal);
  await p.deps.store.updateVisit(visit.id, { brief: text });
  return text;
}

/** Reuses the stage's latest visit while it has neither output nor edge (a route closes a visit with an edge); otherwise checks both limits and creates the next one, or blocks the task. */
async function findOrCreateVisit(p: Pass, scope: string[], stage: string): Promise<Visit | null> {
  const { store, limits } = p.deps;
  const key = scopeKey(scope);
  const all = await store.listVisits(p.taskId);
  const mine = all.filter((v) => v.scopeKey === key && v.stage === stage);
  const latest = mine[mine.length - 1];
  if (latest && latest.output === null && latest.edge === null) return latest;

  const where = scope.length ? `stage ${stage} in scope ${key}` : `stage ${stage}`;
  if (mine.length >= limits.visitsPerStage) {
    await halt(p, "blocked", `${where} reached the limit of ${limits.visitsPerStage} visits per stage (OFS_MAX_VISITS_PER_STAGE)`);
    return null;
  }
  if (all.length >= limits.visitsPerTask) {
    await halt(p, "blocked", `entering ${where} would pass the limit of ${limits.visitsPerTask} stage visits per task (OFS_MAX_VISITS_PER_TASK)`);
    return null;
  }
  const visit = await store.createVisit(p.taskId, key, stage);
  await store.appendEvent(p.taskId, "stage.entered", { scope: key, stage, n: visit.n });
  return visit;
}

async function finishVisit(p: Pass, visit: Visit, output: string): Promise<void> {
  await p.deps.store.updateVisit(visit.id, { output });
  await p.deps.store.appendEvent(p.taskId, "stage.finished", { scope: visit.scopeKey, stage: visit.stage, n: visit.n });
}

async function latestVisit(p: Pass, key: string, stage: string): Promise<Visit | null> {
  const mine = (await p.deps.store.listVisits(p.taskId)).filter((v) => v.scopeKey === key && v.stage === stage);
  return mine[mine.length - 1] ?? null;
}

function driverRun(p: Pass, scope: string[]): Promise<Run> {
  const d = driverOf(p.deps.model, scope);
  return p.deps.runs.runFor(p.taskId, d.scope, d.worker);
}

async function moveTo(p: Pass, cursor: Cursor): Promise<void> {
  await p.deps.store.updateTask(p.taskId, { cursor });
}

/** Blocked or failed: the task stops where it is and every sandbox of the task is stopped. */
async function halt(p: Pass, status: "blocked" | "failed", reason: string): Promise<void> {
  await setStatus(p, status, reason);
  await p.deps.runs.stopAll(p.taskId);
}

/** The task waits for a human: every sandbox of the task is stopped. */
async function wait(p: Pass): Promise<void> {
  await setStatus(p, "waiting", null);
  await p.deps.runs.stopAll(p.taskId);
}

async function setStatus(p: Pass, status: TaskStatus, reason: string | null, result?: string | null): Promise<void> {
  await p.deps.store.updateTask(p.taskId, { status, reason, ...(result !== undefined ? { result } : {}) });
  await p.deps.store.appendEvent(p.taskId, "task.status", { status, ...(reason !== null ? { reason } : {}) });
}
