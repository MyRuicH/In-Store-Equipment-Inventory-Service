FROM node:24-bookworm-slim

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY main.js db.js healthcheck.js openapi.yaml ./
COPY src/ ./src/
COPY frontend/ ./frontend/

CMD ["node", "main.js"]
