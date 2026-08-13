import { PrismaClient } from '@prisma/client';
import { createCipheriv, randomBytes } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

// Manually load .env.local since dotenv can be finicky
const envLocalPath = path.join(process.cwd(), '.env.local');
if (fs.existsSync(envLocalPath)) {
  const envContent = fs.readFileSync(envLocalPath, 'utf-8');
  for (const line of envContent.split('\n')) {
    const trimmed = line.trim();
    if (trimmed && !trimmed.startsWith('#')) {
      const eqIndex = trimmed.indexOf('=');
      if (eqIndex > 0) {
        const key = trimmed.substring(0, eqIndex);
        let value = trimmed.substring(eqIndex + 1);
        // Remove surrounding quotes if present
        if ((value.startsWith('"') && value.endsWith('"')) ||
            (value.startsWith("'") && value.endsWith("'"))) {
          value = value.slice(1, -1);
        }
        if (!process.env[key]) {
          process.env[key] = value;
        }
      }
    }
  }
}

const prisma = new PrismaClient();

/**
 * Simple encryption for seed data.
 * In production, use the same encryption as your app (src/lib/crypto.ts)
 */
function encrypt(text: string): string {
  const key = process.env.TWO_FACTOR_ENCRYPTION_KEY;

  // If no encryption key, return a placeholder (only for mock/dev)
  if (!key) {
    console.warn('WARNING: No encryption key found, using placeholder values');
    return `UNENCRYPTED:${text}`;
  }

  const keyBuffer = Buffer.from(key, 'hex');
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', keyBuffer, iv);

  let encrypted = cipher.update(text, 'utf8', 'hex');
  encrypted += cipher.final('hex');
  const authTag = cipher.getAuthTag();

  // Format: iv:authTag:encrypted
  return `${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted}`;
}

async function main() {
  console.log('Seeding VASP providers...');

  // Debug: check if key is loaded
  const key = process.env.TWO_FACTOR_ENCRYPTION_KEY;
  console.log('TWO_FACTOR_ENCRYPTION_KEY loaded:', key ? `Yes (${key.length} chars)` : 'No');

  // Create WhiteBIT provider
  // Provider-level credentials are optional — merchant-specific credentials
  // are managed by the DeFi Tracker (not stored on server).
  const whiteBitApiKey = process.env.WHITEBIT_API_KEY;
  const whiteBitApiSecret = process.env.WHITEBIT_API_SECRET;
  const whiteBitWebhookSecret = process.env.WHITEBIT_WEBHOOK_SECRET;

  const whiteBitProvider = await prisma.vaspProvider.upsert({
    where: { name: 'whitebit' },
    update: {
      displayName: 'WhiteBIT',
      supportedCurrencies: ['USD', 'EUR', 'GEL'],
      supportedNetworks: ['ETHEREUM', 'POLYGON', 'TRON'],
      apiBaseUrl: 'https://whitebit.ge',
      ...(whiteBitApiKey && { apiKeyEnc: encrypt(whiteBitApiKey) }),
      ...(whiteBitApiSecret && { apiSecretEnc: encrypt(whiteBitApiSecret) }),
      ...(whiteBitWebhookSecret && { webhookSecret: whiteBitWebhookSecret }),
      conversionFeePercent: 0.1,
      isEnabled: true,
    },
    create: {
      name: 'whitebit',
      displayName: 'WhiteBIT',
      supportedCurrencies: ['USD', 'EUR', 'GEL'],
      supportedNetworks: ['ETHEREUM', 'POLYGON', 'TRON'],
      apiBaseUrl: 'https://whitebit.ge',
      apiKeyEnc: whiteBitApiKey ? encrypt(whiteBitApiKey) : null,
      apiSecretEnc: whiteBitApiSecret ? encrypt(whiteBitApiSecret) : null,
      webhookSecret: whiteBitWebhookSecret || null,
      conversionFeePercent: 0.1,
      isEnabled: true,
    },
  });
  console.log('Created WhiteBIT provider:', whiteBitProvider.id);

  // Create Coinmania provider
  // NOTE: Merchant API key is held exclusively by the DeFi Tracker.
  // Server uses agent-published quotes + webhook verification (if provided later).
  const coinmaniaProvider = await prisma.vaspProvider.upsert({
    where: { name: 'coinmania' },
    update: {
      displayName: 'Coinmania',
      supportedCurrencies: ['USD', 'EUR', 'GEL'],
      supportedNetworks: ['ETHEREUM', 'POLYGON', 'TRON'],
      apiBaseUrl: 'https://coinmania.ge',
      isEnabled: true,
    },
    create: {
      name: 'coinmania',
      displayName: 'Coinmania',
      supportedCurrencies: ['USD', 'EUR', 'GEL'],
      supportedNetworks: ['ETHEREUM', 'POLYGON', 'TRON'],
      apiBaseUrl: 'https://coinmania.ge',
      apiKeyEnc: null,
      apiSecretEnc: null,
      webhookSecret: null,
      conversionFeePercent: 0.0,
      isEnabled: true,
    },
  });
  console.log('Created Coinmania provider:', coinmaniaProvider.id);

  console.log('\nVASP providers seeded successfully!');

  // Seed system configuration defaults
  console.log('\nSeeding system configuration...');

  const systemConfigs = [
    {
      key: 'rift_commission_percent',
      value: '0.5',
      description: 'RIFT commission percentage (e.g., 0.5 for 0.5%)',
    },
    {
      key: 'rift_commission_min_usd',
      value: '0.33',
      description: 'Minimum RIFT commission in USD (converted to invoice currency via live FX)',
    },
    {
      key: 'rift_kyt_fee_usdc',
      value: '1.0',
      description: 'KYT fee deduction in USDC for rejected payments',
    },
    {
      key: 'rift_kyt_fee_eth',
      value: '0.001',
      description: 'KYT fee deduction in ETH for rejected payments',
    },
    {
      key: 'auto_forward_to_vasp',
      value: 'false',
      description: 'Whether to auto-forward payments to VASP after KYT passes (semi-automatic by default)',
    },
  ];

  for (const config of systemConfigs) {
    await prisma.systemConfig.upsert({
      where: { key: config.key },
      update: {}, // Don't overwrite existing values
      create: {
        key: config.key,
        value: config.value,
        description: config.description,
        isEncrypted: false,
      },
    });
  }
  console.log('System configuration seeded.');

  // Seed NetworkConfig for TRON
  console.log('\nSeeding TRON network config...');
  await prisma.networkConfig.upsert({
    where: { network: 'TRON' },
    update: {},
    create: {
      network: 'TRON',
      requiredConfirmations: 20,
      invoiceExpiryMinutes: 15,
      latePaymentGraceMinutes: 5,
      paymentTolerancePercent: 1.0,
      isEnabled: true,
    },
  });
  console.log('TRON network config seeded.');

  console.log('\nSeeding complete!');
  console.log('\nNext steps:');
  console.log('1. Configure exchange provider credentials in DeFi Tracker');
  console.log('2. Run: npx prisma db seed');
  console.log('3. Configure exchange providers in the DeFi Tracker desktop app');
}

main()
  .catch((e) => {
    console.error('Seed error:', e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
