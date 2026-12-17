export type WorkerRole = "foreman" | "triage" | "spec" | "implement" | "review" | "verify" | "custom";
export interface RepoRef { owner: string; name: string; codeForge: string }
export interface ResolvedRepository extends RepoRef { deferred: boolean }
export type HarnessAuth = { source: "environment" } | { source: "secret"; secretName: string };
export interface HarnessExtensions { contextTokens?: number; autoCompactPercent?: number; tools?: string[] }
export interface ResolvedHarness { type: string; model: string; reasoningLevel?: string; auth: HarnessAuth; extensions: HarnessExtensions }
export interface McpServer { command?: string; args?: string[]; env?: Record<string, string>; url?: string; headers?: Record<string, string> }
export interface NetworkPolicy { allowedHosts?: string[]; deniedHosts?: string[] }
export interface HookSource { format: string; path: string; repository?: RepoRef; strict: boolean; onAsk: "deny" | "fail_run"; allowDeferred: boolean }
export interface ResolvedSkill { name: string; path: string }   // path relative to the emitted folder
export interface ResolvedWorker {
  name: string; role: WorkerRole; description?: string; prompt: string;
  harness: ResolvedHarness; runner: string;
  secrets: string[]; mcpServers: Record<string, McpServer>;
  networkPolicy: NetworkPolicy | null; hooks: HookSource[];
  requiredRepos: RepoRef[]; skills: ResolvedSkill[];
}
export interface ResolvedRunner {
  name: string; os: "linux" | "macos" | "windows"; arch?: "x86_64" | "aarch64";
  image?: string; macVersion?: string; vcpus?: number; memoryGb?: number;
  setupCommands: string[]; computerUse: boolean; registryCredentialSecretName?: string;
}
export interface ResolvedEdge { stage: string; when?: string }     // stage may be "end"
export interface ResolvedGate { name: string; when?: string; prompt: string; outputs: string }
interface StageCommon { name: string; displayName?: string; description?: string; worker: string; inputs?: string; outputs?: string; gates: ResolvedGate[]; to: ResolvedEdge[] }
export interface ResolvedLeafStage extends StageCommon { kind: "leaf"; prompt: string }
export interface ResolvedScopeStage extends StageCommon { kind: "scope"; scope: ResolvedScope }
export type ResolvedStage = ResolvedLeafStage | ResolvedScopeStage;
export interface ResolvedScope { worker: string; start: ResolvedEdge[]; stages: Record<string, ResolvedStage> }
export interface ResolvedTrigger { provider: string; event: string; filter: Record<string, unknown> }   // filter is {} when absent
export interface ResolvedAutomation {
  name: string; enabled: boolean; prompt: string; stage?: string; worker?: string;
  overrides: string[];            // sorted names of the override keys it sets: model, harness, runner, secrets, mcpServers, requiredRepos
  triggers: ResolvedTrigger[];
}
export interface ResolvedWarning { code: string; message: string; file?: string }
export interface ResolvedFactory {
  resolvedModelVersion: 1; specVersion: "0.2.0";
  name: string; description?: string;
  repositories: ResolvedRepository[];
  foreman: string;
  workers: Record<string, ResolvedWorker>;
  runners: Record<string, ResolvedRunner>;       // every declared runner, plus DEFAULT_RUNNER when a worker needs it
  blueprint: ResolvedScope | null;
  automations: Record<string, ResolvedAutomation>;
  secretNames: string[];                         // sorted union: top-level secrets, every worker's secrets, every harness secretName
  cloudProviders: unknown | null;
  declared: { automations: string[]; webhooks: string[]; scorers: string[]; benchmarks: string[]; integrations: string[] };
  warnings: ResolvedWarning[];
}
