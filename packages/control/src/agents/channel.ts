import type { SetupStep, TurnEvent, TurnFailureKind } from "@ofsc/shared";
import type { Run } from "../records.js";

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
