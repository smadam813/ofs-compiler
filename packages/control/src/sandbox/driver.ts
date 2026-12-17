import type { ResolvedRunner } from "@ofsc/shared";

/** A driver could not create, start, stop or remove a sandbox or its volume. */
export class SandboxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SandboxError";
  }
}

export interface SandboxSpec {
  name: string;
  /**
   * Names the run the sandbox and its volume belong to: the same for every sandbox of one run, different for any other
   * run, also one of another database. A volume of this name that another owner left is not reused.
   */
  owner: string;
  runner: ResolvedRunner;
  env: Record<string, string>;
}

export interface SandboxDriver {
  /** A running sandbox on this run's volume, made from this spec; creates or recreates as needed. */
  ensure(spec: SandboxSpec): Promise<void>;
  /** Each of stop, destroy and deleteVolume is a no-op when there is nothing to act on. */
  stop(name: string): Promise<void>;
  /** Removes the sandbox, keeps the volume. */
  destroy(name: string): Promise<void>;
  deleteVolume(name: string): Promise<void>;
}

/** The one rule for a run's sandbox (and volume) name. */
export const sandboxName = (taskId: number, runId: number): string => `t${taskId}-r${runId}`;

export class MemorySandboxDriver implements SandboxDriver {
  specs: SandboxSpec[] = [];
  private states = new Map<string, "running" | "stopped">();
  private volumes = new Set<string>();

  async ensure(spec: SandboxSpec): Promise<void> {
    this.specs.push(spec);
    this.states.set(spec.name, "running");
    this.volumes.add(spec.name);
  }
  async stop(name: string): Promise<void> {
    if (this.states.has(name)) this.states.set(name, "stopped");
  }
  async destroy(name: string): Promise<void> {
    this.states.delete(name);
  }
  async deleteVolume(name: string): Promise<void> {
    this.volumes.delete(name);
  }
  state(name: string): "running" | "stopped" | "none" {
    return this.states.get(name) ?? "none";
  }
  hasVolume(name: string): boolean {
    return this.volumes.has(name);
  }
}
