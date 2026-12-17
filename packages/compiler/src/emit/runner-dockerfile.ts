import { DEFAULT_RUNNER, type ResolvedRunner } from "@ofsc/shared";

const GITHUB_CLI_VERSION = "2.62.0";

/** The image whose Node runtime and npm install the agent. Its node binary is copied into the runner image. */
export const AGENT_NODE_IMAGE = "node:22-bookworm-slim";

/** SHA-256 of the GitHub CLI release tarballs, from gh_2.62.0_checksums.txt, keyed by dpkg architecture. */
export const GITHUB_CLI_SHA256: Record<"amd64" | "arm64", string> = {
  amd64: "41c8b0698ad3003cb5c44bde672a1ffd5f818595abd80162fbf8cc999418446a",
  arm64: "a165413209aab98bfb1db9629b97bc9c59778d38bb7378a33a0363cf822e7965",
};

const PLATFORMS: Record<string, string> = { x86_64: "linux/amd64", aarch64: "linux/arm64" };

/** Renders a runner image: the runner's base image plus git, the GitHub CLI, the agent, `ofs-reply` and a non-root user.
 * The agent is installed in a separate stage and brings its own Node binary, so the base image needs no Node.
 * setupCommands are not included: the runtime runs them at every sandbox start, in the workspace. */
export function renderRunnerDockerfile(r: ResolvedRunner): string {
  const platform = r.arch !== undefined && PLATFORMS[r.arch] !== undefined ? `--platform=${PLATFORMS[r.arch]} ` : "";
  const lines = [
    `FROM ${platform}${AGENT_NODE_IMAGE} AS agent`,
    "WORKDIR /opt/ofs-agent",
    "COPY --from=runtime agent/ /opt/ofs-agent/",
    "RUN npm install --omit=dev --no-audit --no-fund \\",
    ' && cp "$(command -v node)" /opt/ofs-agent/node',
    "",
    `FROM ${platform}${r.image ?? DEFAULT_RUNNER.image}`,
    "# Needs GNU coreutils (env -0) and bash; libstdc++6 is what the copied node binary links against.",
    "",
    "ARG GH_VERSION=" + GITHUB_CLI_VERSION,
    "",
    "USER root",
    "RUN command -v apt-get >/dev/null || { echo \"ofsc: runner base images must be Debian or Ubuntu\" >&2; exit 1; } \\",
    " && apt-get update \\",
    " && apt-get install -y --no-install-recommends git ca-certificates curl bash libstdc++6 \\",
    " && rm -rf /var/lib/apt/lists/*",
    "",
    "RUN set -eu; \\",
    "  arch=\"$(dpkg --print-architecture)\"; \\",
    "  case \"$arch\" in \\",
    `    amd64) sum=${GITHUB_CLI_SHA256.amd64} ;; \\`,
    `    arm64) sum=${GITHUB_CLI_SHA256.arm64} ;; \\`,
    "    *) echo \"ofsc: no pinned GitHub CLI checksum for architecture $arch\" >&2; exit 1 ;; \\",
    "  esac; \\",
    "  name=\"gh_${GH_VERSION}_linux_${arch}\"; \\",
    "  curl -fsSL -o \"/tmp/$name.tar.gz\" \"https://github.com/cli/cli/releases/download/v${GH_VERSION}/$name.tar.gz\"; \\",
    "  echo \"$sum  /tmp/$name.tar.gz\" | sha256sum -c -; \\",
    "  tar -xzf \"/tmp/$name.tar.gz\" -C /tmp \"$name/bin/gh\"; \\",
    "  install -m 0755 \"/tmp/$name/bin/gh\" /usr/local/bin/gh; \\",
    "  rm -rf \"/tmp/$name\" \"/tmp/$name.tar.gz\"",
    "",
    "COPY --from=agent /opt/ofs-agent /opt/ofs-agent",
    "# Fails the build, not every sandbox start, when the base image's C library is too old for this node.",
    "RUN /opt/ofs-agent/node --version",
    String.raw`RUN printf '#!/bin/sh\nexec /opt/ofs-agent/node /opt/ofs-agent/reply.js "$@"\n' > /usr/local/bin/ofs-reply && chmod 0755 /usr/local/bin/ofs-reply`,
    "",
    "RUN useradd --create-home ofs",
    "RUN mkdir -p /ofs/run && chown -R ofs /ofs",
    "WORKDIR /ofs",
    "USER ofs",
    "ENTRYPOINT []",
    'CMD ["/opt/ofs-agent/node", "/opt/ofs-agent/agent.js"]',
  ];
  return lines.join("\n") + "\n";
}
