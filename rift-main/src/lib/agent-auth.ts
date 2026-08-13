import { NextRequest } from 'next/server';
import { prisma } from './prisma';
import { hashToken } from './crypto';

export interface AgentAuthResult {
  merchantId: string;
  keyId: string;
  instanceId: string | null;
}

/**
 * Authenticate an agent API request using Bearer token.
 * Extracts the token from the Authorization header, hashes it,
 * and looks up the corresponding AgentApiKey.
 *
 * Returns the merchant ID and key ID if valid, or null if invalid.
 */
export async function authenticateAgent(
  request: NextRequest
): Promise<AgentAuthResult | null> {
  const authHeader = request.headers.get('authorization');
  if (!authHeader?.startsWith('Bearer ')) {
    return null;
  }

  const token = authHeader.slice(7);
  if (!token) {
    return null;
  }

  const keyHash = hashToken(token);

  const apiKey = await prisma.agentApiKey.findUnique({
    where: { keyHash },
  });

  if (!apiKey || !apiKey.isActive) {
    return null;
  }

  // Capture the tracker's reported version (X-Agent-Version). Bounded length
  // and a strict semver shape — never trust raw header content into the DB.
  const rawVersion = request.headers.get('x-agent-version');
  const reportedVersion = rawVersion && /^\d+\.\d+\.\d+$/.test(rawVersion.trim())
    ? rawVersion.trim()
    : undefined;

  // Update lastUsedAt (+ reported version) fire-and-forget, don't block the response.
  prisma.agentApiKey.update({
    where: { id: apiKey.id },
    data: {
      lastUsedAt: new Date(),
      ...(reportedVersion ? { lastReportedVersion: reportedVersion } : {}),
    },
  }).catch(() => {
    // The combined update can fail if the lastReportedVersion column doesn't
    // exist yet (migration not applied). Fall back to a lastUsedAt-only update
    // so agent-online detection never breaks during the migration window.
    if (reportedVersion) {
      prisma.agentApiKey.update({
        where: { id: apiKey.id },
        data: { lastUsedAt: new Date() },
      }).catch(() => { /* ignore */ });
    }
  });

  const instanceId = request.headers.get('x-agent-instance-id') || null;

  return {
    merchantId: apiKey.merchantId,
    keyId: apiKey.id,
    instanceId,
  };
}
