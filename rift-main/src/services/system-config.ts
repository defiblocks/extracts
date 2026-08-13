import { prisma } from '@/lib/prisma';
import { encrypt, decrypt } from '@/lib/crypto';

// System configuration keys
export const CONFIG_KEYS = {
  // Commission settings — per-currency minimums (no FX conversion at runtime)
  RIFT_COMMISSION_PERCENT: 'rift_commission_percent',
  RIFT_COMMISSION_MIN_USD: 'rift_commission_min_usd',
  RIFT_COMMISSION_MIN_GEL: 'rift_commission_min_gel',
  RIFT_COMMISSION_MIN_EUR: 'rift_commission_min_eur',

  // Auto-forward settings
  AUTO_FORWARD_TO_VASP: 'auto_forward_to_vasp',
} as const;

type ConfigKey = (typeof CONFIG_KEYS)[keyof typeof CONFIG_KEYS];

/**
 * Get a system configuration value.
 */
export async function getConfig(key: ConfigKey): Promise<string | null> {
  const config = await prisma.systemConfig.findUnique({
    where: { key },
  });

  if (!config) {
    return null;
  }

  if (config.isEncrypted) {
    return decrypt(config.value);
  }

  return config.value;
}

/**
 * Set a system configuration value.
 */
export async function setConfig(
  key: ConfigKey,
  value: string,
  options?: { isEncrypted?: boolean; description?: string }
): Promise<void> {
  const storedValue = options?.isEncrypted ? encrypt(value) : value;

  await prisma.systemConfig.upsert({
    where: { key },
    create: {
      key,
      value: storedValue,
      isEncrypted: options?.isEncrypted ?? false,
      description: options?.description,
    },
    update: {
      value: storedValue,
      isEncrypted: options?.isEncrypted ?? false,
      description: options?.description,
    },
  });
}

/**
 * Delete a system configuration value.
 */
export async function deleteConfig(key: ConfigKey): Promise<void> {
  await prisma.systemConfig.delete({
    where: { key },
  }).catch(() => {
    // Ignore if doesn't exist
  });
}

/**
 * Get all system configurations (non-sensitive only).
 */
export async function getAllConfigs(): Promise<Record<string, string>> {
  const configs = await prisma.systemConfig.findMany({
    where: { isEncrypted: false },
  });

  return configs.reduce((acc, config) => {
    acc[config.key] = config.value;
    return acc;
  }, {} as Record<string, string>);
}

// ============ RIFT Commission & Fee Config ============

export interface RiftRelayerConfig {
  commissionPercent: number;
  commissionMinUsd: number;
  commissionMinGel: number;
  commissionMinEur: number;
  autoForwardEnabled: boolean;
}

/**
 * Get the minimum commission for a given fiat currency.
 * Direct lookup — no FX conversion, no runtime dependency on price feeds.
 * Unknown currencies fall back to the USD minimum as a defensive default.
 */
export function getCommissionMin(config: RiftRelayerConfig, fiatCurrency: string): number {
  switch (fiatCurrency) {
    case 'GEL': return config.commissionMinGel;
    case 'EUR': return config.commissionMinEur;
    case 'USD': return config.commissionMinUsd;
    default: return config.commissionMinUsd;
  }
}

/**
 * Get RIFT commission and fee configuration.
 * Checks environment variables first, then falls back to database.
 */
export async function getRiftRelayerConfig(): Promise<RiftRelayerConfig> {
  const envCommissionPercent = process.env.RIFT_COMMISSION_PERCENT;
  const envCommissionMinUsd = process.env.RIFT_COMMISSION_MIN_USD;
  const envCommissionMinGel = process.env.RIFT_COMMISSION_MIN_GEL;
  const envCommissionMinEur = process.env.RIFT_COMMISSION_MIN_EUR;

  const [
    dbCommissionPercent,
    dbCommissionMinUsd,
    dbCommissionMinGel,
    dbCommissionMinEur,
    autoForward,
  ] = await Promise.all([
    envCommissionPercent ? Promise.resolve(null) : getConfig(CONFIG_KEYS.RIFT_COMMISSION_PERCENT),
    envCommissionMinUsd ? Promise.resolve(null) : getConfig(CONFIG_KEYS.RIFT_COMMISSION_MIN_USD),
    envCommissionMinGel ? Promise.resolve(null) : getConfig(CONFIG_KEYS.RIFT_COMMISSION_MIN_GEL),
    envCommissionMinEur ? Promise.resolve(null) : getConfig(CONFIG_KEYS.RIFT_COMMISSION_MIN_EUR),
    getConfig(CONFIG_KEYS.AUTO_FORWARD_TO_VASP),
  ]);

  return {
    commissionPercent: parseFloat(envCommissionPercent || dbCommissionPercent || '0.5'),
    commissionMinUsd: parseFloat(envCommissionMinUsd || dbCommissionMinUsd || '0.33'),
    commissionMinGel: parseFloat(envCommissionMinGel || dbCommissionMinGel || '0.9'),
    commissionMinEur: parseFloat(envCommissionMinEur || dbCommissionMinEur || '0.3'),
    autoForwardEnabled: autoForward === 'true',
  };
}

/**
 * Set RIFT commission settings.
 */
export async function setRiftCommissionSettings(settings: {
  commissionPercent?: number;
  commissionMinUsd?: number;
  commissionMinGel?: number;
  commissionMinEur?: number;
  autoForwardEnabled?: boolean;
}): Promise<void> {
  const updates: Promise<void>[] = [];

  if (settings.commissionPercent !== undefined) {
    updates.push(
      setConfig(CONFIG_KEYS.RIFT_COMMISSION_PERCENT, settings.commissionPercent.toString(), {
        description: 'RIFT commission percentage (e.g., 0.5 for 0.5%)',
      })
    );
  }

  if (settings.commissionMinUsd !== undefined) {
    updates.push(
      setConfig(CONFIG_KEYS.RIFT_COMMISSION_MIN_USD, settings.commissionMinUsd.toString(), {
        description: 'Minimum RIFT commission for USD invoices',
      })
    );
  }

  if (settings.commissionMinGel !== undefined) {
    updates.push(
      setConfig(CONFIG_KEYS.RIFT_COMMISSION_MIN_GEL, settings.commissionMinGel.toString(), {
        description: 'Minimum RIFT commission for GEL invoices',
      })
    );
  }

  if (settings.commissionMinEur !== undefined) {
    updates.push(
      setConfig(CONFIG_KEYS.RIFT_COMMISSION_MIN_EUR, settings.commissionMinEur.toString(), {
        description: 'Minimum RIFT commission for EUR invoices',
      })
    );
  }

  if (settings.autoForwardEnabled !== undefined) {
    updates.push(
      setConfig(CONFIG_KEYS.AUTO_FORWARD_TO_VASP, settings.autoForwardEnabled.toString(), {
        description: 'Whether to auto-forward payments to VASP after KYT passes',
      })
    );
  }

  await Promise.all(updates);
}

