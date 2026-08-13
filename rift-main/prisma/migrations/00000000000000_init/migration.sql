-- Baseline migration: creates all tables, enums, indexes, and foreign keys
-- that existed BEFORE the first tracked migration (20260206000000_add_team_members).

-- ============ ENUMS ============

CREATE TYPE "MerchantStatus" AS ENUM ('PENDING_VERIFICATION', 'PENDING_ONBOARDING', 'ACTIVE', 'SUSPENDED');

CREATE TYPE "VaultDataType" AS ENUM ('CUSTOMER_INFO', 'ORDER_DETAILS', 'KYT_REPORT', 'CUSTOM');

CREATE TYPE "Network" AS ENUM ('ETHEREUM', 'POLYGON', 'TRON');

CREATE TYPE "Asset" AS ENUM ('ETH', 'MATIC', 'USDC', 'USDT', 'TRX');

CREATE TYPE "InvoiceStatus" AS ENUM ('CREATED', 'AWAITING_PAYMENT', 'PARTIALLY_PAID', 'PAID', 'OVERPAID', 'COMPLETED', 'REFUNDED', 'EXPIRED');

CREATE TYPE "PaymentStatus" AS ENUM ('DETECTED', 'CONFIRMING', 'KYT_PENDING', 'KYT_REVIEW', 'ACCEPTED', 'REJECTED', 'REFUND_PENDING', 'REFUNDED');

CREATE TYPE "KytResult" AS ENUM ('CLEAN', 'REVIEW', 'FLAGGED');

CREATE TYPE "AuthProvider" AS ENUM ('CREDENTIALS', 'GOOGLE', 'GITHUB');

CREATE TYPE "SettlementType" AS ENUM ('CRYPTO', 'FIAT', 'EXCHANGE');

CREATE TYPE "FiatCurrency" AS ENUM ('USD', 'EUR', 'GEL');

CREATE TYPE "VaspConversionStatus" AS ENUM ('PENDING', 'FORWARDED', 'DEPOSIT_RECEIVED', 'CONVERTING', 'PAYOUT_PENDING', 'COMPLETED', 'FAILED', 'REFUNDING', 'REFUNDED');

-- ============ TABLES ============

-- Merchant
CREATE TABLE "Merchant" (
    "id" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "emailVerified" TIMESTAMP(3),
    "passwordHash" TEXT,
    "authProvider" "AuthProvider" NOT NULL DEFAULT 'CREDENTIALS',
    "twoFactorEnabled" BOOLEAN NOT NULL DEFAULT false,
    "twoFactorSecret" TEXT,
    "backupCodes" TEXT[],
    "businessName" TEXT NOT NULL,
    "country" TEXT NOT NULL,
    "industry" TEXT,
    "website" TEXT,
    "settlementType" "SettlementType" NOT NULL DEFAULT 'FIAT',
    "settlementCurrency" "FiatCurrency" NOT NULL DEFAULT 'USD',
    "walletAddress" TEXT,
    "walletVerifiedAt" TIMESTAMP(3),
    "walletNetwork" "Network",
    "vaultEnabled" BOOLEAN NOT NULL DEFAULT false,
    "vaultKeyDerivationSalt" BYTEA,
    "vaultBackupCodesEnc" TEXT,
    "kytFeeModel" TEXT NOT NULL DEFAULT 'merchant',
    "riskThresholdLow" DOUBLE PRECISION NOT NULL DEFAULT 25,
    "riskThresholdHigh" DOUBLE PRECISION NOT NULL DEFAULT 75,
    "webhookUrl" TEXT,
    "webhookSecret" TEXT,
    "customDomain" TEXT,
    "domainVerified" BOOLEAN NOT NULL DEFAULT false,
    "domainVerifiedAt" TIMESTAMP(3),
    "domainVerifyToken" TEXT,
    "railwayDomainId" TEXT,
    "status" "MerchantStatus" NOT NULL DEFAULT 'PENDING_VERIFICATION',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Merchant_pkey" PRIMARY KEY ("id")
);

-- VerificationToken
CREATE TABLE "VerificationToken" (
    "id" TEXT NOT NULL,
    "merchantId" TEXT NOT NULL,
    "token" TEXT NOT NULL,
    "type" TEXT NOT NULL DEFAULT 'email_verification',
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "VerificationToken_pkey" PRIMARY KEY ("id")
);

-- PasswordResetToken
CREATE TABLE "PasswordResetToken" (
    "id" TEXT NOT NULL,
    "merchantId" TEXT NOT NULL,
    "token" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PasswordResetToken_pkey" PRIMARY KEY ("id")
);

-- Session
CREATE TABLE "Session" (
    "id" TEXT NOT NULL,
    "merchantId" TEXT NOT NULL,
    "token" TEXT NOT NULL,
    "ipAddress" TEXT,
    "userAgent" TEXT,
    "lastActiveAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Session_pkey" PRIMARY KEY ("id")
);

-- Wallet
CREATE TABLE "Wallet" (
    "id" TEXT NOT NULL,
    "merchantId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "network" "Network" NOT NULL,
    "xpub" TEXT,
    "addressIndex" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Wallet_pkey" PRIMARY KEY ("id")
);

-- Invoice
CREATE TABLE "Invoice" (
    "id" TEXT NOT NULL,
    "merchantId" TEXT NOT NULL,
    "settlementType" "SettlementType" NOT NULL,
    "walletId" TEXT,
    "derivationIndex" INTEGER,
    "vaspProviderId" TEXT,
    "vaspDepositId" TEXT,
    "vaspConversionId" TEXT,
    "vaspPayoutId" TEXT,
    "vaspStatus" "VaspConversionStatus",
    "fiatAmountSettled" DECIMAL(65,30),
    "settledAt" TIMESTAMP(3),
    "fiatAmount" DECIMAL(65,30) NOT NULL,
    "fiatCurrency" "FiatCurrency" NOT NULL DEFAULT 'USD',
    "cryptoAmount" DECIMAL(65,30),
    "cryptoAsset" "Asset" NOT NULL,
    "network" "Network" NOT NULL,
    "depositAddress" TEXT NOT NULL,
    "exchangeRate" DECIMAL(65,30),
    "exchangeRateLockedAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "status" "InvoiceStatus" NOT NULL DEFAULT 'CREATED',
    "totalReceived" DECIMAL(65,30),
    "excessAmount" DECIMAL(65,30),
    "shortfallAmount" DECIMAL(65,30),
    "customerEmail" TEXT,
    "description" TEXT,
    "metadata" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Invoice_pkey" PRIMARY KEY ("id")
);

-- Payment
CREATE TABLE "Payment" (
    "id" TEXT NOT NULL,
    "invoiceId" TEXT NOT NULL,
    "txHash" TEXT NOT NULL,
    "fromAddress" TEXT NOT NULL,
    "amount" DECIMAL(65,30) NOT NULL,
    "asset" "Asset",
    "network" "Network" NOT NULL,
    "confirmations" INTEGER NOT NULL DEFAULT 0,
    "requiredConfs" INTEGER NOT NULL DEFAULT 12,
    "status" "PaymentStatus" NOT NULL DEFAULT 'DETECTED',
    "isPartial" BOOLEAN NOT NULL DEFAULT false,
    "isOverpayment" BOOLEAN NOT NULL DEFAULT false,
    "isLatePayment" BOOLEAN NOT NULL DEFAULT false,
    "excessAmount" DECIMAL(65,30),
    "detectedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "confirmedAt" TIMESTAMP(3),

    CONSTRAINT "Payment_pkey" PRIMARY KEY ("id")
);

-- KytCheck
CREATE TABLE "KytCheck" (
    "id" TEXT NOT NULL,
    "paymentId" TEXT NOT NULL,
    "provider" TEXT NOT NULL DEFAULT 'elliptic',
    "externalId" TEXT,
    "riskScore" DOUBLE PRECISION,
    "result" "KytResult",
    "rawResponse" JSONB,
    "reviewedBy" TEXT,
    "reviewedAt" TIMESTAMP(3),
    "reviewDecision" TEXT,
    "reviewNotes" TEXT,
    "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "KytCheck_pkey" PRIMARY KEY ("id")
);

-- Refund
CREATE TABLE "Refund" (
    "id" TEXT NOT NULL,
    "paymentId" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "originalAmount" DECIMAL(65,30) NOT NULL,
    "kytFee" DECIMAL(65,30) NOT NULL DEFAULT 0,
    "networkFee" DECIMAL(65,30) NOT NULL DEFAULT 0,
    "refundAmount" DECIMAL(65,30) NOT NULL,
    "toAddress" TEXT NOT NULL,
    "txHash" TEXT,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "failureReason" TEXT,
    "vaspRefundId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "Refund_pkey" PRIMARY KEY ("id")
);

-- DisclosureConsent
CREATE TABLE "DisclosureConsent" (
    "id" TEXT NOT NULL,
    "invoiceId" TEXT NOT NULL,
    "disclosureVersion" TEXT NOT NULL,
    "kytFeeAmount" DECIMAL(65,30) NOT NULL,
    "kytFeeAsset" TEXT,
    "networkFeeEstimate" DECIMAL(65,30),
    "networkFeeAsset" TEXT,
    "acceptedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ipAddress" TEXT,
    "userAgent" TEXT,

    CONSTRAINT "DisclosureConsent_pkey" PRIMARY KEY ("id")
);

-- AuditLog
CREATE TABLE "AuditLog" (
    "id" TEXT NOT NULL,
    "merchantId" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "entityType" TEXT NOT NULL,
    "entityId" TEXT NOT NULL,
    "details" JSONB,
    "ipAddress" TEXT,
    "severity" TEXT NOT NULL DEFAULT 'info',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AuditLog_pkey" PRIMARY KEY ("id")
);

-- NetworkConfig
CREATE TABLE "NetworkConfig" (
    "id" TEXT NOT NULL,
    "network" "Network" NOT NULL,
    "requiredConfirmations" INTEGER NOT NULL DEFAULT 12,
    "invoiceExpiryMinutes" INTEGER NOT NULL DEFAULT 15,
    "latePaymentGraceMinutes" INTEGER NOT NULL DEFAULT 5,
    "paymentTolerancePercent" DOUBLE PRECISION NOT NULL DEFAULT 1.0,
    "isEnabled" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "NetworkConfig_pkey" PRIMARY KEY ("id")
);

-- VaspProvider
CREATE TABLE "VaspProvider" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "displayName" TEXT NOT NULL,
    "supportedCurrencies" "FiatCurrency"[],
    "supportedNetworks" "Network"[],
    "apiBaseUrl" TEXT NOT NULL,
    "apiKeyEnc" TEXT,
    "apiSecretEnc" TEXT,
    "webhookSecret" TEXT,
    "conversionFeePercent" DOUBLE PRECISION NOT NULL DEFAULT 1.0,
    "minPayoutAmount" DECIMAL(65,30),
    "isEnabled" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "VaspProvider_pkey" PRIMARY KEY ("id")
);

-- MerchantVaspAccount
CREATE TABLE "MerchantVaspAccount" (
    "id" TEXT NOT NULL,
    "merchantId" TEXT NOT NULL,
    "vaspProviderId" TEXT NOT NULL,
    "externalAccountId" TEXT,
    "kycStatus" TEXT NOT NULL DEFAULT 'pending',
    "kycSubmittedAt" TIMESTAMP(3),
    "kycApprovedAt" TIMESTAMP(3),
    "bankName" TEXT,
    "bankCountry" TEXT,
    "bankAddress" TEXT,
    "accountHolder" TEXT,
    "iban" TEXT,
    "swift" TEXT,
    "accountNumber" TEXT,
    "routingNumber" TEXT,
    "settlementCurrency" "FiatCurrency",
    "apiKeyEnc" TEXT,
    "apiSecretEnc" TEXT,
    "apiPassphraseEnc" TEXT,
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MerchantVaspAccount_pkey" PRIMARY KEY ("id")
);

-- VaspWebhookLog
CREATE TABLE "VaspWebhookLog" (
    "id" TEXT NOT NULL,
    "vaspProviderId" TEXT NOT NULL,
    "eventType" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "invoiceId" TEXT,
    "payload" JSONB NOT NULL,
    "processedAt" TIMESTAMP(3),
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "VaspWebhookLog_pkey" PRIMARY KEY ("id")
);

-- MerchantVault
CREATE TABLE "MerchantVault" (
    "id" TEXT NOT NULL,
    "merchantId" TEXT NOT NULL,
    "invoiceId" TEXT,
    "paymentId" TEXT,
    "dataType" "VaultDataType" NOT NULL,
    "encryptedData" BYTEA NOT NULL,
    "iv" BYTEA NOT NULL,
    "authTag" BYTEA NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MerchantVault_pkey" PRIMARY KEY ("id")
);

-- SystemConfig
CREATE TABLE "SystemConfig" (
    "id" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "isEncrypted" BOOLEAN NOT NULL DEFAULT false,
    "description" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SystemConfig_pkey" PRIMARY KEY ("id")
);

-- RiftCommission
CREATE TABLE "RiftCommission" (
    "id" TEXT NOT NULL,
    "invoiceId" TEXT,
    "paymentId" TEXT,
    "refundId" TEXT,
    "type" TEXT NOT NULL,
    "amount" DECIMAL(65,30) NOT NULL,
    "asset" "Asset" NOT NULL,
    "network" "Network" NOT NULL,
    "fiatAmount" DECIMAL(28,18),
    "fiatCurrency" TEXT,
    "txHash" TEXT,
    "walletAddress" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "billingInvoiceId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "receivedAt" TIMESTAMP(3),

    CONSTRAINT "RiftCommission_pkey" PRIMARY KEY ("id")
);

-- AgentApiKey
CREATE TABLE "AgentApiKey" (
    "id" TEXT NOT NULL,
    "merchantId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "keyHash" TEXT NOT NULL,
    "lastUsedAt" TIMESTAMP(3),
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AgentApiKey_pkey" PRIMARY KEY ("id")
);

-- MerchantBillingInvoice
CREATE TABLE "MerchantBillingInvoice" (
    "id" TEXT NOT NULL,
    "merchantId" TEXT NOT NULL,
    "periodStart" TIMESTAMP(3) NOT NULL,
    "periodEnd" TIMESTAMP(3) NOT NULL,
    "totalCommission" DECIMAL(28,18) NOT NULL DEFAULT 0,
    "totalKytFees" DECIMAL(28,18) NOT NULL DEFAULT 0,
    "totalAmount" DECIMAL(28,18) NOT NULL DEFAULT 0,
    "currency" TEXT NOT NULL DEFAULT 'GEL',
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "issuedAt" TIMESTAMP(3),
    "dueAt" TIMESTAMP(3),
    "paidAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MerchantBillingInvoice_pkey" PRIMARY KEY ("id")
);

-- BillingLineItem
CREATE TABLE "BillingLineItem" (
    "id" TEXT NOT NULL,
    "billingInvoiceId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "amount" DECIMAL(28,18) NOT NULL,
    "currency" TEXT NOT NULL,
    "paymentId" TEXT,
    "refundId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BillingLineItem_pkey" PRIMARY KEY ("id")
);

-- ============ UNIQUE CONSTRAINTS ============

CREATE UNIQUE INDEX "Merchant_email_key" ON "Merchant"("email");
CREATE UNIQUE INDEX "Merchant_customDomain_key" ON "Merchant"("customDomain");

CREATE UNIQUE INDEX "VerificationToken_token_key" ON "VerificationToken"("token");

CREATE UNIQUE INDEX "PasswordResetToken_token_key" ON "PasswordResetToken"("token");

CREATE UNIQUE INDEX "Session_token_key" ON "Session"("token");

CREATE UNIQUE INDEX "Wallet_merchantId_type_network_key" ON "Wallet"("merchantId", "type", "network");

CREATE UNIQUE INDEX "Payment_txHash_key" ON "Payment"("txHash");

CREATE UNIQUE INDEX "KytCheck_paymentId_key" ON "KytCheck"("paymentId");

CREATE UNIQUE INDEX "Refund_paymentId_key" ON "Refund"("paymentId");

CREATE UNIQUE INDEX "DisclosureConsent_invoiceId_key" ON "DisclosureConsent"("invoiceId");

CREATE UNIQUE INDEX "NetworkConfig_network_key" ON "NetworkConfig"("network");

CREATE UNIQUE INDEX "VaspProvider_name_key" ON "VaspProvider"("name");

CREATE UNIQUE INDEX "MerchantVaspAccount_merchantId_vaspProviderId_key" ON "MerchantVaspAccount"("merchantId", "vaspProviderId");

CREATE UNIQUE INDEX "VaspWebhookLog_vaspProviderId_eventId_key" ON "VaspWebhookLog"("vaspProviderId", "eventId");

CREATE UNIQUE INDEX "SystemConfig_key_key" ON "SystemConfig"("key");

CREATE UNIQUE INDEX "AgentApiKey_keyHash_key" ON "AgentApiKey"("keyHash");

-- ============ INDEXES ============

CREATE INDEX "Merchant_walletAddress_idx" ON "Merchant"("walletAddress");

CREATE INDEX "VerificationToken_token_idx" ON "VerificationToken"("token");

CREATE INDEX "PasswordResetToken_token_idx" ON "PasswordResetToken"("token");

CREATE INDEX "Session_merchantId_idx" ON "Session"("merchantId");

CREATE INDEX "Invoice_merchantId_status_idx" ON "Invoice"("merchantId", "status");
CREATE INDEX "Invoice_merchantId_createdAt_idx" ON "Invoice"("merchantId", "createdAt");
CREATE INDEX "Invoice_depositAddress_idx" ON "Invoice"("depositAddress");
CREATE INDEX "Invoice_expiresAt_idx" ON "Invoice"("expiresAt");
CREATE INDEX "Invoice_vaspProviderId_vaspStatus_idx" ON "Invoice"("vaspProviderId", "vaspStatus");

CREATE INDEX "Payment_invoiceId_idx" ON "Payment"("invoiceId");
CREATE INDEX "Payment_status_idx" ON "Payment"("status");

CREATE INDEX "AuditLog_merchantId_createdAt_idx" ON "AuditLog"("merchantId", "createdAt");
CREATE INDEX "AuditLog_action_idx" ON "AuditLog"("action");

CREATE INDEX "MerchantVaspAccount_merchantId_idx" ON "MerchantVaspAccount"("merchantId");

CREATE INDEX "VaspWebhookLog_invoiceId_idx" ON "VaspWebhookLog"("invoiceId");

CREATE INDEX "MerchantVault_merchantId_invoiceId_idx" ON "MerchantVault"("merchantId", "invoiceId");
CREATE INDEX "MerchantVault_merchantId_paymentId_idx" ON "MerchantVault"("merchantId", "paymentId");
CREATE INDEX "MerchantVault_merchantId_dataType_idx" ON "MerchantVault"("merchantId", "dataType");

CREATE INDEX "RiftCommission_type_status_idx" ON "RiftCommission"("type", "status");
CREATE INDEX "RiftCommission_createdAt_idx" ON "RiftCommission"("createdAt");
CREATE INDEX "RiftCommission_billingInvoiceId_idx" ON "RiftCommission"("billingInvoiceId");

CREATE INDEX "AgentApiKey_merchantId_idx" ON "AgentApiKey"("merchantId");

CREATE INDEX "MerchantBillingInvoice_merchantId_status_idx" ON "MerchantBillingInvoice"("merchantId", "status");
CREATE INDEX "MerchantBillingInvoice_periodEnd_idx" ON "MerchantBillingInvoice"("periodEnd");

CREATE INDEX "BillingLineItem_billingInvoiceId_idx" ON "BillingLineItem"("billingInvoiceId");

-- ============ FOREIGN KEYS ============

ALTER TABLE "VerificationToken" ADD CONSTRAINT "VerificationToken_merchantId_fkey" FOREIGN KEY ("merchantId") REFERENCES "Merchant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "PasswordResetToken" ADD CONSTRAINT "PasswordResetToken_merchantId_fkey" FOREIGN KEY ("merchantId") REFERENCES "Merchant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Session" ADD CONSTRAINT "Session_merchantId_fkey" FOREIGN KEY ("merchantId") REFERENCES "Merchant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Wallet" ADD CONSTRAINT "Wallet_merchantId_fkey" FOREIGN KEY ("merchantId") REFERENCES "Merchant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_merchantId_fkey" FOREIGN KEY ("merchantId") REFERENCES "Merchant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_walletId_fkey" FOREIGN KEY ("walletId") REFERENCES "Wallet"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_vaspProviderId_fkey" FOREIGN KEY ("vaspProviderId") REFERENCES "VaspProvider"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "Payment" ADD CONSTRAINT "Payment_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "Invoice"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "KytCheck" ADD CONSTRAINT "KytCheck_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "Refund" ADD CONSTRAINT "Refund_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "DisclosureConsent" ADD CONSTRAINT "DisclosureConsent_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "Invoice"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "AuditLog" ADD CONSTRAINT "AuditLog_merchantId_fkey" FOREIGN KEY ("merchantId") REFERENCES "Merchant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "MerchantVaspAccount" ADD CONSTRAINT "MerchantVaspAccount_merchantId_fkey" FOREIGN KEY ("merchantId") REFERENCES "Merchant"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "MerchantVaspAccount" ADD CONSTRAINT "MerchantVaspAccount_vaspProviderId_fkey" FOREIGN KEY ("vaspProviderId") REFERENCES "VaspProvider"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "MerchantVault" ADD CONSTRAINT "MerchantVault_merchantId_fkey" FOREIGN KEY ("merchantId") REFERENCES "Merchant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "RiftCommission" ADD CONSTRAINT "RiftCommission_billingInvoiceId_fkey" FOREIGN KEY ("billingInvoiceId") REFERENCES "MerchantBillingInvoice"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "AgentApiKey" ADD CONSTRAINT "AgentApiKey_merchantId_fkey" FOREIGN KEY ("merchantId") REFERENCES "Merchant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "MerchantBillingInvoice" ADD CONSTRAINT "MerchantBillingInvoice_merchantId_fkey" FOREIGN KEY ("merchantId") REFERENCES "Merchant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "BillingLineItem" ADD CONSTRAINT "BillingLineItem_billingInvoiceId_fkey" FOREIGN KEY ("billingInvoiceId") REFERENCES "MerchantBillingInvoice"("id") ON DELETE CASCADE ON UPDATE CASCADE;
