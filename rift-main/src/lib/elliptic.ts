import crypto from 'crypto';

// Elliptic API configuration
const ELLIPTIC_API_BASE = 'https://aml-api.elliptic.co/v2';

// Network mapping for Elliptic
const NETWORK_MAP: Record<string, string> = {
  ETHEREUM: 'ethereum',
  POLYGON: 'polygon',
};

// Asset mapping for Elliptic
const ASSET_MAP: Record<string, string> = {
  ETH: 'eth',
  MATIC: 'matic',
  USDC: 'usdc',
  USDT: 'usdt',
};

export interface KytScreeningResult {
  externalId: string;
  riskScore: number;
  riskLevel: 'low' | 'medium' | 'high';
  triggers: Array<{
    category: string;
    riskLevel: string;
    description: string;
  }>;
  rawResponse: Record<string, unknown>;
}

export interface KytWalletScreeningResult {
  externalId: string;
  riskScore: number;
  riskLevel: 'low' | 'medium' | 'high';
  exposures: Array<{
    category: string;
    percentage: number;
  }>;
  rawResponse: Record<string, unknown>;
}

class EllipticClient {
  private apiKey: string;
  private apiSecret: string;

  constructor() {
    const apiKey = process.env.ELLIPTIC_API_KEY;
    const apiSecret = process.env.ELLIPTIC_API_SECRET;

    if (!apiKey || !apiSecret) {
      throw new Error('ELLIPTIC_API_KEY and ELLIPTIC_API_SECRET must be set');
    }

    this.apiKey = apiKey;
    this.apiSecret = apiSecret;
  }

  /**
   * Generate HMAC signature for Elliptic API authentication
   */
  private generateSignature(
    method: string,
    path: string,
    timestamp: string,
    body?: string
  ): string {
    const message = `${method}${path}${timestamp}${body || ''}`;
    return crypto
      .createHmac('sha256', this.apiSecret)
      .update(message)
      .digest('base64');
  }

  /**
   * Make authenticated request to Elliptic API
   */
  private async request<T>(
    method: string,
    path: string,
    body?: Record<string, unknown>
  ): Promise<T> {
    const timestamp = Date.now().toString();
    const bodyStr = body ? JSON.stringify(body) : undefined;
    const signature = this.generateSignature(method, path, timestamp, bodyStr);

    const response = await fetch(`${ELLIPTIC_API_BASE}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'x-access-key': this.apiKey,
        'x-access-sign': signature,
        'x-access-timestamp': timestamp,
      },
      body: bodyStr,
    });

    if (!response.ok) {
      const error = await response.text();
      throw new Error(`Elliptic API error (${response.status}): ${error}`);
    }

    return response.json();
  }

  /**
   * Screen a transaction for KYT compliance.
   * This is the main method for checking incoming payments.
   */
  async screenTransaction(params: {
    txHash: string;
    network: string;
    asset: string;
    amount: string;
    fromAddress: string;
    toAddress: string;
    direction?: 'sent' | 'received';
  }): Promise<KytScreeningResult> {
    const network = NETWORK_MAP[params.network];
    const asset = ASSET_MAP[params.asset];

    if (!network || !asset) {
      throw new Error(`Unsupported network/asset: ${params.network}/${params.asset}`);
    }

    const body = {
      subject: {
        asset: asset,
        blockchain: network,
        type: 'transaction',
        hash: params.txHash,
        output_type: params.direction || 'received',
      },
      customer_reference: params.toAddress,
    };

    const response = await this.request<{
      id: string;
      risk_score: number;
      risk_score_detail: {
        triggers?: Array<{
          category: string;
          risk_level: string;
          rule_name: string;
        }>;
      };
    }>('POST', '/wallet/synchronous', body);

    // Map risk score to risk level
    let riskLevel: 'low' | 'medium' | 'high';
    if (response.risk_score < 25) {
      riskLevel = 'low';
    } else if (response.risk_score < 75) {
      riskLevel = 'medium';
    } else {
      riskLevel = 'high';
    }

    return {
      externalId: response.id,
      riskScore: response.risk_score,
      riskLevel,
      triggers: (response.risk_score_detail?.triggers || []).map((t) => ({
        category: t.category,
        riskLevel: t.risk_level,
        description: t.rule_name,
      })),
      rawResponse: response as Record<string, unknown>,
    };
  }

  /**
   * Screen a wallet address for exposure analysis.
   * Useful for checking the sender's wallet history.
   */
  async screenWallet(params: {
    address: string;
    network: string;
  }): Promise<KytWalletScreeningResult> {
    const network = NETWORK_MAP[params.network];

    if (!network) {
      throw new Error(`Unsupported network: ${params.network}`);
    }

    const body = {
      subject: {
        asset: 'holistic', // Screen all assets
        blockchain: network,
        type: 'address',
        hash: params.address,
      },
    };

    const response = await this.request<{
      id: string;
      risk_score: number;
      exposures?: Array<{
        category: string;
        exposure_percentage: number;
      }>;
    }>('POST', '/wallet/synchronous', body);

    let riskLevel: 'low' | 'medium' | 'high';
    if (response.risk_score < 25) {
      riskLevel = 'low';
    } else if (response.risk_score < 75) {
      riskLevel = 'medium';
    } else {
      riskLevel = 'high';
    }

    return {
      externalId: response.id,
      riskScore: response.risk_score,
      riskLevel,
      exposures: (response.exposures || []).map((e) => ({
        category: e.category,
        percentage: e.exposure_percentage,
      })),
      rawResponse: response as Record<string, unknown>,
    };
  }
}

// Lazy-loaded singleton
let ellipticClient: EllipticClient | null = null;

function getEllipticClient(): EllipticClient {
  if (!ellipticClient) {
    ellipticClient = new EllipticClient();
  }
  return ellipticClient;
}

/**
 * Screen a transaction for KYT compliance.
 * Wrapper function with retry logic.
 */
export async function screenTransaction(
  params: {
    txHash: string;
    network: string;
    asset: string;
    amount: string;
    fromAddress: string;
    toAddress: string;
  },
  retries: number = 3
): Promise<KytScreeningResult> {
  const delays = [1000, 5000, 15000]; // Retry delays in ms

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const client = getEllipticClient();
      return await client.screenTransaction(params);
    } catch (error) {
      const isLastAttempt = attempt === retries;

      if (isLastAttempt) {
        throw error;
      }

      console.warn(
        `KYT screening attempt ${attempt + 1} failed, retrying...`,
        error
      );

      await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
    }
  }

  // Should never reach here
  throw new Error('KYT screening failed after retries');
}

/**
 * Screen a wallet address.
 * Wrapper function with retry logic.
 */
export async function screenWallet(
  params: {
    address: string;
    network: string;
  },
  retries: number = 3
): Promise<KytWalletScreeningResult> {
  const delays = [1000, 5000, 15000];

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const client = getEllipticClient();
      return await client.screenWallet(params);
    } catch (error) {
      const isLastAttempt = attempt === retries;

      if (isLastAttempt) {
        throw error;
      }

      console.warn(
        `Wallet screening attempt ${attempt + 1} failed, retrying...`,
        error
      );

      await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
    }
  }

  throw new Error('Wallet screening failed after retries');
}

/**
 * Check if KYT screening is available (credentials configured).
 */
export function isKytAvailable(): boolean {
  return !!(process.env.ELLIPTIC_API_KEY && process.env.ELLIPTIC_API_SECRET);
}
