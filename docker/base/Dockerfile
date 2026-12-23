# Common layer for every agent sandbox image. No host paths and no docker.sock are ever mounted.
FROM node:24-bookworm-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl git \
  && rm -rf /var/lib/apt/lists/*
# Writable by the unprivileged user; new named volumes inherit this ownership.
RUN mkdir -p /workspace /tracecage/out /tracecage/inject \
  && chown -R node:node /workspace /tracecage
USER node
ENV HOME=/home/node
WORKDIR /workspace
