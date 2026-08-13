import { z } from 'zod';

export const COMMISSION_TYPES = {
  PAYMENT: 'payment_commission',
  REVERSAL: 'commission_reversal',
} as const;

export type CommissionType = typeof COMMISSION_TYPES[keyof typeof COMMISSION_TYPES];

export const commissionTypeSchema = z.enum([COMMISSION_TYPES.PAYMENT, COMMISSION_TYPES.REVERSAL]);
