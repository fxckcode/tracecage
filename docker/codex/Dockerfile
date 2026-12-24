ARG BASE_IMAGE=tracecage/base
FROM ${BASE_IMAGE}
ARG CODEX_VERSION=0.180.0
USER root
RUN npm install -g "@openai/codex@${CODEX_VERSION}" && npm cache clean --force
USER node
# Created here so a new auth volume inherits node ownership.
RUN mkdir -p /home/node/.codex
ENV CODEX_HOME=/home/node/.codex
