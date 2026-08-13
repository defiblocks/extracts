import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import crypto from 'crypto';
import { requirePermission, getAuditActor } from '@/lib/permissions';
import { parseCustomFieldDefs } from '@/lib/custom-fields';

// ---- Constants ----

const MAX_CUSTOM_FIELDS = 20;
const KEY_REGEX = /^[a-z0-9_]{1,50}$/;

const RESERVED_KEYS = new Set([
  '__proto__', 'constructor', 'prototype', 'toString', 'valueOf', 'hasOwnProperty',
]);

const DEFAULT_FIELD_KEYS = new Set([
  'email', 'name', 'phone',
  'customer_email', 'customer_name', 'customer_phone',
  'notes', 'customer_notes', 'description',
]);

/** Canonicalize a user-typed label into a slug key. Returns null if the key collides with reserved/default names. */
function labelToKey(label: string, existingKeys: Set<string>): string | null {
  let key = label
    .trim()
    .toLowerCase()
    .replace(/[\s\W]+/g, '_')       // whitespace & special chars → _
    .replace(/[^a-z0-9_]/g, '')     // strip anything remaining
    .replace(/_{2,}/g, '_')         // collapse runs
    .replace(/^_|_$/g, '');         // trim edges

  // If empty (e.g. Georgian / CJK / emoji-only label), generate a random key
  if (!key) {
    key = `field_${crypto.randomBytes(4).toString('hex')}`;
  }

  // Reject reserved and default-field collisions
  if (RESERVED_KEYS.has(key) || DEFAULT_FIELD_KEYS.has(key)) {
    return null;
  }

  // Dedup against existing keys
  if (existingKeys.has(key)) {
    let suffix = 2;
    while (existingKeys.has(`${key}_${suffix}`)) suffix++;
    key = `${key}_${suffix}`;
  }

  return key;
}

// ---- Schemas ----

const addFieldSchema = z.object({
  label: z.string().trim().min(1).max(100),
});

const removeFieldSchema = z.object({
  key: z.string().regex(KEY_REGEX, 'Invalid key format'),
});

// ---- GET ----

export async function GET() {
  try {
    const { error, session } = await requirePermission('read');
    if (error) return error;

    const merchant = await prisma.merchant.findUnique({
      where: { id: session.user.id },
      select: { invoiceCustomFields: true },
    });

    if (!merchant) {
      return NextResponse.json({ error: 'Merchant not found' }, { status: 404 });
    }

    return NextResponse.json({
      fields: parseCustomFieldDefs(merchant.invoiceCustomFields),
    });
  } catch (err) {
    console.error('Failed to fetch invoice custom fields:', err);
    return NextResponse.json({ error: 'Internal error' }, { status: 500 });
  }
}

// ---- POST (add field) ----

export async function POST(request: Request) {
  try {
    const { error, session } = await requirePermission('manage_settings');
    if (error) return error;

    const body = await request.json();
    const parsed = addFieldSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Invalid data', details: parsed.error.issues },
        { status: 400 },
      );
    }

    const { label } = parsed.data;
    const merchantId = session.user.id;

    const result = await prisma.$transaction(async (tx) => {
      // Row-level lock prevents concurrent read-modify-write races
      const rows = await tx.$queryRaw<{ invoiceCustomFields: unknown }[]>(
        Prisma.sql`SELECT "invoiceCustomFields" FROM "Merchant" WHERE "id" = ${merchantId} FOR UPDATE`,
      );

      if (rows.length === 0) {
        return { error: 'Merchant not found', status: 404 } as const;
      }

      const current = parseCustomFieldDefs(rows[0].invoiceCustomFields);

      if (current.length >= MAX_CUSTOM_FIELDS) {
        return { error: `Maximum ${MAX_CUSTOM_FIELDS} custom fields allowed`, status: 400 } as const;
      }

      const existingKeys = new Set(current.map((f) => f.key));
      const key = labelToKey(label, existingKeys);

      if (key === null) {
        return { error: 'This label produces a reserved field name. Choose a different label.', status: 400 } as const;
      }

      const newFields = [...current, { key, label }];

      await tx.merchant.update({
        where: { id: merchantId },
        data: { invoiceCustomFields: newFields as unknown as Prisma.InputJsonValue },
      });

      return { key, label } as const;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });

    if ('error' in result) {
      return NextResponse.json({ error: result.error }, { status: result.status });
    }

    // Audit log (fire-and-forget)
    prisma.auditLog.create({
      data: {
        merchantId: session.user.id,
        action: 'merchant.invoice_field_added',
        entityType: 'Merchant',
        entityId: session.user.id,
        details: { key: result.key, label: result.label } as unknown as Prisma.InputJsonValue,
        ...getAuditActor(session.user),
      },
    }).catch(() => {});

    return NextResponse.json({ key: result.key, label: result.label }, { status: 201 });
  } catch (err) {
    if (err instanceof z.ZodError) {
      return NextResponse.json(
        { error: 'Invalid data', details: err.issues },
        { status: 400 },
      );
    }
    console.error('Failed to add invoice custom field:', err);
    return NextResponse.json({ error: 'Internal error' }, { status: 500 });
  }
}

// ---- DELETE (remove field) ----

export async function DELETE(request: Request) {
  try {
    const { error, session } = await requirePermission('manage_settings');
    if (error) return error;

    const body = await request.json();
    const parsed = removeFieldSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Invalid key format', details: parsed.error.issues },
        { status: 400 },
      );
    }

    const { key } = parsed.data;
    const merchantId = session.user.id;

    const result = await prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<{ invoiceCustomFields: unknown }[]>(
        Prisma.sql`SELECT "invoiceCustomFields" FROM "Merchant" WHERE "id" = ${merchantId} FOR UPDATE`,
      );

      if (rows.length === 0) {
        return { error: 'Merchant not found', status: 404 } as const;
      }

      const current = parseCustomFieldDefs(rows[0].invoiceCustomFields);
      const field = current.find((f) => f.key === key);

      if (!field) {
        return { error: 'Field not found', status: 404 } as const;
      }

      const newFields = current.filter((f) => f.key !== key);

      await tx.merchant.update({
        where: { id: merchantId },
        data: {
          invoiceCustomFields: newFields.length > 0
            ? (newFields as unknown as Prisma.InputJsonValue)
            : Prisma.DbNull,
        },
      });

      return { key: field.key, label: field.label } as const;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });

    if ('error' in result) {
      return NextResponse.json({ error: result.error }, { status: result.status });
    }

    // Audit log (fire-and-forget)
    prisma.auditLog.create({
      data: {
        merchantId: session.user.id,
        action: 'merchant.invoice_field_removed',
        entityType: 'Merchant',
        entityId: session.user.id,
        details: { key: result.key, label: result.label } as unknown as Prisma.InputJsonValue,
        ...getAuditActor(session.user),
      },
    }).catch(() => {});

    return NextResponse.json({ success: true });
  } catch (err) {
    if (err instanceof z.ZodError) {
      return NextResponse.json(
        { error: 'Invalid data', details: err.issues },
        { status: 400 },
      );
    }
    console.error('Failed to remove invoice custom field:', err);
    return NextResponse.json({ error: 'Internal error' }, { status: 500 });
  }
}
