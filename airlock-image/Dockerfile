# syntax=docker/dockerfile:1.7
#
# AgEnFK Airlock base image (CGLAB-696): what an Airlock session's smolvm
# machine is made from, unless the org's policy or the repository names
# another. Published per release, multi-arch, to
# ghcr.io/cglab-public/agenfk-airlock-base:<version> (airlock-image.yml).
#
# Build context is the AGENFK MONOREPO ROOT: the agenfk CLI in the image is
# built from this checkout, so it is the version the tag names.
#
#     docker build -f airlock-image/Dockerfile -t agenfk-airlock-base:dev .
#
# Behind a TLS-inspecting proxy, hand its root CA to the steps that download,
# as a build secret (never written into a layer):
#
#     docker build --secret id=extra-ca,src=$NODE_EXTRA_CA_CERTS ...
#
# The session runs as the host user's uid, which has no passwd entry here:
# everything it runs is on PATH and readable by any user.

ARG NODE_IMAGE=node:22-bookworm-slim

# ── the agenfk CLI, packed from source ──────────────────────────────────────
FROM ${NODE_IMAGE} AS cli
WORKDIR /repo
# The whole checkout (.dockerignore drops node_modules and dist): npm ci needs
# every workspace's manifest, and a list of them would miss the next package.
COPY . .
RUN npm ci --no-audit --no-fund --ignore-scripts
RUN npm run build -w packages/core -w packages/telemetry -w packages/cli \
 && mkdir /packs \
 && npm pack -w packages/core -w packages/telemetry -w packages/cli --pack-destination /packs \
 && cd /packs && mv agenfk-core-*.tgz core.tgz && mv agenfk-telemetry-*.tgz telemetry.tgz && mv agenfk-cli-*.tgz cli.tgz

# ── the image ───────────────────────────────────────────────────────────────
FROM ${NODE_IMAGE}
ARG PI_VERSION=1.4.0
# The other client Airlock launches (agenfk airlock opencode): it runs from the image, as pi does.
ARG OPENCODE_VERSION=1.19.1
# Claude Code and Codex (GH-356: agenfk airlock claude|codex), from the image too. Codex is pinned to
# the release whose hook trust and login file the launcher was checked against (spike 2144721a).
ARG CLAUDE_CODE_VERSION=2.1.318
ARG CODEX_VERSION=0.163.0
ARG MONGOSH_VERSION=2.5.8
# Antigravity CLI (GH-428: agenfk airlock agy): Go ELF binary from official GCS tarballs,
# pinned to a release and per-arch SHA-512 (no install.sh / agy install).
ARG AGY_RELEASE=1.5.23-4790387785728000
ARG AGY_SHA512_AMD64=cc4e39f1b45ea810ffebb0616d0d411202462429078fc95bd70ca944f6d9845c55b07c2a768107b19460aa8b7cdd83ec6894d050d43eba56dcee36414ca88397
ARG AGY_SHA512_ARM64=88cae256113f33260a6bff218c23e69724f07d2e62a50637b0195b5082abd73e7d2189fde58ed7ee8d6014b1720e71feab529f9a3579ddc26834c3c9eeeaa4e3
# omp, Oh My Pi (GH-455: agenfk airlock omp): one self-contained program per architecture from its
# GitHub release, pinned with the SHA-256 of each.
ARG OMP_VERSION=19.8.6
ARG OMP_SHA256_AMD64=db61442cb892ff15771242432255121a56adc16f8204dbe0f4fd8dc042e36d14
ARG OMP_SHA256_ARM64=f10129bb10f23627e532d045ea83163c5e6d02ed6d9c2579377f43488cc2f1db

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates curl git openssh-client jq \
      postgresql-client default-mysql-client redis-tools \
      python3 python3-venv python3-pip \
      procps util-linux mount iptables \
 && rm -rf /var/lib/apt/lists/*

# pnpm and yarn through corepack, fetched now into a shared home: the session's
# user has no home of its own to fetch them into. pnpm 10: from 11 on, pnpm
# fetches a native binary into the user's own cache on its first run. The home
# is writable by everyone: a project whose packageManager pins another version
# has corepack fetch it there, as the session's user (the machine's only one).
ENV COREPACK_HOME=/usr/local/share/corepack COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN --mount=type=secret,id=extra-ca \
    if [ -s /run/secrets/extra-ca ]; then cat /etc/ssl/certs/ca-certificates.crt /run/secrets/extra-ca > /tmp/build-ca.pem; export CURL_CA_BUNDLE=/tmp/build-ca.pem NODE_EXTRA_CA_CERTS=/run/secrets/extra-ca; fi \
 && corepack enable \
 && corepack prepare pnpm@10 --activate \
 && corepack prepare yarn@1 --activate \
 && chmod -R a+rwX "$COREPACK_HOME" && rm -f /tmp/build-ca.pem

RUN --mount=type=secret,id=extra-ca \
    if [ -s /run/secrets/extra-ca ]; then cat /etc/ssl/certs/ca-certificates.crt /run/secrets/extra-ca > /tmp/build-ca.pem; export CURL_CA_BUNDLE=/tmp/build-ca.pem NODE_EXTRA_CA_CERTS=/run/secrets/extra-ca; fi \
 && npm install -g --no-audit --no-fund "@earendil-works/pi-coding-agent@${PI_VERSION}" "opencode-ai@${OPENCODE_VERSION}" \
      "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" "@openai/codex@${CODEX_VERSION}" \
 && npm cache clean --force && rm -f /tmp/build-ca.pem

# mongosh from MongoDB's own build: the npm package compiles native modules.
ARG TARGETARCH
RUN --mount=type=secret,id=extra-ca \
    if [ -s /run/secrets/extra-ca ]; then cat /etc/ssl/certs/ca-certificates.crt /run/secrets/extra-ca > /tmp/build-ca.pem; export CURL_CA_BUNDLE=/tmp/build-ca.pem NODE_EXTRA_CA_CERTS=/run/secrets/extra-ca; fi \
 && case "$TARGETARCH" in amd64) a=x64 ;; arm64) a=arm64 ;; *) echo "no mongosh for $TARGETARCH" >&2; exit 1 ;; esac \
 && curl -fsSL "https://downloads.mongodb.com/compass/mongosh-${MONGOSH_VERSION}-linux-${a}.tgz" | tar -xz -C /tmp \
 && install -m 755 /tmp/mongosh-${MONGOSH_VERSION}-linux-${a}/bin/mongosh /usr/local/bin/mongosh \
 && rm -rf /tmp/mongosh-* /tmp/build-ca.pem

# Antigravity CLI (agy) from Google's official multi-arch GCS tarballs, verified by SHA-512.
RUN --mount=type=secret,id=extra-ca \
    if [ -s /run/secrets/extra-ca ]; then cat /etc/ssl/certs/ca-certificates.crt /run/secrets/extra-ca > /tmp/build-ca.pem; export CURL_CA_BUNDLE=/tmp/build-ca.pem NODE_EXTRA_CA_CERTS=/run/secrets/extra-ca; fi \
 && case "$TARGETARCH" in \
      amd64) dir=linux-x64; file=cli_linux_x64.tar.gz; sha="$AGY_SHA512_AMD64" ;; \
      arm64) dir=linux-arm; file=cli_linux_arm64.tar.gz; sha="$AGY_SHA512_ARM64" ;; \
      *) echo "no agy for $TARGETARCH" >&2; exit 1 ;; \
    esac \
 && curl -fsSL "https://storage.googleapis.com/antigravity-public/antigravity-cli/${AGY_RELEASE}/${dir}/${file}" -o /tmp/agy.tar.gz \
 && printf '%s  /tmp/agy.tar.gz\n' "$sha" | sha512sum -c - \
 && mkdir -p /tmp/agy && tar -xzf /tmp/agy.tar.gz -C /tmp/agy antigravity \
 && install -m 755 /tmp/agy/antigravity /usr/local/bin/agy \
 && rm -rf /tmp/agy* /tmp/build-ca.pem

# omp (Oh My Pi) from its GitHub release, verified by SHA-256.
RUN --mount=type=secret,id=extra-ca \
    if [ -s /run/secrets/extra-ca ]; then cat /etc/ssl/certs/ca-certificates.crt /run/secrets/extra-ca > /tmp/build-ca.pem; export CURL_CA_BUNDLE=/tmp/build-ca.pem NODE_EXTRA_CA_CERTS=/run/secrets/extra-ca; fi \
 && case "$TARGETARCH" in \
      amd64) file=omp-linux-x64; sha="$OMP_SHA256_AMD64" ;; \
      arm64) file=omp-linux-arm64; sha="$OMP_SHA256_ARM64" ;; \
      *) echo "no omp for $TARGETARCH" >&2; exit 1 ;; \
    esac \
 && curl -fsSL "https://github.com/can1357/oh-my-pi/releases/download/v${OMP_VERSION}/${file}" -o /tmp/omp-bin \
 && printf '%s  /tmp/omp-bin\n' "$sha" | sha256sum -c - \
 && install -m 755 /tmp/omp-bin /usr/local/bin/omp \
 && rm -f /tmp/omp-bin /tmp/build-ca.pem

# The CLI and its workspace siblings, from their packs: @agenfk/* are not on npm.
COPY --from=cli /packs /tmp/packs
RUN --mount=type=secret,id=extra-ca \
    if [ -s /run/secrets/extra-ca ]; then cat /etc/ssl/certs/ca-certificates.crt /run/secrets/extra-ca > /tmp/build-ca.pem; export CURL_CA_BUNDLE=/tmp/build-ca.pem NODE_EXTRA_CA_CERTS=/run/secrets/extra-ca; fi \
 && mkdir -p /opt/agenfk && cd /opt/agenfk \
 && printf '%s' '{"private":true,"dependencies":{"@agenfk/cli":"file:/tmp/packs/cli.tgz","@agenfk/core":"file:/tmp/packs/core.tgz","@agenfk/telemetry":"file:/tmp/packs/telemetry.tgz"},"overrides":{"@agenfk/core":"file:/tmp/packs/core.tgz","@agenfk/telemetry":"file:/tmp/packs/telemetry.tgz"}}' > package.json \
 && npm install --omit=dev --no-audit --no-fund \
 && ln -s /opt/agenfk/node_modules/@agenfk/cli/bin/agenfk.js /usr/local/bin/agenfk \
 && rm -rf /tmp/packs /tmp/build-ca.pem && npm cache clean --force

LABEL org.opencontainers.image.source="https://github.com/cglab-public/agenfk" \
      org.opencontainers.image.description="AgEnFK Airlock base image: the smolvm machine an Airlock session runs in"
