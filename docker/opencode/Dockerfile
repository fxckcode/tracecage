ARG BASE_IMAGE=tracecage/base
FROM ${BASE_IMAGE}
ARG OPENCODE_VERSION=1.19.6
USER root
# The postinstall runs with HOME=/home/node, so ownership is restored afterwards. The auth
# directory is created here so a new volume inherits it.
RUN npm install -g "opencode-ai@${OPENCODE_VERSION}" \
  && npm cache clean --force \
  && mkdir -p /home/node/.local/share/opencode /home/node/.config/opencode \
  && chown -R node:node /home/node
USER node
ENV OPENCODE_DISABLE_AUTOUPDATE=1
