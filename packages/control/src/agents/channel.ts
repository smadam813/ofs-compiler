import type { SetupStep, TurnEvent, TurnFailureKind } from "@ofsc/shared";
import type { Run } from "../records.js";

// What an agent connection may make the control service keep. A worker holding its run token can send anything, so
// each of these bounds what one run can put in the store and in memory.
// The agent cuts to the three shared limits before it sends; they are enforced again here, because a worker need not.
export { AGENT_MESSAGE_MAX_BYTES, EVENT_TEXT_LIMIT, RESULT_TEXT_LIMIT } from "@ofsc/shared";
/** At most this many stream events are logged per turn; the rest are dropped, with one event saying so. */
export const TURN_EVENT_LIMIT = 2000;

export type TurnPurpose = "stage" | "brief" | "gate_when" | "gate_answer" | "transition" | "scope_report";

export interface TurnRequest {
  purpose: TurnPurpose;
  stage: string;
  prompt: string;
  sessionId: string | null;
  schema: Record<string, unknown> | null;
  maxTurns: number;
}

export type TurnOutcome =
  | { ok: true; sessionId: string; text: string; structured: unknown }
  | { ok: false; sessionId: string | null; kind: TurnFailureKind | "timeout" | "setup" | "disconnected"; message: string };

export class SetupError extends Error {
  constructor(public readonly step: SetupStep | "connect", message: string) {
    super(message);
    this.name = "SetupError";
  }
}

export interface AgentChannel {
  /**
   * Resolves when the run's agent has reported ready. Rejects with SetupError on setup_failed or after timeoutMs.
   * Aborting the signal rejects promptly, with any error: the caller checks its signal.
   */
  waitReady(run: Run, timeoutMs: number, signal?: AbortSignal): Promise<void>;
  /** Never rejects: every failure is an outcome. Aborting the signal cancels the turn and gives kind "cancelled". */
  turn(run: Run, req: TurnRequest, onEvent: (e: TurnEvent) => void, signal: AbortSignal): Promise<TurnOutcome>;
}
