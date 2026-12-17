FROM --platform=linux/arm64 node:22-bookworm-slim AS agent
WORKDIR /opt/ofs-agent
COPY --from=runtime agent/ /opt/ofs-agent/
RUN npm install --omit=dev --no-audit --no-fund \
 && cp "$(command -v node)" /opt/ofs-agent/node

FROM --platform=linux/arm64 node:22-bookworm
# Needs GNU coreutils (env -0) and bash; libstdc++6 is what the copied node binary links against.

ARG GH_VERSION=2.62.0

USER root
RUN command -v apt-get >/dev/null || { echo "ofsc: runner base images must be Debian or Ubuntu" >&2; exit 1; } \
 && apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates curl bash libstdc++6 \
 && rm -rf /var/lib/apt/lists/*

RUN set -eu; \
  arch="$(dpkg --print-architecture)"; \
  case "$arch" in \
    amd64) sum=41c8b0698ad3003cb5c44bde672a1ffd5f818595abd80162fbf8cc999418446a ;; \
    arm64) sum=a165413209aab98bfb1db9629b97bc9c59778d38bb7378a33a0363cf822e7965 ;; \
    *) echo "ofsc: no pinned GitHub CLI checksum for architecture $arch" >&2; exit 1 ;; \
  esac; \
  name="gh_${GH_VERSION}_linux_${arch}"; \
  curl -fsSL -o "/tmp/$name.tar.gz" "https://github.com/cli/cli/releases/download/v${GH_VERSION}/$name.tar.gz"; \
  echo "$sum  /tmp/$name.tar.gz" | sha256sum -c -; \
  tar -xzf "/tmp/$name.tar.gz" -C /tmp "$name/bin/gh"; \
  install -m 0755 "/tmp/$name/bin/gh" /usr/local/bin/gh; \
  rm -rf "/tmp/$name" "/tmp/$name.tar.gz"

COPY --from=agent /opt/ofs-agent /opt/ofs-agent
# Fails the build, not every sandbox start, when the base image's C library is too old for this node.
RUN /opt/ofs-agent/node --version
RUN printf '#!/bin/sh\nexec /opt/ofs-agent/node /opt/ofs-agent/reply.js "$@"\n' > /usr/local/bin/ofs-reply && chmod 0755 /usr/local/bin/ofs-reply

RUN useradd --create-home ofs
RUN mkdir -p /ofs/run && chown -R ofs /ofs
WORKDIR /ofs
USER ofs
ENTRYPOINT []
CMD ["/opt/ofs-agent/node", "/opt/ofs-agent/agent.js"]
