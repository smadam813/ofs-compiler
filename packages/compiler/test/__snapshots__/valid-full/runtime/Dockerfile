FROM node:22-bookworm-slim
WORKDIR /opt/ofs-control
COPY control/ /opt/ofs-control/
RUN printf '#!/bin/sh\nexec node /opt/ofs-control/ctl.js "$@"\n' > /usr/local/bin/ofs-ctl && chmod 755 /usr/local/bin/ofs-ctl
CMD ["node", "/opt/ofs-control/main.js"]
