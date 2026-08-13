// VASP (Virtual Asset Service Provider) Integration Module
// Handles crypto-to-fiat conversion via third-party exchanges

export * from './types';
export * from './interface';
export {
  getVaspClient,
  getVaspClientForPublicApi,
  getVaspClientForWebhooks,
  initVaspClientFromDb,
  createVaspClientForMerchant,
  registerVaspProvider,
  clearVaspClientCache,
  getRegisteredProviders,
} from './factory';

// Re-export base client for custom provider implementations
export { BaseVaspClient } from './base-client';
