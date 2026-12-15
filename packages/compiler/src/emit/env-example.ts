import type { ResolvedFactory } from "@ofsc/shared";

const FIXED = ["OFS_MODEL_BASE_URL", "OFS_MODEL_API_KEY", "GITHUB_TOKEN"];

/** Renders .env.example: every value the operator must supply, blank. */
export function renderEnvExample(f: ResolvedFactory): string {
  const secrets = [...new Set(f.secretNames)].filter((n) => !FIXED.includes(n)).sort();
  return [
    "# Fill in every value, then save this file as .env.",
    "# Model server address as seen from a container, e.g. http://host.docker.internal:8000",
    "OFS_MODEL_BASE_URL=",
    "# Sent to the model server; a placeholder is fine for a local server.",
    "OFS_MODEL_API_KEY=",
    "# Clones repositories, pushes branches and opens pull requests; scope it to one repository.",
    "GITHUB_TOKEN=",
    ...(secrets.length > 0 ? ["# Secrets declared by the factory"] : []),
    ...secrets.map((n) => `${n}=`),
    "",
  ].join("\n");
}
