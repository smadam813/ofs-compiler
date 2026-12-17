import type { HarnessConfig, TurnEvent, TurnFailureKind } from "@ofsc/shared";
import { SetupFailure } from "../setup.js";
import { createClaudeCode } from "./claude-code.js";

export interface HarnessTurn {
  prompt: string; sessionId: string | null; schema: Record<string, unknown> | null;
  maxTurns: number; signal: AbortSignal;
}
export type HarnessResult =
  | { ok: true; sessionId: string; text: string; structured: unknown }
  | { ok: false; sessionId: string | null; kind: TurnFailureKind; message: string };

export interface Harness {
  /** Never rejects: every failure comes back as a result with ok false. */
  runTurn(turn: HarnessTurn, onEvent: (e: TurnEvent) => void): Promise<HarnessResult>;
}

export interface HarnessContext {
  config: HarnessConfig; cwd: string; configDir: string; pluginDir: string | null;
  baseEnv: Record<string, string>; modelBaseUrl: string; modelApiKey: string;
  /** Replaces the run's secret values; the harness applies it to each event's text before cutting it, and to a result's text or message. */
  redact: (text: string) => string;
}

export function createHarness(ctx: HarnessContext): Harness {
  if (ctx.config.type !== "claude-code") {
    throw new SetupFailure("harness", `unsupported harness type "${ctx.config.type}"; only "claude-code" is available`);
  }
  return createClaudeCode(ctx);
}
