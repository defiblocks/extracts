// PARITY: Must match src/lib/commission-types.ts. See test-vectors/commission-types.json for enforcement.
// Note: Zod schema omitted — worker does not depend on zod. Validation happens server-side.

export const COMMISSION_TYPES = {
  PAYMENT: 'payment_commission',
  REVERSAL: 'commission_reversal',
} as const;

export type CommissionType = typeof COMMISSION_TYPES[keyof typeof COMMISSION_TYPES];
