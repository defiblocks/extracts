#!/usr/bin/env node

import { existsSync, unlinkSync } from 'fs';
import { initConfigStore, getApiConfig, unlockSensitiveStore } from './config/store';
import { createServer, startPresencePoller, cleanupAllTimers } from './api/server';
import { initFileLogger } from './agent/file-logger';

async function main(): Promise<void> {
  // First: mirror all console output to a rotating file so the on-demand admin
  // log fetch has something to read (the agent has no systemd unit/journal).
  initFileLogger();
  console.log('[rift-agent] Starting enclave agent...');

  // 1. Initialize config store
  initConfigStore();
  console.log('[rift-agent] Config store initialized');

  // 2. Determine listen mode
  const socketPath = process.env.RIFT_AGENT_SOCKET || '/tmp/rift-agent.sock';
  const port = process.env.RIFT_AGENT_PORT ? parseInt(process.env.RIFT_AGENT_PORT, 10) : 0;
  const useSocket = port === 0;

  // Clean up stale socket file
  if (useSocket && existsSync(socketPath)) {
    unlinkSync(socketPath);
  }

  // 3. Start local HTTP API
  const server = await createServer(
    useSocket ? { socketPath } : { port },
  );

  const listenAddr = useSocket ? socketPath : `127.0.0.1:${port}`;
  console.log(`[rift-agent] HTTP API listening on ${listenAddr}`);

  // 4. Start presence poller (heartbeat + quotes — no wallet unlock needed)
  const apiConfig = getApiConfig();
  if (apiConfig.key) {
    startPresencePoller();
    console.log('[rift-agent] Presence poller started');
  }

  // 5. Auto-unlock if password provided via env
  const autoPassword = process.env.RIFT_AGENT_PASSWORD;
  if (autoPassword) {
    try {
      unlockSensitiveStore(autoPassword);
      console.log('[rift-agent] Vault auto-unlocked from RIFT_AGENT_PASSWORD');
    } catch (err) {
      console.error('[rift-agent] Auto-unlock failed:', err instanceof Error ? err.message : err);
    }
  }

  console.log('[rift-agent] Ready');

  // 6. Graceful shutdown
  const shutdown = async (signal: string) => {
    console.log(`[rift-agent] Received ${signal}, shutting down...`);
    cleanupAllTimers();
    await server.close();
    process.exit(0);
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((err) => {
  console.error('[rift-agent] Fatal error:', err);
  process.exit(1);
});
