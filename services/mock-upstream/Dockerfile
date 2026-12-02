FROM node:22-alpine AS builder
WORKDIR /app

COPY package.json tsconfig.base.json ./
COPY services/mock-upstream/package.json services/mock-upstream/

RUN npm install --workspace=@gateway/mock-upstream --include-workspace-root

COPY services/mock-upstream services/mock-upstream
RUN npm --workspace=@gateway/mock-upstream run build

FROM node:22-alpine
WORKDIR /app

ENV NODE_ENV=production
COPY --from=builder /app/package.json /app/
COPY --from=builder /app/node_modules /app/node_modules
COPY --from=builder /app/services/mock-upstream/package.json /app/services/mock-upstream/
COPY --from=builder /app/services/mock-upstream/dist /app/services/mock-upstream/dist

WORKDIR /app/services/mock-upstream
EXPOSE 9000
CMD ["node", "dist/server.js"]
