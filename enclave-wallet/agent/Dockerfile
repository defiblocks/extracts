FROM node:20-slim AS builder
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci
COPY tsconfig.json ./
COPY src/ src/
RUN npm run build

FROM node:20-slim
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci --production && npm cache clean --force
COPY --from=builder /app/dist dist/

VOLUME /data
ENV RIFT_AGENT_CONFIG_DIR=/data
ENV RIFT_AGENT_PORT=9100

EXPOSE 9100
USER node
CMD ["node", "dist/index.js"]
