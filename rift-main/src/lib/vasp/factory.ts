import type { IVaspClient, VaspClientConfig } from './interface';
import { VaspError } from './types';
import { WhiteBitVaspClient } from './providers/whitebit';

/**
 * Registry of available VASP provider implementations
 */
const providerRegistry: Record<
  string,
  new (config: VaspClientConfig) => IVaspClient
> = {
  whitebit: WhiteBitVaspClient,
};

/**
 * Cache of initialized VASP clients
 */
const clientCache = new Map<string, IVaspClient>();

/**
 * Get a VASP client instance for the given provider.
 * Clients are cached by provider ID.
 *
 * @param providerId - The VASP provider identifier
 * @param config - Configuration for the provider (only needed on first call)
 * @returns VASP client instance
 */
export function getVaspClient(
  providerId: string,
  config?: VaspClientConfig
): IVaspClient {
  // Check cache first
  const cached = clientCache.get(providerId);
  if (cached) {
    return cached;
  }

  // Get provider class
  const ProviderClass = providerRegistry[providerId];
  if (!ProviderClass) {
    throw new VaspError(
      `Unknown VASP provider: ${providerId}`,
      'INVALID_REQUEST',
      providerId
    );
  }

  // Config is required for first initialization
  if (!config) {
    throw new VaspError(
      `Configuration required to initialize provider: ${providerId}`,
      'INVALID_REQUEST',
      providerId
    );
  }

  // Create and cache client
  const client = new ProviderClass(config);
  clientCache.set(providerId, client);

  return client;
}

/**
 * @deprecated REMOVED — VASP API credentials are held by the DeFi Tracker only.
 * See createVaspClientForMerchant() for details.
 */
export function initVaspClientFromDb(..._args: unknown[]): never {
  throw new Error(
    'initVaspClientFromDb is disabled. ' +
    'VASP API credentials are held by the DeFi Tracker only. ' +
    'Server must use getVaspClientForPublicApi() or getVaspClientForWebhooks().'
  );
}

/**
 * @deprecated REMOVED — VASP API credentials are held by the DeFi Tracker only.
 * RIFT server must never create authenticated VASP clients.
 * Use getVaspClientForWebhooks() for webhook verification,
 * or getVaspClientForPublicApi() for unauthenticated pricing queries.
 *
 * This function throws unconditionally to prevent accidental reintroduction
 * of server-side VASP initiation (compliance boundary).
 */
export function createVaspClientForMerchant(..._args: unknown[]): never {
  throw new Error(
    'createVaspClientForMerchant is disabled. ' +
    'VASP API credentials are held by the DeFi Tracker only. ' +
    'Server must use getVaspClientForPublicApi() or getVaspClientForWebhooks().'
  );
}

/**
 * Get a VASP client for public/informational API calls only.
 * No real API credentials needed — only public endpoints (getQuote, getDepositLimits,
 * getSupportedConvertPairs) will work. Any method requiring authentication will fail.
 *
 * Used by the server for invoice creation and estimation.
 * RIFT server never uses VASP API credentials for actions.
 *
 * @param provider - The VASP provider record from DB
 */
export function getVaspClientForPublicApi(
  provider: { name: string; apiBaseUrl: string; webhookSecret?: string | null }
): IVaspClient {
  const ProviderClass = providerRegistry[provider.name];
  if (!ProviderClass) {
    throw new VaspError(
      `Unknown VASP provider: ${provider.name}`,
      'INVALID_REQUEST',
      provider.name
    );
  }

  // Placeholder credentials — only public methods (getQuote, getDepositLimits,
  // getSupportedConvertPairs) will work. These call WhiteBIT's public API
  // endpoints which don't require authentication.
  const config: VaspClientConfig = {
    providerId: provider.name,
    apiBaseUrl: provider.apiBaseUrl,
    apiKey: 'public-api-only-no-key',
    apiSecret: 'public-api-only-no-secret',
    webhookSecret: provider.webhookSecret ?? undefined,
  };

  return new ProviderClass(config);
}

/**
 * Get a VASP client initialized with ONLY webhook verification capability.
 * No API key needed — this client can only verify/parse webhooks.
 *
 * Used by the server for processing incoming VASP webhook events.
 *
 * @param providerId - The provider identifier ('whitebit', etc.)
 * @param webhookSecret - The webhook secret for signature verification
 * @param apiBaseUrl - The provider's API base URL
 */
export function getVaspClientForWebhooks(
  providerId: string,
  webhookSecret: string,
  apiBaseUrl: string
): IVaspClient {
  const ProviderClass = providerRegistry[providerId];
  if (!ProviderClass) {
    throw new VaspError(
      `Unknown VASP provider: ${providerId}`,
      'INVALID_REQUEST',
      providerId
    );
  }

  // Create client with placeholder credentials — only webhook methods will work.
  // Any method that requires real API auth will fail, which is by design.
  // WhiteBIT constructor requires apiSecret, so we pass a dummy value.
  const config: VaspClientConfig = {
    providerId,
    apiBaseUrl,
    apiKey: 'webhook-only-no-api-key',
    apiSecret: 'webhook-only-no-api-secret',
    webhookSecret,
  };

  return new ProviderClass(config);
}

/**
 * Register a new VASP provider implementation.
 * Use this to add custom providers at runtime.
 *
 * @param providerId - Unique identifier for the provider
 * @param providerClass - Provider class implementing IVaspClient
 */
export function registerVaspProvider(
  providerId: string,
  providerClass: new (config: VaspClientConfig) => IVaspClient
): void {
  providerRegistry[providerId] = providerClass;
}

/**
 * Clear the client cache.
 * Useful for testing or when provider configuration changes.
 */
export function clearVaspClientCache(): void {
  clientCache.clear();
}

/**
 * Get list of registered provider IDs
 */
export function getRegisteredProviders(): string[] {
  return Object.keys(providerRegistry);
}
