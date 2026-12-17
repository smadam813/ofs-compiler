export const CONTROL_BASE_IMAGE = "node:22-bookworm-slim";

/**
 * The control service's image: the bundle and the `ofs-ctl` command on the path.
 * It runs as root because Compose mounts the Docker socket into it and the socket's group differs between hosts.
 */
export function renderControlDockerfile(): string {
  return `FROM ${CONTROL_BASE_IMAGE}
WORKDIR /opt/ofs-control
COPY control/ /opt/ofs-control/
RUN printf '#!/bin/sh\\nexec node /opt/ofs-control/ctl.js "$@"\\n' > /usr/local/bin/ofs-ctl && chmod 755 /usr/local/bin/ofs-ctl
CMD ["node", "/opt/ofs-control/main.js"]
`;
}
