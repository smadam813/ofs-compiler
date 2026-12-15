import { DEFAULT_RUNNER, type ResolvedRunner } from "@ofsc/shared";

const GITHUB_CLI_VERSION = "2.62.0";

const PLATFORMS: Record<string, string> = { x86_64: "linux/amd64", aarch64: "linux/arm64" };

/** Renders a runner image: the runner's base image plus git, the GitHub CLI and a non-root user. */
export function renderRunnerDockerfile(r: ResolvedRunner): string {
  const platform = r.arch !== undefined && PLATFORMS[r.arch] !== undefined ? `--platform=${PLATFORMS[r.arch]} ` : "";
  const lines = [
    `FROM ${platform}${r.image ?? DEFAULT_RUNNER.image}`,
    "",
    "ARG GH_VERSION=" + GITHUB_CLI_VERSION,
    "",
    "RUN apt-get update \\",
    " && apt-get install -y --no-install-recommends git ca-certificates curl \\",
    " && rm -rf /var/lib/apt/lists/*",
    "",
    "RUN arch=\"$(dpkg --print-architecture)\" \\",
    " && curl -fsSL \"https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_${arch}.tar.gz\" \\",
    "  | tar -xzO \"gh_${GH_VERSION}_linux_${arch}/bin/gh\" > /usr/local/bin/gh \\",
    " && chmod 0755 /usr/local/bin/gh",
    "",
  ];
  for (const cmd of r.setupCommands) lines.push(`RUN ${cmd.replace(/\r?\n/g, " \\\n")}`);
  if (r.setupCommands.length > 0) lines.push("");
  lines.push(
    "RUN useradd --create-home ofs",
    "RUN mkdir -p /ofs && chown ofs /ofs",
    "WORKDIR /ofs",
    "USER ofs",
  );
  return lines.join("\n") + "\n";
}
