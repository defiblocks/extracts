/**
 * GET  /api/agent/trusted-devices — List mirrored devices (read-only monitoring)
 * POST /api/agent/trusted-devices — Report device approved/revoked (mirror from enclave)
 *
 * Pillar 8: RIFT has ZERO auth authority over devices. This is purely monitoring.
 * The enclave is the single source of truth for device trust.
 */

import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { authenticateAgent } from '@/lib/agent-auth';
import { z } from 'zod';

const reportSchema = z.object({
  action: z.enum(['add', 'remove', 'sync']),
  pubkey: z.string().length(64).optional(),
  label: z.string().max(100).optional(),
  ip: z.string().max(45).optional(),
  location: z.string().max(100).optional(),
  // sync: full device list from enclave (replaces all RIFT-side devices)
  devices: z.array(z.object({
    pubkey: z.string().length(64),
    label: z.string().max(100).optional(),
    ip: z.string().max(45).optional(),
  })).optional(),
});

// GET — list mirrored devices (agent or dashboard)
export async function GET(request: NextRequest) {
  // Try agent auth first
  const agentAuth = await authenticateAgent(request);
  if (!agentAuth) {
    // Not agent — try session auth for dashboard
    const { requirePermission } = await import('@/lib/permissions');
    const { error, session } = await requirePermission('manage_settings');
    if (error) return error;

    const devices = await prisma.trustedDevice.findMany({
      where: { merchantId: session.user.id, status: 'APPROVED' },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        pubkey: true,
        label: true,
        ipAddress: true,
        location: true,
        status: true,
        approvedAt: true,
        createdAt: true,
      },
    });

    return NextResponse.json({ devices });
  }

  // Agent auth — return devices for this merchant
  const devices = await prisma.trustedDevice.findMany({
    where: { merchantId: agentAuth.merchantId },
    orderBy: { createdAt: 'desc' },
    select: {
      pubkey: true,
      label: true,
      ipAddress: true,
      location: true,
      status: true,
      approvedAt: true,
    },
  });

  return NextResponse.json({ devices });
}

// POST — agent reports device added/removed (mirror from enclave)
export async function POST(request: NextRequest) {
  const agentAuth = await authenticateAgent(request);
  if (!agentAuth) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }

  const parsed = reportSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: 'Invalid data', details: parsed.error.issues }, { status: 400 });
  }

  const { action, pubkey, label, ip, location, devices } = parsed.data;
  const merchantId = agentAuth.merchantId;

  if (action === 'sync') {
    // Full sync: enclave is the source of truth. Revoke devices not in the list,
    // upsert devices that are. Handles fresh stack deployments where old devices
    // no longer exist in the enclave.
    const enclaveDevices = devices || [];
    const enclavePubkeys = new Set(enclaveDevices.map(d => d.pubkey));

    // Revoke any RIFT-side device not in enclave's list
    await prisma.trustedDevice.updateMany({
      where: { merchantId, pubkey: { notIn: [...enclavePubkeys] }, status: 'APPROVED' },
      data: { status: 'REVOKED' },
    });

    // Upsert current enclave devices
    for (const d of enclaveDevices) {
      await prisma.trustedDevice.upsert({
        where: { merchantId_pubkey: { merchantId, pubkey: d.pubkey } },
        create: {
          merchantId,
          pubkey: d.pubkey,
          label: d.label || 'Unknown',
          ipAddress: d.ip,
          status: 'APPROVED',
          approvedAt: new Date(),
        },
        update: {
          label: d.label || undefined,
          ipAddress: d.ip || undefined,
          status: 'APPROVED',
          approvedAt: new Date(),
        },
      });
    }

    return NextResponse.json({ success: true, synced: enclaveDevices.length });
  }

  if (!pubkey) {
    return NextResponse.json({ error: 'pubkey required for add/remove' }, { status: 400 });
  }

  if (action === 'add') {
    // Upsert — idempotent (enclave may report same device multiple times)
    await prisma.trustedDevice.upsert({
      where: { merchantId_pubkey: { merchantId, pubkey } },
      create: {
        merchantId,
        pubkey,
        label: label || 'Unknown',
        ipAddress: ip,
        location,
        status: 'APPROVED',
        approvedAt: new Date(),
      },
      update: {
        label: label || undefined,
        ipAddress: ip || undefined,
        location: location || undefined,
        status: 'APPROVED',
        approvedAt: new Date(),
      },
    });
  } else {
    // Remove — mark as REVOKED (don't delete for audit trail)
    await prisma.trustedDevice.updateMany({
      where: { merchantId, pubkey },
      data: { status: 'REVOKED' },
    });
  }

  return NextResponse.json({ success: true });
}
