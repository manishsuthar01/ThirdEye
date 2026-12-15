# Stage 1: Build TypeScript inside the monorepo context
FROM node:20-alpine AS builder

WORKDIR /app

# Enable pnpm
RUN corepack enable && corepack prepare pnpm@9.15.0 --activate

# Copy monorepo manifests and root configurations
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json tsconfig.base.json ./
COPY packages/types ./packages/types
COPY packages/analysis ./packages/analysis
COPY apps/scanner-runner ./apps/scanner-runner

# Install dependencies and build TypeScript into dist/
RUN pnpm --filter @thirdeye/scanner-runner --filter @thirdeye/analysis install --frozen-lockfile
RUN pnpm --filter @thirdeye/scanner-runner build
RUN cp -RL /app/apps/scanner-runner/node_modules/typescript /app/typescript-runtime

# Stage 2: Hardened Runtime Container
FROM node:20-alpine AS runner

# Install dependencies, Trivy, and OpenGrep standalone binary
COPY apps/scanner-runner/install-binaries.sh /tmp/install-binaries.sh
RUN apk add --no-cache curl bash git ca-certificates coreutils \
    && sed -i 's/\r$//' /tmp/install-binaries.sh \
    && sh /tmp/install-binaries.sh musllinux

# Create dedicated unprivileged non-root user (UID 10001) with home directory
RUN addgroup -g 10001 thirdeye \
    && adduser -D -u 10001 -G thirdeye -h /home/thirdeye thirdeye

# Pre-initialize scanner caches during build (while network is available)
# so the container works fully offline at runtime (--network none)
USER thirdeye
ENV HOME=/home/thirdeye TRIVY_CACHE_DIR=/home/thirdeye/.cache/trivy
RUN trivy image --download-db-only \
    && opengrep --version

# Switch back to root to copy application files
USER root
WORKDIR /app
ENV NODE_ENV=production

# Copy preloaded rulesets into /rules
COPY apps/scanner-runner/rules /rules

# Copy compiled JavaScript from builder
COPY --from=builder /app/apps/scanner-runner/dist ./dist
COPY --from=builder /app/typescript-runtime ./node_modules/typescript
COPY --from=builder /app/apps/scanner-runner/package.json ./package.json

RUN chmod -R a+rX,go-w /app /rules

# Drop privileges permanently to non-root user
USER 10001:10001

ENTRYPOINT ["node", "dist/apps/scanner-runner/src/index.js"]
