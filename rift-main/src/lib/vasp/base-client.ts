import type Decimal from 'decimal.js';
import type { IVaspClient, VaspClientConfig } from './interface';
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
  VaspErrorCode,
} from './types';
import { VaspError } from './types';

/**
 * Base class for VASP client implementations.
 * Provides common functionality like HTTP requests, error handling, and retries.
 */
export abstract class BaseVaspClient implements IVaspClient {
  abstract readonly providerId: string;

  protected readonly config: VaspClientConfig;
  protected readonly timeout: number;
  protected readonly retryAttempts: number;

  constructor(config: VaspClientConfig) {
    this.config = config;
    this.timeout = config.timeout ?? 30000;
    this.retryAttempts = config.retryAttempts ?? 3;
  }

  // ============ Abstract methods to be implemented by providers ============

  abstract getProviderInfo(): VaspProviderInfo;

  abstract getQuote(params: GetQuoteParams): Promise<GetQuoteResult>;

  abstract createDepositAddress(
    params: CreateDepositAddressParams
  ): Promise<CreateDepositAddressResult>;

  abstract approveConversion(
    params: ApproveConversionParams
  ): Promise<ApproveConversionResult>;

  abstract getDepositStatus(depositId: string): Promise<DepositStatus>;

  abstract getConversionStatus(conversionId: string): Promise<ConversionStatus>;

  abstract verifyWebhook(
    signature: string,
    payload: string,
    timestamp?: string
  ): boolean;

  abstract parseWebhook(payload: string): VaspWebhookEvent;

  abstract healthCheck(): Promise<boolean>;

  abstract getDepositLimits(asset: string, network: string): Promise<{ minDeposit: Decimal; maxDeposit: Decimal }>;

  abstract getAllDepositLimits(pairs: { asset: string; network: string }[]): Promise<Record<string, Record<string, string>>>;

  abstract getSupportedConvertPairs(): Promise<{ asset: string; fiatCurrencies: string[] }[]> | { asset: string; fiatCurrencies: string[] }[];

  // ============ Common utility methods ============

  /**
   * Make an authenticated HTTP request to the VASP API
   */
  protected async request<T>(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    endpoint: string,
    body?: unknown
  ): Promise<T> {
    const url = `${this.config.apiBaseUrl}${endpoint}`;

    const headers = this.getAuthHeaders();
    headers['Content-Type'] = 'application/json';

    let lastError: Error | null = null;

    for (let attempt = 1; attempt <= this.retryAttempts; attempt++) {
      try {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), this.timeout);

        const response = await fetch(url, {
          method,
          headers,
          body: body ? JSON.stringify(body) : undefined,
          signal: controller.signal,
        });

        clearTimeout(timeoutId);

        if (!response.ok) {
          const errorBody = await response.text();
          throw this.handleApiError(response.status, errorBody);
        }

        return (await response.json()) as T;
      } catch (error) {
        lastError = error as Error;

        // Don't retry on client errors (4xx)
        if (error instanceof VaspError && error.code !== 'PROVIDER_UNAVAILABLE') {
          throw error;
        }

        // Wait before retry (exponential backoff)
        if (attempt < this.retryAttempts) {
          await this.sleep(Math.pow(2, attempt) * 1000);
        }
      }
    }

    throw lastError ?? new VaspError(
      'Request failed after retries',
      'PROVIDER_UNAVAILABLE',
      this.providerId
    );
  }

  /**
   * Get authentication headers for API requests.
   * Override this in provider implementations.
   */
  protected getAuthHeaders(): Record<string, string> {
    return {
      'Authorization': `Bearer ${this.config.apiKey}`,
    };
  }

  /**
   * Handle API error responses.
   * Override this in provider implementations for custom error handling.
   */
  protected handleApiError(status: number, body: string): VaspError {
    let code: VaspErrorCode = 'UNKNOWN_ERROR';
    let message = 'VASP API error';

    try {
      const parsed = JSON.parse(body);
      message = parsed.message || parsed.error || message;
    } catch {
      message = body || message;
    }

    switch (status) {
      case 400:
        code = 'INVALID_REQUEST';
        break;
      case 401:
      case 403:
        code = 'AUTHENTICATION_FAILED';
        break;
      case 429:
        code = 'RATE_LIMIT_EXCEEDED';
        break;
      case 500:
      case 502:
      case 503:
        code = 'PROVIDER_UNAVAILABLE';
        break;
    }

    return new VaspError(message, code, this.providerId, { status, body });
  }

  /**
   * Utility: sleep for given milliseconds
   */
  protected sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Utility: HMAC signature for webhook verification
   */
  protected verifyHmacSignature(
    payload: string,
    signature: string,
    secret: string,
    _algorithm: 'sha256' | 'sha512' = 'sha256'
  ): boolean {
    // This would use crypto.createHmac in Node.js
    // Implementation depends on the specific VASP's signing method
    // Placeholder - actual implementation in provider classes
    throw new Error('verifyHmacSignature must be implemented by provider');
  }
}
