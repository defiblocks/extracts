import { prisma } from '@/lib/prisma';

/** Heartbeat window for agent mutex. Agent is considered active if heartbeat < this age. */
export const AGENT_MUTEX_WINDOW_MS = 30_000;

/**
 * Attempt to acquire or renew the agent mutex via atomic CAS.
 * Returns true if this instance now holds the mutex, false if blocked.
 */
export async function acquireOrRenewAgentMutex(
  merchantId: string,
  keyId: string,
  instanceId: string,
): Promise<boolean> {
  const staleThreshold = new Date(Date.now() - AGENT_MUTEX_WINDOW_MS);
  const { count } = await prisma.merchant.updateMany({
    where: {
      id: merchantId,
      OR: [
        { activeAgentInstanceId: null },
        { agentActiveAt: null },
        { agentActiveAt: { lt: staleThreshold } },
        { activeAgentKeyId: keyId, activeAgentInstanceId: instanceId },
        // Same API key = restart. The old process is dead (systemctl killed it).
        // Safe because: one API key = one EC2 = one agent. If someone stole the key
        // and runs a second agent, they still can't do anything (cosign + TOTP required).
        { activeAgentKeyId: keyId },
      ],
    },
    data: {
      activeAgentKeyId: keyId,
      activeAgentInstanceId: instanceId,
      agentActiveAt: new Date(),
    },
  });
  return count > 0;
}
