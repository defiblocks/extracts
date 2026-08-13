import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { getVaspClientForWebhooks } from '@/lib/vasp/factory';
import { processVaspWebhook } from '@/services/vasp';
import type { Prisma } from '@prisma/client';

/**
 * VASP webhook endpoint.
 * Each VASP provider has its own webhook URL: /api/webhooks/vasp/[providerId]
 *
 * Uses webhook-only client — no VASP API credentials needed.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ providerId: string }> }
) {
  try {
    const { providerId } = await params;

    // Get raw body for signature verification
    const rawBody = await request.text();

    // Get signature from headers (common header names)
    const signature =
      request.headers.get('x-signature') ||
      request.headers.get('x-webhook-signature') ||
      request.headers.get('x-vasp-signature') ||
      '';

    const timestamp =
      request.headers.get('x-timestamp') ||
      request.headers.get('x-webhook-timestamp') ||
      undefined;

    // Get provider from database
    const provider = await prisma.vaspProvider.findUnique({
      where: { id: providerId },
    });

    if (!provider) {
      console.error(`Unknown VASP provider: ${providerId}`);
      return NextResponse.json(
        { error: 'Unknown provider' },
        { status: 404 }
      );
    }

    if (!provider.isEnabled) {
      console.error(`VASP provider is disabled: ${providerId}`);
      return NextResponse.json(
        { error: 'Provider inactive' },
        { status: 400 }
      );
    }

    // Verify webhook signature — fail closed for ALL providers
    if (!provider.webhookSecret) {
      console.error(`VASP provider ${providerId} has no webhookSecret configured — rejecting webhook`);
      return NextResponse.json(
        { error: 'Provider configuration error' },
        { status: 500 }
      );
    }

    // Initialize webhook-only VASP client (no API credentials needed)
    let vaspClient;
    try {
      vaspClient = getVaspClientForWebhooks(
        provider.name,
        provider.webhookSecret,
        provider.apiBaseUrl
      );
    } catch (error) {
      console.error('Failed to initialize VASP client:', error);
      return NextResponse.json(
        { error: 'Failed to initialize provider' },
        { status: 500 }
      );
    }

    const isValid = vaspClient.verifyWebhook(signature, rawBody, timestamp);
    if (!isValid) {
      console.error('Invalid webhook signature');
      await prisma.vaspWebhookLog.create({
        data: {
          vaspProviderId: providerId,
          eventType: 'signature_verification_failed',
          eventId: `failed_${Date.now()}`,
          payload: { signature, timestamp, bodyLength: rawBody.length } as Prisma.InputJsonValue,
        },
      });
      return NextResponse.json(
        { error: 'Invalid signature' },
        { status: 401 }
      );
    }

    // Parse webhook payload
    let event;
    try {
      event = vaspClient.parseWebhook(rawBody);
    } catch (error) {
      console.error('Failed to parse webhook payload:', error);
      return NextResponse.json(
        { error: 'Invalid payload' },
        { status: 400 }
      );
    }

    // Process the webhook event
    await processVaspWebhook(providerId, event);

    return NextResponse.json({ received: true });
  } catch (error) {
    console.error('VASP webhook error:', error);
    return NextResponse.json(
      { error: 'Webhook processing failed' },
      { status: 500 }
    );
  }
}
