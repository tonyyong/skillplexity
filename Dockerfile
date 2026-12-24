FROM node:24-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev || npm install --omit=dev

FROM node:24-bookworm-slim AS builder
WORKDIR /app
COPY package.json package-lock.json* tsconfig.json tsconfig.build.json ./
RUN npm ci || npm install
COPY src ./src
RUN npm run build

FROM node:24-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production PORT=8080 ENABLE_FILE_INSPECTION=false

COPY --from=deps /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY package.json ./
COPY config ./config
COPY web ./web
COPY data ./data

EXPOSE 8080
CMD ["node", "dist/server/index.js"]
