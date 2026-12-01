FROM node:24-bookworm-slim AS base

WORKDIR /app

COPY package.json package-lock.json ./

FROM base AS development
RUN npm ci --include=dev

FROM base AS runtime
RUN npm ci --omit=dev

COPY main.js db.js healthcheck.js openapi.yaml ./
COPY src/ ./src/
COPY frontend/ ./frontend/

CMD ["node", "main.js"]
