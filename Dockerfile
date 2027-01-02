# TypeScript server image. The server runs from source on Node 24
# (native type stripping, the same `node cmd/api/main.ts` shape the
# entry tests and boot smoke exercise) with production node_modules
# beside it, rather than from a bundle:
#   - the only runtime dependency is pg (pure JavaScript), so
#     node_modules stays small and no bundler dependency exists in
#     the root package to pin for the image build;
#   - schema migrations are read as .sql files at runtime relative
#     to platform/node/migrations.ts, which assumes the repo layout
#     preserved below; a single-file bundle would break it. The
#     dashboard needs no layout: its build is embedded as a
#     generated TypeScript module (base64url map) that the
#     composition root imports on every runtime.
# No ee path is copied into the final image: the source stage prunes
# everything that is not runtime TypeScript/SQL/license text (Go
# originals, tests, testdata), and the dashboard stage contributes
# only the generated embedding module, never the dist tree. The
# release workflow's distribution gate still decides when this
# image may be published.

FROM --platform=$BUILDPLATFORM node:24-alpine AS dashboard-builder
WORKDIR /app/apps/dashboard
COPY apps/dashboard/package.json apps/dashboard/package-lock.json ./
RUN npm ci
COPY apps/dashboard ./
RUN npm run build
# Embed the built dashboard as the generated module the composition
# root statically imports (size budgets enforced by the generator).
# The dist tree itself never reaches the final image, and a stale
# generated file from the build context cannot leak in either:
# .dockerignore excludes it, so this in-image generation is the
# only source.
WORKDIR /app
COPY scripts/porting/generate-dashboard-assets.mjs ./scripts/porting/generate-dashboard-assets.mjs
RUN node scripts/porting/generate-dashboard-assets.mjs

# Production dependencies only (pg and its tree). Not pinned to
# BUILDPLATFORM: node_modules must match the target architecture if
# a native dependency ever joins the tree.
FROM node:24-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# Runtime source tree, pruned to what `node cmd/api/main.ts` loads:
# TypeScript sources, the migration .sql units read at boot, and
# license notices. Go originals (which import ee paths), test files,
# test helpers, and testdata never reach the final image.
FROM --platform=$BUILDPLATFORM node:24-alpine AS server-source
WORKDIR /app
COPY cmd ./cmd
COPY config ./config
COPY internal ./internal
COPY platform ./platform
COPY --from=dashboard-builder /app/internal/router/dashboard_assets.generated.ts ./internal/router/dashboard_assets.generated.ts
RUN find cmd config internal platform \
      \( -name testdata -o -name pgtest -o -name signingkeytest \) \
      -type d -prune -exec rm -rf {} + && \
    find cmd config internal platform -type f \
      ! -name '*.ts' ! -name '*.sql' ! -name 'LICENSE*' -delete && \
    find cmd config internal platform -type f \
      \( -name '*.test.ts' -o -name 'test_helpers.ts' \
         -o -name 'pgtest.ts' -o -name 'redisTestServer.ts' \) -delete && \
    find cmd config internal platform -type d -empty -delete

FROM node:24-alpine
# Stamped into the runtime because every cache key embeds the build
# version: without this the released image reports "development"
# forever, the keys never rotate, and a release that changes a
# cached payload's shape silently decodes the previous release's
# entries. Release CI passes the git tag as VERSION; it reaches the
# composition root as XPREM_VERSION (cmd/api/compose.ts
# versionFromEnv), and local builds keep "development", which is
# also what the local-cache bypass gates on.
ARG VERSION=development
ENV NODE_ENV=production \
    XPREM_VERSION=${VERSION}
LABEL org.opencontainers.image.title="xprem-ts" \
      org.opencontainers.image.description="Independent community TypeScript port of the open-source xprem server; not affiliated with, endorsed by, or sponsored by Mercure Technologies, and not an official xprem edition." \
      org.opencontainers.image.source="https://github.com/livewire-so/xprem-ts" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.version="${VERSION}"
# Fixed uid/gid so USER can be numeric below and volume ownership
# instructions (chown 100:101 / fsGroup: 101) stay stable across
# rebuilds. /app/updates and /app/sourcemaps are pre-created and
# chowned so the defaults of LOCAL_BUCKET_BASE_PATH (./updates) and
# LOCAL_SOURCEMAPS_BASE_PATH (./sourcemaps) stay writable without
# root. bash is kept for operator shells, as in the Go image.
RUN apk add --no-cache bash && \
    addgroup -S -g 101 ota && adduser -S -u 100 -G ota ota && \
    mkdir -p /app/updates /app/sourcemaps && \
    chown ota:ota /app/updates /app/sourcemaps
WORKDIR /app
# package.json carries "type": "module", which the .ts entry point
# relies on; node_modules is the production-only tree from deps.
COPY --from=deps /app/package.json ./package.json
COPY --from=deps /app/node_modules ./node_modules
COPY --from=server-source /app/cmd ./cmd
COPY --from=server-source /app/config ./config
COPY --from=server-source /app/internal ./internal
COPY --from=server-source /app/platform ./platform
COPY LICENSE.md ./LICENSE.md
COPY THIRD_PARTY_NOTICES.md ./THIRD_PARTY_NOTICES.md
# Numeric UID:GID (not "ota") so Kubernetes can verify
# runAsNonRoot: true without requiring an explicit runAsUser in
# every pod spec. /hc answers 200 from bind (boot phase) and /ready
# flips to 200 once composition completes; the Helm probes key off
# that contract, so no HEALTHCHECK duplicates it here.
USER 100:101
EXPOSE 3000
CMD ["node", "cmd/api/main.ts"]
