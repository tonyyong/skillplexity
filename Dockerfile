FROM node:24-bookworm-slim AS builder
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev || npm install --omit=dev

FROM node:24-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production PORT=8080 ENABLE_PACKAGE_DOWNLOAD=false ENABLE_FILE_INSPECTION=false

COPY --from=builder /app/node_modules ./node_modules
COPY package.json ./
COPY config ./config
COPY src ./src
COPY web ./web
COPY data ./data

EXPOSE 8080
CMD ["/app/node_modules/.bin/tsx", "src/server/index.ts"]
