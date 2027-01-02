# syntax=docker/dockerfile:1@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
# Production dependencies are pure JS/TS with no native addons, so install once on the build platform.
FROM --platform=$BUILDPLATFORM node:26.15.1-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS deps
ARG BROAM_VERSION=""
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/broam-hook/package.json packages/broam-hook/package.json
COPY packages/kiroshi-plugin-broam/package.json packages/kiroshi-plugin-broam/package.json
RUN npm install --global --allow-scripts=pnpm "$(node -p 'require("./package.json").packageManager')" \
    && pnpm install --prod --frozen-lockfile \
    && if [ -n "${BROAM_VERSION}" ]; then \
      node -e 'const fs=require("node:fs");const m=JSON.parse(fs.readFileSync("package.json","utf8"));m.version=process.argv[1];fs.writeFileSync("package.json",`${JSON.stringify(m,null,2)}\n`);' "${BROAM_VERSION}"; \
    fi

FROM --platform=$BUILDPLATFORM node:26.15.1-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS kynes
ARG TARGETARCH
WORKDIR /tmp
COPY scripts/install-kynes.mjs ./install-kynes.mjs
RUN KYNES_PLATFORM=linux KYNES_ARCH="${TARGETARCH}" node ./install-kynes.mjs /usr/local/bin/kynes

FROM node:26.15.1-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214
ARG BROAM_VERSION=""
ARG BROAM_REVISION=""

LABEL org.opencontainers.image.title="Broam" \
      org.opencontainers.image.description="Subscription usage management system that works with T3 Code" \
      org.opencontainers.image.source="https://github.com/wyrd-company/broam" \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.version="${BROAM_VERSION}" \
      org.opencontainers.image.revision="${BROAM_REVISION}"

RUN groupadd --gid 10001 broam \
    && useradd --uid 10001 --gid 10001 --home-dir /data --shell /usr/sbin/nologin --no-create-home broam \
    && mkdir -p /data /etc/broam /etc/ssl/certs \
    && chown 10001:10001 /data \
    && chmod 0700 /data

WORKDIR /app
COPY --from=kynes /usr/local/bin/kynes /usr/local/bin/kynes
COPY --from=deps /app/package.json ./package.json
COPY --from=deps /app/node_modules ./node_modules
COPY src ./src
COPY docs/specifications ./docs/specifications
COPY scripts/healthcheck.mjs ./scripts/healthcheck.mjs
COPY LICENSE ./LICENSE
RUN find /app/src -name '*.test.ts' -delete

VOLUME ["/data"]
EXPOSE 8420

USER 10001:10001
WORKDIR /data

# The health check resolves listen-address from /etc/broam/config.yml (or BROAM_CONFIG) and
# BROAM_* environment variables, matching broam serve. Command-line flags passed to the
# container are not seen by the health check; configure the container via file or environment.
HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "/app/scripts/healthcheck.mjs"]

ENTRYPOINT ["node", "/app/src/main.ts"]
CMD ["serve"]
