FROM node:22-alpine AS builder
WORKDIR /app

ARG VITE_API_BASE_URL=http://localhost:8080
ARG VITE_ADMIN_SECRET=dev-admin-secret
ARG VITE_MOCK_UPSTREAM_URL=http://localhost:9000

ENV VITE_API_BASE_URL=$VITE_API_BASE_URL
ENV VITE_ADMIN_SECRET=$VITE_ADMIN_SECRET
ENV VITE_MOCK_UPSTREAM_URL=$VITE_MOCK_UPSTREAM_URL

COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY services/gateway/package.json services/gateway/
COPY services/mock-upstream/package.json services/mock-upstream/
COPY apps/dashboard/package.json apps/dashboard/

RUN npm ci --workspace=@gateway/shared --workspace=@gateway/dashboard --include-workspace-root --no-audit --no-fund

COPY packages/shared packages/shared
COPY apps/dashboard apps/dashboard

RUN npm --workspace=@gateway/shared run build && npm --workspace=@gateway/dashboard run build

FROM nginx:alpine
COPY apps/dashboard/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=builder /app/apps/dashboard/dist /usr/share/nginx/html
EXPOSE 80
CMD ["nginx", "-g", "daemon off;"]
