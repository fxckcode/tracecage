# Common layer for every agent sandbox image. No host paths and no docker.sock are ever mounted.
FROM oven/bun:1.3.12 AS bun
FROM node:24-bookworm-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl git \
  && rm -rf /var/lib/apt/lists/*
# Stdio MCP servers may be written for either runtime.
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
# Writable by the unprivileged user; new named volumes inherit this ownership.
RUN mkdir -p /workspace /tracecage/out /tracecage/inject \
  && chown -R node:node /workspace /tracecage
USER node
ENV HOME=/home/node
WORKDIR /workspace
