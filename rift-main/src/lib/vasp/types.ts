import type { Network, Asset, FiatCurrency, VaspConversionStatus } from '@prisma/client';
import Decimal from 'decimal.js';

// ============ Request/Response Types ============

export interface GetQuoteParams {
  fromAsset: Asset;
  toFiatCurrency: FiatCurrency;
  cryptoAmount?: Decimal;  // Either provide crypto amount
  fiatAmount?: Decimal;    // Or fiat amount (VASP calculates the other)
  network: Network;
  /**
   * Bake a trading-fee buffer into the quote (default true).
   * Set false when the merchant has conversion disabled — the funds
   * stay as crypto at the exchange and we shouldn't charge the
   * customer the 0.1–0.2% trading buffer for a trade that won't
   * happen. Caller's responsibility to verify the merchant's flag
   * before disabling.
   */
  includeTradingFee?: boolean;
}

export interface GetQuoteResult {
  quoteId: string;           // Some VASPs return a quote ID to lock the rate
  exchangeRate: Decimal;     // e.g., 1 ETH = 8,640 GEL
  cryptoAmount: Decimal;     // Amount in crypto
  fiatAmount: Decimal;       // Amount in fiat after conversion
  fees: {
    networkFee: Decimal;     // Blockchain fee
    conversionFee: Decimal;  // VASP's conversion fee
    totalFees: Decimal;      // Total fees
  };
  netFiatAmount: Decimal;    // Fiat amount merchant receives (after fees)
  expiresAt: Date;           // Quote validity (usually 30-60 seconds)
  rateLockedUntil?: Date;    // If rate can be locked for payment window
  // Per-hop rates for two-hop conversions (agent uses these for limit orders)
  hop1Rate?: Decimal;        // e.g., POL→USDT best bid at quote time
  hop2Rate?: Decimal;        // e.g., USDT→WBGEL best bid at quote time
}

export interface CreateDepositAddressParams {
  invoiceId: string;
  asset: Asset;
  network: Network;
  expectedAmount: Decimal;
  merchantExternalId?: string; // Merchant's ID at the VASP
}

export interface CreateDepositAddressResult {
  address: string;
  depositId: string; // VASP's reference for this deposit
  expiresAt?: Date;  // Some VASPs have address expiration
  memo?: string;     // For networks that require memo/tag
}

export interface ApproveConversionParams {
  depositId: string;
  paymentTxHash: string;
  targetCurrency: FiatCurrency;
  bankDetails: BankDetails;
  invoiceId: string;
  sourceAsset?: string;  // Crypto asset to convert from (e.g. 'ETH', 'USDT')
  amount?: Decimal;      // Crypto amount to convert
}

export interface ApproveConversionResult {
  conversionId: string;
  estimatedFiatAmount?: Decimal;
  estimatedCompletionTime?: Date;
}

export interface DepositStatus {
  depositId: string;
  status: 'pending' | 'detected' | 'confirming' | 'confirmed' | 'expired';
  confirmations?: number;
  requiredConfirmations?: number;
  amount?: Decimal;
  txHash?: string;
}

export interface ConversionStatus {
  conversionId: string;
  status: VaspConversionStatus;
  cryptoAmount?: Decimal;
  fiatAmount?: Decimal;
  fiatCurrency?: FiatCurrency;
  exchangeRate?: Decimal;
  fees?: Decimal;
  payoutId?: string;
  payoutStatus?: 'pending' | 'processing' | 'sent' | 'completed' | 'failed';
  completedAt?: Date;
  failureReason?: string;
}

export interface BankDetails {
  bankName: string;
  bankCountry: string;
  bankAddress?: string;
  accountHolder: string;
  iban?: string;
  swift?: string;
  accountNumber?: string;
  routingNumber?: string;
}

// ============ Webhook Types ============

export type VaspWebhookEventType =
  | 'deposit.detected'
  | 'deposit.confirmed'
  | 'conversion.started'
  | 'conversion.completed'
  | 'conversion.failed'
  | 'payout.initiated'
  | 'payout.completed'
  | 'payout.failed'
  | 'refund.initiated'
  | 'refund.completed'
  | 'refund.failed';

export interface VaspWebhookEvent {
  eventId: string;          // Unique event ID for idempotency
  eventType: VaspWebhookEventType;
  timestamp: Date;
  depositId?: string;
  conversionId?: string;
  payoutId?: string;
  refundId?: string;
  data: Record<string, unknown>;
}

// ============ Provider Info ============

export interface VaspProviderInfo {
  providerId: string;
  displayName: string;
  supportedNetworks: Network[];
  supportedCurrencies: FiatCurrency[];
  supportedAssets: Asset[];
  features: VaspFeatures;
}

export interface VaspFeatures {
  supportsInstantConversion: boolean;
  supportsRateLocking: boolean;
  supportsWebhooks: boolean;
  requiresMerchantKyc: boolean;
  minDepositAmount?: Decimal;
  maxDepositAmount?: Decimal;
}

// ============ Exchange Target Mapping ============

/**
 * Maps a merchant's pricing/settlement currency to the actual asset
 * they receive on the exchange after conversion.
 *
 * Example: GEL invoices on whitebit.ge convert to WBGEL (WhiteBIT's GEL stablecoin).
 * This mapping is the source of truth — agent uses targetAsset from the task
 * payload instead of computing its own mapping.
 */
export const EXCHANGE_TARGET_MAP: Record<string, string> = {
  GEL: 'WBGEL',
  USD: 'GEUSD',
  EUR: 'GEEUR',
};

/**
 * Get the actual asset the merchant receives on the exchange.
 * Falls back to the currency itself if not mapped (e.g., EUR → EUR).
 */
export function getExchangeTargetAsset(fiatCurrency: string): string {
  return EXCHANGE_TARGET_MAP[fiatCurrency] ?? fiatCurrency;
}

/**
 * Provider-specific target asset mapping.
 *
 * Some providers expose "fiat" currencies as stable assets/tokens (e.g. Coinmania NGEL),
 * while others convert to a standard asset (e.g. WhiteBIT USDT).
 *
 * This function is the source of truth used for forward task payloads so the agent
 * does not need to maintain provider-specific mapping logic.
 */
export const PROVIDER_EXCHANGE_TARGET_MAP: Record<string, Record<string, string>> = {
  // whitebit.ge (Georgia) uses WBGEL/GEUSD/GEEUR — WhiteBIT's Georgian fiat stablecoins.
  whitebit: {
    GEL: 'WBGEL',
    USD: 'GEUSD',
    EUR: 'GEEUR',
  },

  // Coinmania appears to represent fiat-like settlement as stable assets.
  // These IDs come from their API docs (e.g. /trading/shop/rates quoteAssetId values).
  coinmania: {
    GEL: 'NGEL',
    USD: 'NUSDTRC20',
    EUR: 'NEURTRC20',
  },
};

export function getExchangeTargetAssetForProvider(
  providerName: string,
  fiatCurrency: string
): string {
  const map = PROVIDER_EXCHANGE_TARGET_MAP[providerName.toLowerCase()];
  if (map) return map[fiatCurrency] ?? fiatCurrency;
  return getExchangeTargetAsset(fiatCurrency);
}

// ============ Error Types ============

export class VaspError extends Error {
  constructor(
    message: string,
    public readonly code: VaspErrorCode,
    public readonly providerId: string,
    public readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'VaspError';
  }
}

export type VaspErrorCode =
  | 'INVALID_REQUEST'
  | 'AUTHENTICATION_FAILED'
  | 'INSUFFICIENT_BALANCE'
  | 'ADDRESS_GENERATION_FAILED'
  | 'CONVERSION_FAILED'
  | 'PAYOUT_FAILED'
  | 'RATE_LIMIT_EXCEEDED'
  | 'NETWORK_NOT_SUPPORTED'
  | 'CURRENCY_NOT_SUPPORTED'
  | 'KYC_REQUIRED'
  | 'AMOUNT_TOO_LOW'
  | 'AMOUNT_TOO_HIGH'
  | 'PROVIDER_UNAVAILABLE'
  | 'INSUFFICIENT_DEPTH'
  | 'UNKNOWN_ERROR';
