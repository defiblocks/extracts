import type { PrismaClient, VaspProvider } from '@prisma/client';

/**
 * Canonical type for agent-reported exchange providers.
 * Cached in Merchant.agentProviders JSON field.
 * Only stores providerId (name) + conversionEnabled.
 * VaspProvider records are resolved at read-time via resolveProvider().
 */
export interface AgentProvider {
  providerId: string;
  conversionEnabled: boolean;
}

const MAX_PROVIDERS = 10;

/**
 * Parse and validate the Merchant.agentProviders JSON field.
 *
 * Normalization rules:
 * - Deduplicate by providerId: keep only the last occurrence of each providerId,
 *   preserving final relative order from agent payload.
 * - Max 10 providers (safety cap)
 * - Preserve agent order — no alphabetical sort. First provider = default.
 */
export function parseAgentProviders(json: unknown): AgentProvider[] {
  if (!json || !Array.isArray(json)) return [];

  // Delete-then-set so Map preserves the *last* occurrence's position
  const seen = new Map<string, AgentProvider>();
  for (const item of json) {
    if (
      typeof item === 'object' &&
      item !== null &&
      typeof (item as Record<string, unknown>).providerId === 'string'
    ) {
      const providerId = (item as Record<string, unknown>).providerId as string;
      if (!providerId) continue;
      seen.delete(providerId);
      seen.set(providerId, {
        providerId,
        conversionEnabled: (item as Record<string, unknown>).conversionEnabled === true,
      });
    }
  }

  return Array.from(seen.values()).slice(0, MAX_PROVIDERS);
}

/**
 * Resolve a providerId (name like 'whitebit') to a VaspProvider record at read-time.
 * Not cached — avoids stale data if VaspProvider rows change.
 */
export async function resolveProvider(
  prisma: PrismaClient,
  providerId: string,
): Promise<VaspProvider | null> {
  return prisma.vaspProvider.findFirst({
    where: { name: providerId, isEnabled: true },
  });
}

/**
 * Find a provider by name in the cached agent providers list.
 */
export function findProvider(
  providers: AgentProvider[],
  providerId: string,
): AgentProvider | null {
  return providers.find((p) => p.providerId === providerId) ?? null;
}
