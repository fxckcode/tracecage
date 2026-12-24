ARG BASE_IMAGE=tracecage/base
FROM ${BASE_IMAGE}
ARG AGY_BASE=https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.3-6436761342181376
ARG TARGETARCH=amd64
USER root
RUN set -eu; \
  case "${TARGETARCH}" in \
    amd64) file=linux-x64/cli_linux_x64.tar.gz; sha=f54007ef7aaafea36535459780c4450f86bf37c402503a87d880363645400eab63fda19fcf2deb55e451bbf901968ece1590e648a91e43be3ac072314ce1104f ;; \
    arm64) file=linux-arm/cli_linux_arm64.tar.gz; sha=2dfabab22d081f94d9b6abfddd2a06dc2afacbd64fc13889d128f644c1cdc1742db510351c38925a12d1f5da2c7c9bab5ce88f938df62517d8205e4e25b741a6 ;; \
    *) echo "unsupported architecture ${TARGETARCH}" >&2; exit 1 ;; \
  esac; \
  curl -fsSL "${AGY_BASE}/${file}" -o /tmp/agy.tar.gz; \
  echo "${sha}  /tmp/agy.tar.gz" | sha512sum -c -; \
  mkdir /tmp/agy; tar -xzf /tmp/agy.tar.gz -C /tmp/agy; \
  install -m 0755 "$(find /tmp/agy -type f -perm -u+x | head -n1)" /usr/local/bin/agy; \
  rm -rf /tmp/agy /tmp/agy.tar.gz
# Created here so a new auth volume inherits node ownership.
RUN mkdir -p /home/node/.gemini/config && chown -R node:node /home/node
USER node
ENV AGY_CLI_DISABLE_AUTO_UPDATE=true
RUN agy --version
