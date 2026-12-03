FROM oven/bun:1.4-alpine AS build
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY tsconfig.json ./
COPY src ./src
RUN bun run build && rm -rf node_modules && bun install --frozen-lockfile --production

FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production
# Set by scripts/deploy.sh; without them /api/version falls back to package.json and "unknown".
ARG RUNVERSE_VERSION=""
ARG RUNVERSE_COMMIT=""
ENV RUNVERSE_VERSION=$RUNVERSE_VERSION RUNVERSE_COMMIT=$RUNVERSE_COMMIT
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
RUN mkdir /data && chown node:node /data
USER node
EXPOSE 3000
CMD ["node", "--disable-warning=ExperimentalWarning", "dist/server.js"]
