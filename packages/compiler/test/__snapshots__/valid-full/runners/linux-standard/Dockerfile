FROM --platform=linux/arm64 node:22-bookworm

ARG GH_VERSION=2.62.0

USER root
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates curl \
 && rm -rf /var/lib/apt/lists/*

RUN arch="$(dpkg --print-architecture)" \
 && curl -fsSL "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_${arch}.tar.gz" \
  | tar -xzO "gh_${GH_VERSION}_linux_${arch}/bin/gh" > /usr/local/bin/gh \
 && chmod 0755 /usr/local/bin/gh

RUN useradd --create-home ofs
RUN mkdir -p /ofs/run && chown -R ofs /ofs
WORKDIR /ofs
USER ofs
