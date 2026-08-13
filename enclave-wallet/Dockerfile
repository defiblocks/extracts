# ── Stage 1: Build agent ──
FROM node:20-slim AS agent-build
WORKDIR /build
COPY agent/package.json agent/package-lock.json* ./
RUN npm ci --silent
COPY agent/ .
RUN npm run build

# ── Stage 2: Runtime ──
FROM node:20-slim

# Python
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 python3-pip python3-venv \
    && rm -rf /var/lib/apt/lists/* \
    && ln -sf /usr/bin/python3 /usr/bin/python

WORKDIR /app

# Agent (built JS + production deps only)
COPY agent/package.json agent/package-lock.json* ./agent/
RUN cd agent && npm ci --omit=dev --silent
COPY --from=agent-build /build/dist ./agent/dist

# TUI
COPY tui/ ./tui/
RUN python -m venv /opt/venv \
    && /opt/venv/bin/pip install --no-cache-dir -q -e ./tui
ENV PATH="/opt/venv/bin:$PATH"

# Persist encrypted vault across restarts/updates
VOLUME /root/.rift-agent

ENV RIFT_AGENT_PORT=9100

ENTRYPOINT ["rift-tui"]
