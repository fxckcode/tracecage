ARG BASE_IMAGE=tracecage/base
FROM ${BASE_IMAGE}
ARG CLAUDE_CODE_VERSION=2.1.357
USER root
RUN npm install -g "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" && npm cache clean --force
USER node
# Created here so a new auth volume inherits node ownership.
RUN mkdir -p /home/node/.claude
ENV CLAUDE_CONFIG_DIR=/home/node/.claude DISABLE_AUTOUPDATER=1
