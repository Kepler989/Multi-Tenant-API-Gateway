FROM node:22-alpine AS builder
WORKDIR /app

COPY package.json tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY services/gateway/package.json services/gateway/

RUN npm install --workspace=@gateway/shared --workspace=@gateway/service --include-workspace-root

COPY packages/shared packages/shared
COPY services/gateway services/gateway

RUN npm --workspace=@gateway/shared run build && npm --workspace=@gateway/service run build

FROM node:22-alpine
WORKDIR /app

ENV NODE_ENV=production
COPY --from=builder /app/package.json /app/
COPY --from=builder /app/node_modules /app/node_modules
COPY --from=builder /app/packages/shared/package.json /app/packages/shared/
COPY --from=builder /app/packages/shared/dist /app/packages/shared/dist
COPY --from=builder /app/services/gateway/package.json /app/services/gateway/
COPY --from=builder /app/services/gateway/dist /app/services/gateway/dist

WORKDIR /app/services/gateway
EXPOSE 8080
CMD ["sh", "-c", "node dist/db/migrate.js && node dist/db/seed.js && node dist/server.js"]
