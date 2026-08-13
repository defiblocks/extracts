import type Decimal from 'decimal.js';
import type {
  GetQuoteParams,
  GetQuoteResult,
  CreateDepositAddressParams,
  CreateDepositAddressResult,
  ApproveConversionParams,
  ApproveConversionResult,
  DepositStatus,
  ConversionStatus,
  VaspWebhookEvent,
  VaspProviderInfo,
} from './types';

/**
 * Generic interface for VASP (Virtual Asset Service Provider) integration.
 *
 * All VASP provider implementations must adhere to this interface,
 * allowing RIFT to work with different VASPs interchangeably.
 *
 * Flow:
 * 1. createDepositAddress() - Get address for customer to pay
 * 2. (Customer pays, RIFT detects and runs KYT)
 * 3. If KYT passes: approveConversion() - Trigger crypto→fiat conversion
 *    (If KYT fails: DeFi Tracker refunds directly from HD wallet)
 * 4. Poll getConversionStatus() or receive webhooks for updates
 */
export interface IVaspClient {
  /**
   * Unique identifier for this VASP provider
   */
  readonly providerId: string;

  /**
   * Get information about this VASP provider's capabilities
   */
  getProviderInfo(): VaspProviderInfo;

  /**
   * Get a conversion quote from the VASP.
   * Returns the exchange rate, fees, and expected fiat settlement amount.
   *
   * Use this to show merchants accurate rates before creating an invoice.
   * When multiple VASPs are available, compare quotes to find the best rate.
   *
   * @param params - Asset, currency, and amount details
   * @returns Quote with exchange rate, fees, and validity period
   */
  getQuote(params: GetQuoteParams): Promise<GetQuoteResult>;

  /**
   * Request a new deposit address for an invoice.
   * The customer will send crypto to this address.
   *
   * @param params - Invoice details and expected payment
   * @returns Address and VASP's deposit reference ID
   */
  createDepositAddress(
    params: CreateDepositAddressParams
  ): Promise<CreateDepositAddressResult>;

  /**
   * Approve conversion after KYT screening passes.
   * Instructs the VASP to convert the deposited crypto to fiat
   * and payout to the merchant's bank account.
   *
   * @param params - Deposit reference, transaction details, and bank info
   * @returns Conversion reference ID
   */
  approveConversion(
    params: ApproveConversionParams
  ): Promise<ApproveConversionResult>;

  /**
   * Check the current status of a deposit.
   *
   * @param depositId - VASP's deposit reference
   * @returns Current deposit status
   */
  getDepositStatus(depositId: string): Promise<DepositStatus>;

  /**
   * Check the current status of a conversion/payout.
   *
   * @param conversionId - VASP's conversion reference
   * @returns Current conversion and payout status
   */
  getConversionStatus(conversionId: string): Promise<ConversionStatus>;

  /**
   * Verify the authenticity of an incoming webhook.
   *
   * @param signature - Signature header from webhook request
   * @param payload - Raw request body
   * @param timestamp - Timestamp header (if applicable)
   * @returns True if webhook is authentic
   */
  verifyWebhook(
    signature: string,
    payload: string,
    timestamp?: string
  ): boolean;

  /**
   * Parse a webhook payload into a structured event.
   *
   * @param payload - Raw webhook body (after verification)
   * @returns Parsed webhook event
   */
  parseWebhook(payload: string): VaspWebhookEvent;

  /**
   * Get minimum and maximum deposit limits for an asset on a network.
   *
   * @param asset - The crypto asset (e.g. 'ETH', 'MATIC')
   * @param network - The blockchain network (e.g. 'ETHEREUM', 'POLYGON')
   * @returns Deposit limits
   */
  getDepositLimits(asset: string, network: string): Promise<{ minDeposit: Decimal; maxDeposit: Decimal }>;

  /**
   * Get minimum deposit limits for all given asset/network pairs in a single call.
   * More efficient than calling getDepositLimits() in a loop.
   *
   * @param pairs - Array of { asset, network } to look up
   * @returns Map of asset -> network -> minDeposit string (only entries with min > 0)
   */
  getAllDepositLimits(pairs: { asset: string; network: string }[]): Promise<Record<string, Record<string, string>>>;

  /**
   * Health check - verify API connectivity.
   *
   * @returns True if VASP API is reachable and authenticated
   */
  healthCheck(): Promise<boolean>;

  /**
   * Get supported crypto→fiat convert pairs.
   * Returns which crypto assets can be converted to which fiat currencies.
   *
   * @returns Array of { asset, fiatCurrencies } pairs
   */
  getSupportedConvertPairs(): Promise<{ asset: string; fiatCurrencies: string[] }[]> | { asset: string; fiatCurrencies: string[] }[];
}

/**
 * Configuration required to initialize a VASP client
 */
export interface VaspClientConfig {
  providerId: string;
  apiBaseUrl: string;
  apiKey: string;
  apiSecret?: string;
  webhookSecret?: string;
  timeout?: number;
  retryAttempts?: number;
}
